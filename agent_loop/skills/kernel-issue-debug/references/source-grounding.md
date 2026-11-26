# Source Grounding — Baseline & Matching Kernel Source

Every analysis MUST start here (SKILL.md Step 0). No root-cause conclusion is
valid unless it is backed by the actual kernel source at the version that
produced the log. This doc covers (1) extracting the baseline facts and
(2) getting the matching source tree.

## 1. Extract the baseline

Run with shell tools, or extract the same fields manually in read-only mode:

```sh
sh ../scripts/extract_baseline.sh <logfile>
```

It collects the facts every later step depends on. Capture them verbatim into
the report's "Key Evidence" table:

| Field | dmesg line(s) | Why it matters |
|-------|---------------|----------------|
| Kernel version + build | `Linux version 6.6.30-foo #1 SMP ...` | Picks the source tag; `#N` = build count |
| Compiler / build date | tail of `Linux version` line | Distinguishes vendor rebuilds |
| Platform / board | `DMI:`, `Hardware name:` | Maps to a server model |
| BIOS vendor/version/date | `DMI: ... BIOS 1.2 01/01/2026` | Firmware bugs, errata, microcode pairing |
| CPU model | `smpboot: CPU0: AMD ...`, `model name` | Errata, arch-specific code paths |
| CPU topology | `smpboot:` package/core/thread, `CPU(s):`, NUMA `node` | SMT/NUMA-sensitive bugs |
| Microcode revision | `microcode: ... revision=0x...` | Known-fixed CPU bugs |
| Kernel cmdline | `Kernel command line: ...` | mitigations, debug flags, `nokaslr`, isolcpus |
| Taint | `Tainted: G ...` | Out-of-tree modules / prior damage |

### Reading the version string

```
Linux version 6.6.30-foo #1 SMP PREEMPT_DYNAMIC ... gcc 13.2 ...
              ^^^^^^^^ ^^^^ ^^
              version  build SMP
```
- `6.6.30` → upstream stable tag `v6.6.30`.
- `6.9-rc4` → `v6.9-rc4`.
- A vendor string like `5.14.0-427.el9` → nearest upstream is `v5.14`
  (distro kernels backport heavily; treat line-level claims as `likely` and
  verify against the distro source if available).

## 2. Get the matching source

### One-time clone

```sh
git clone https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git
# faster, less disk:
git clone --filter=blob:none https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git
```

The Torvalds mainline repository does not carry stable patch-release tags such
as `v6.6.30`. For an existing mainline clone, fetch the needed stable tag before
using the helper:

```sh
git -C /path/to/linux fetch https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git tag v6.6.30
```

Reuse a single local mirror across investigations; only the checked-out tag
changes.

### Check out the closest tag

```sh
sh ../scripts/checkout_kernel_src.sh /path/to/linux 6.6.30
```

The helper's "closest tag" rule:
1. Exact `v<version>` if it exists.
2. Else highest `v<MAJOR>.<MINOR>.<=patch>`.
3. Else the `v<MAJOR>.<MINOR>` base.

It prints the chosen tag and whether it is an exact match. **Record the tag in
the report**, e.g. `Analyzed against v6.6.30` or
`Analyzed against v6.6 (nearest to vendor 6.6.0-1014, +N backports — delta noted)`.

### Manual equivalent

```sh
cd linux
git fetch --tags
git checkout v6.6.30          # or the nearest tag from `git tag -l 'v6.6.*'`
```

### 2.1 Vendor / distro kernel source repositories

For vendor builds, get the **vendor's own** source (it carries the backports, so
struct offsets and line numbers match) instead of only approximating with an
upstream tag. Identify the vendor from the version suffix, then clone the matching
tree and check out the branch/tag for the printed version.

| Version suffix / clue | Vendor | Where to get source |
|---|---|---|
| `-velinux`, `.bsk`, `v5.4.y.bsk.z` | **ByteDance veLinux** | `https://github.com/openvelinux/kernel` — branches like `5.4.143-velinux` / `v5.4.y.bsk.z`; see the repo's Branches/Tags/Releases pages for the exact build |
| `.tl2`, `.tl3`, `.tlinux`, `.tencent` | **TencentOS / OpenCloudOS** | `https://github.com/Tencent/TencentOS-kernel` (and `https://github.com/OpenCloudOS/OpenCloudOS-Kernel`) — pick the branch/tag matching the printed release |
| `.el7` (`3.10.0-*`), `.el8`, `.el9` | **RHEL / CentOS** | RHEL8/9 → CentOS Stream on GitLab `https://gitlab.com/redhat/centos-stream/src/kernel/centos-stream` (branches `c8s`/`c9s`/`c10s`). RHEL7/CentOS7 (`3.10.0-*`) → `https://git.centos.org/rpms/kernel` (branch `c7`), source inside the SRPM. Exact RHEL builds: the matching `kernel-<ver>.src.rpm` from `access.redhat.com` / a RHEL mirror |
| `-generic`, `-aws`, `~`, `Ubuntu` in banner | **Ubuntu** | Fastest: `apt-get source linux-image-$(uname -r)` on a matching box. Git: `https://git.launchpad.net/~ubuntu-kernel/ubuntu/+source/linux/+git/<series>` (e.g. `jammy`, `noble`), or browse `https://kernel.ubuntu.com/git/` — check out the tag matching the printed version |
| `.amzn2`, `.amzn2023` | Amazon Linux | `https://github.com/amazonlinux/linux` (branch per AL release) |
| `.oe`, `.oe1`, `.oe2203` | openEuler | `https://gitee.com/openeuler/kernel` (branch per release) |

