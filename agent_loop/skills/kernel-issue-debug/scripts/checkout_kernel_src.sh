#!/bin/sh
# checkout_kernel_src.sh — fetch & check out the upstream tag closest to a
# given kernel version, so analysis is grounded in the real source.
#
# Usage:
#   sh checkout_kernel_src.sh <linux_repo_dir> <version>
#     <linux_repo_dir>  path to a clone of the upstream stable Linux repository
#                       (if it does not exist, it is cloned there)
#     <version>         e.g. 6.6.30  or  6.9-rc4  or  6.6
#
# Strategy for "closest tag":
#   1. Try exact tag  v<version>.
#   2. If absent, try the highest existing  v<MAJOR>.<MINOR>.<=patch>.
#   3. Else fall back to  v<MAJOR>.<MINOR>  (the .0 base).
# The chosen tag is printed; record it in the report along with any delta.
#
# POSIX sh + git only.

set -eu

REPO="${1:?usage: checkout_kernel_src.sh <linux_repo_dir> <version>}"
VER="${2:?usage: checkout_kernel_src.sh <linux_repo_dir> <version>}"

UPSTREAM="https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git"

# Clone if needed (no checkout, we'll do it after we pick the tag).
if [ ! -d "$REPO/.git" ]; then
    printf '>> cloning %s into %s (this is large; a --filter=blob:none clone is faster)\n' "$UPSTREAM" "$REPO"
    git clone --filter=blob:none "$UPSTREAM" "$REPO"
fi

cd "$REPO"
printf '>> fetching tags...\n'
git fetch --tags --quiet origin || git fetch --tags --quiet

# Normalize: strip a leading "v" if the caller passed one.
VER=$(printf '%s' "$VER" | sed -E 's/^v//')

pick_tag() {
    # exact?
    if git rev-parse -q --verify "refs/tags/v$VER" >/dev/null 2>&1; then
        printf 'v%s' "$VER"; return 0
    fi

    # parse MAJOR.MINOR(.PATCH)?(-rcN)?
    major=$(printf '%s' "$VER" | sed -E 's/^([0-9]+)\..*/\1/')
    minor=$(printf '%s' "$VER" | sed -E 's/^[0-9]+\.([0-9]+).*/\1/')
    patch=$(printf '%s' "$VER" | sed -E 's/^[0-9]+\.[0-9]+\.?([0-9]+)?.*/\1/')

    # highest v<major>.<minor>.<= patch> (numeric sort)
    if [ -n "${patch:-}" ]; then
        cand=$(git tag -l "v${major}.${minor}.*" \
                | sed -E 's/^v[0-9]+\.[0-9]+\.//' \
                | grep -E '^[0-9]+$' \
                | awk -v p="$patch" '$1 <= p' \
                | sort -n | tail -n1 || true)
        if [ -n "$cand" ]; then
            printf 'v%s.%s.%s' "$major" "$minor" "$cand"; return 0
        fi
    fi

    # fall back to the .0 base if it exists, else bare v<major>.<minor>
    if git rev-parse -q --verify "refs/tags/v${major}.${minor}" >/dev/null 2>&1; then
        printf 'v%s.%s' "$major" "$minor"; return 0
    fi
    printf 'v%s.%s' "$major" "$minor"
}

TAG=$(pick_tag)
printf '>> closest tag for %s -> %s\n' "$VER" "$TAG"

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1; then
    git checkout --quiet "$TAG"
    printf '>> checked out %s at %s\n' "$TAG" "$REPO"
    printf '>> RECORD THIS in the report: analyzed against %s' "$TAG"
    [ "$TAG" = "v$VER" ] || printf '  (NOT an exact match for %s — note the delta)' "$VER"
    printf '\n'
else
    printf '!! tag %s not found; check the version or fetch more tags\n' "$TAG" >&2
    exit 1
fi
