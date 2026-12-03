#!/bin/sh
# extract_baseline.sh — pull the basic system facts every analysis depends on.
#
# Usage:
#   sh extract_baseline.sh <logfile>
#   cat <logfile> | sh extract_baseline.sh -
#
# Prints kernel version, platform/BIOS, CPU model + topology, microcode, and
# kernel cmdline. Also prints a SUGGESTED upstream git tag derived from the
# kernel version, to feed into checkout_kernel_src.sh.
#
# POSIX sh + grep/sed/awk only — no bashisms, no Python.

set -eu

IN="${1:-/dev/stdin}"
[ "$IN" = "-" ] && IN=/dev/stdin

show() {
    # $1 = label, $2 = extended-regex; prints first few matches
    hits=$(grep -nE "$2" "$IN" 2>/dev/null | head -n 6 || true)
    printf '\n--- %s ---\n' "$1"
    if [ -n "$hits" ]; then
        printf '%s\n' "$hits"
    else
        printf '(not found)\n'
    fi
}

printf '### kernel-issue-debug baseline: %s ###\n' "$IN"

show "KERNEL VERSION / BUILD / COMPILER" \
'Linux version '

show "PLATFORM / BOARD (DMI)" \
'DMI:|Hardware name:'

show "BIOS" \
'BIOS [0-9A-Za-z._/-]+ +[0-9]{2}/[0-9]{2}/[0-9]{4}|DMI:.*BIOS'

show "CPU MODEL / MICROCODE" \
'smpboot: CPU0:|microcode:|model name|AMD |Intel\(R\)'

show "CPU TOPOLOGY / SMP / NUMA" \
'smpboot:.*CPUs|smpboot: Allowing|Package|Booting Node|NUMA node|No. of CPUs|CPUs:|smp: Bringing up'

show "KERNEL CMDLINE" \
'Kernel command line:|Command line:'

show "TAINT" \
'Tainted:|tainted'

# --- Suggest the matching upstream git tag ----------------------------------
# Grab the first version token after "Linux version", e.g. 6.6.30-foo -> 6.6.30
ver=$(grep -m1 -oE 'Linux version [0-9]+\.[0-9]+(\.[0-9]+)?(-rc[0-9]+)?' "$IN" 2>/dev/null \
        | sed -E 's/^Linux version //' || true)

# Fallback: fragments that lack a "Linux version" banner often still carry the
# release on the oops/panic "Tainted:" or "CPU: .. #N" line, e.g.
#   "CPU: 93 PID: 0 ... Tainted: G OE K ... 3.10.0-693_124.tl2 #1"
# Grab the first bare "X.Y.Z-..." token that is immediately followed by "#<n>".
if [ -z "$ver" ]; then
    ver=$(grep -m1 -oE '[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9._-]* #[0-9]+' "$IN" 2>/dev/null \
            | sed -E 's/ #[0-9]+$//' \
            | grep -oE '^[0-9]+\.[0-9]+(\.[0-9]+)?(-rc[0-9]+)?' || true)
fi

printf '\n--- SUGGESTED UPSTREAM TAG ---\n'
if [ -n "$ver" ]; then
    base=$(printf '%s' "$ver" | sed -E 's/-rc([0-9]+)/-rc\1/')
    printf 'Detected kernel version: %s\n' "$ver"
    printf 'Closest upstream tag:    v%s\n' "$base"
    printf 'Checkout with:           sh ./scripts/checkout_kernel_src.sh <linux_repo> %s\n' "$base"
    printf 'NOTE: vendor/distro builds may not match exactly — record the delta.\n'
else
    printf '(could not parse a kernel version from "Linux version" or a "X.Y.Z-... #N" line — find it manually)\n'
fi

printf '\n### end baseline ###\n'