Recipe (example, ByteDance veLinux):
```sh
git clone https://github.com/openvelinux/kernel velinux
cd velinux
git fetch --tags
git branch -a ; git tag        # find the branch/tag == printed version
git checkout 5.4.143-velinux   # the branch matching `uname -r`
```
For SRPM-based distros (RHEL7/CentOS7), extract the tree from the source RPM:
```sh
rpm2cpio kernel-3.10.0-693.el7.src.rpm | cpio -idmv   # yields linux-*.tar.xz + patches
```
Record the exact vendor branch/tag/SRPM used in the report's baseline table, and
still confirm critical field offsets with `crash> struct <type>` / `pahole`.

## 3. Grounding rules during analysis

- For every trace frame / suspect function, open it in the checked-out tree and
  quote the relevant `file:line`. The report's "Where" must point into this
  tree.
- Confirm the code path actually reaches the fault. If the source at this tag
  cannot produce the observed behavior, the hypothesis is wrong — revise it,
  don't rationalize it.
- Note version deltas: if the log's kernel is a vendor build with backports, a
  line number may shift. Match by *function + surrounding code*, not blind line
  numbers, and mark such conclusions `likely` until confirmed.
- **Use a CLOSE version — never a far one.** Structs, field offsets, and inlining
  change across releases, so reading a far release to explain a distant kernel
  (e.g. v5.4 for a 3.10 log) mis-maps registers/offsets. Stay on the same
  `vX.Y[.Z]` (or the nearest tag that actually *contains* the crashing
  function/struct).
- **Vendor backports (RHEL `3.10.0-693`, Tencent `*.tl2`, …):** the printed
  number can be misleading — a symbol may be backported from a much later
  upstream. Find the upstream tag where the code *first appears / matches* and
  use that, e.g.:
  ```sh
  # which upstream introduced the symbol?
  git log --oneline -S'ktime_get_update_offsets_now' -- kernel/time/timekeeping.c | tail
  # or check candidate tags directly (no checkout needed):
  for t in v3.10 v3.17 v3.18; do echo "== $t =="; \
    git grep -n 'struct tk_read_base {' $t -- include/linux/timekeeper_internal.h; done
  ```
  Then note the vendor tree may still differ and confirm field offsets on the
  crashing build with `crash> struct <type>` / `pahole -C <type> vmlinux`.
  (Worked example: `3.10.0-693` timekeeping matches **v3.17/v3.18**, where
  `ktime_get_update_offsets_now` + `tk_read_base` were introduced; vanilla
  `v3.10` lacks them, and v5.4 already moved/renamed the fields.)
- **Prefer the *vendor's own* source over an upstream approximation.** When the
  build is a vendor/distro kernel, fetch that vendor's actual tree (§2.1) and
  check out the branch/tag matching the printed version — it already contains
  the backports, so offsets/line numbers match. Only fall back to the nearest
  upstream tag when the vendor source is unavailable (then mark `likely`).
- **Offline / no source:** state it plainly and downgrade every
  source-dependent conclusion to `speculative`. Do not invent code behavior.

## 4. Confidence and source

| Evidence basis | Max confidence |
|----------------|----------------|
| Confirmed in source at the matched tag | `confirmed` |
| Matched a near tag / backported source | `likely` |
| No source consulted (offline) | `speculative` |

## Changelog
- v1: baseline extraction fields, version→tag mapping, clone/checkout recipe,
  source-grounding confidence rules.
- v2: must use a version CLOSE to the log (never a far release); vendor-backport
  handling — find the upstream tag where the symbol first appears (`git log -S`
  / `git grep <sym> <tag>`) and confirm offsets with `crash> struct`/`pahole`.
- v3: §2.1 vendor/distro source-repo map (ByteDance veLinux, TencentOS/
  OpenCloudOS, RHEL/CentOS, Ubuntu, Amazon Linux, openEuler) — prefer the
  vendor's own tree over an upstream approximation.
