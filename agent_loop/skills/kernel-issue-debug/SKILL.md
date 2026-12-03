---
name: kernel-issue-debug
description: 'Analyze Linux kernel logs (dmesg / serial console / vmcore one-line summaries / test-harness logs) to triage and root-cause crashes. Use for kernel panic, oops, BUG, WARN, call trace, soft/hard lockup, RCU stall, hung task, OOM kill, lockdep deadlock, MCE/hardware errors, NULL pointer dereference, page fault, and driver crashes. Trigger words: dmesg, kernel log, panic, oops, call trace, BUG, WARNING, lockup, RCU stall, hung_task, OOM, MCE, faddr2line, decode stacktrace, vmlinux, RIP, kernel debug.'
---

# Kernel dmesg Debug

A portable, LLM-agnostic workflow for triaging and root-causing Linux kernel
problems from text logs (dmesg, serial console, kdump one-liners, or
test-harness output such as AMD Field Health Check logs).

This skill assumes the ability to read text, run shell commands, and (for
source grounding in Step 0) `git`-clone the upstream kernel tree — ideally with
network access to https://github.com/torvalds/linux, or a pre-existing local
mirror. It does NOT depend on any vendor-specific tool, IDE, or model feature,
so it ports cleanly between LLMs (see [Porting](#porting-to-other-llms)). If no
source can be fetched, the workflow still runs but source-dependent conclusions
are downgraded to `speculative`.

## When to Use

- A log contains: `Kernel panic`, `Oops`, `BUG:`, `WARNING:`, `Call Trace:`,
  `RIP:`, `soft lockup`, `hard LOCKUP`, `rcu_sched stall`, `hung task`,
  `Out of memory`, `oom-kill`, `general protection fault`, `unable to handle
  kernel NULL pointer`, `MCE`, `Hardware Error`, `lockdep`, `INFO: possible
  circular locking dependency`.
- A test harness reports a failure and you need to find the kernel-side cause.
- You have a `vmlinux` / `System.map` and want to resolve addresses to lines.

## Golden Rules (read first)

1. **Quote evidence, never invent it.** Every conclusion must cite an exact log
   line. If the log lacks the data, say so — do not guess addresses, symbols,
   or versions.
2. **Ground every conclusion in source code — at a version CLOSE to the log's
   kernel.** After identifying the kernel version (Step 0), analysis MUST be
   backed by the actual kernel source at the **closest matching tag**. Quote the
   relevant function/lines. Never assert behavior that you cannot point to in the
   source — no reasoning that departs from the real code path.
   - **The source version MUST be close to the log's kernel.** Do NOT read a far
     release (e.g. using v5.4 to explain a 3.10 log): structs, field offsets and
     inlining differ between versions and will mislead the register/offset
     mapping. Pick the same `vX.Y[.Z]` (or the nearest one that actually
     *contains* the crashing function/struct) and record the delta.
   - **Vendor/distro backports** (e.g. RHEL `3.10.0-693`, Tencent `*.tl2`,
     ByteDance `*-velinux`/`.bsk`): the numeric version can be misleading — a
     function may be backported from a much later upstream. **Prefer the
     vendor's own source tree** (see source-grounding.md §2.1 for the repo map:
     veLinux `github.com/openvelinux/kernel`, TencentOS
     `github.com/Tencent/TencentOS-kernel`, RHEL/CentOS CentOS-Stream GitLab /
     `git.centos.org`, Ubuntu `apt-get source` / launchpad, …). If the vendor
     tree is unavailable, use the **upstream version where that code first
     appears / matches** (find it with `git log -S<symbol>` or by grepping tags),
     not the vanilla tag of the printed number, and flag that the vendor tree may
     still differ (confirm offsets with `crash> struct` / `pahole`). Downgrade
     such conclusions to `likely` until confirmed against the exact build.
3. **First oops wins.** The *first* fault in the log is usually the root cause;
   later traces are often fallout. Always find the earliest anomaly.
4. **Separate symptom from cause.** A `Call Trace` shows *where* it died, not
   *why*. State both explicitly.
5. **Report confidence.** Mark each conclusion as `confirmed`, `likely`, or
   `speculative`. A conclusion is at most `likely` until confirmed against
   source.
6. **Verify arithmetic mechanically — never eyeball hex.** Any bit-position,
   XOR, offset, or address-delta claim MUST be checked with a tool, not by
   reading hex digits. For bit flips / address deltas run
   `sh ./scripts/bitdiff.sh <hexA> <hexB>` and quote its output (it reports the
   exact differing bit indices and popcount). Eyeballing hex mis-numbers bits
   and mis-counts nibbles — do not do it.
7. **Analyse every frame — a `?` is not permission to skip.** In a `Call Trace`
   or callback, examine *each* route/symbol, including `?`-prefixed (unreliable)
   frames. `?` means "the unwinder is not certain this is a live frame," NOT
   "irrelevant." A specific, meaningful symbol cluster among the `?` frames
   (e.g. `ghes_copy_tofrom_phys` + `ioremap_page_range` + `vunmap_page_range`)
   is often a real fingerprint of a recent code path and can be the actual root
   cause. For each `?` frame, decide and state *why* it is either stale residue
   or a genuine lead — do not dismiss it unexamined.
8. **A mid-instruction RIP ⇒ hardware, unless livepatched.** Always check that
   `RIP` lands on a valid instruction boundary (disassemble the `Code:` in AT&T,
   count bytes to the `<..>` marker). If `RIP` points *inside* an instruction
   (or at a register-only op while `CR2` shows a data address), it is an
   instruction-pointer corruption: **first rule out livepatch/ftrace/kprobe on
   that function** (`kpatch list`, `crash> dis <func>`); **if the path is NOT
   livepatched, classify it as a hardware (CPU / single-event-upset) issue.**
   Use `bitdiff.sh` to compare `RIP` against the nearest valid boundary — a
   single-bit difference is a smoking gun for an SEU. Then chase MCE/EDAC and
   CPU/microcode/RMA, not the source logic.

   **Technique — a misaligned `RIP`: decode the "ghost instruction" and check it
   explains `CR2`.** When `RIP` is mid-instruction, disassemble the *real* bytes
   *starting at the faulting `RIP`* (not at the boundary) — the CPU decoded the
   byte stream from there. That misaligned decode is the **ghost instruction**,
   and its operands very often **exactly explain the fault**: e.g. `RIP` slipped
   from `svm_set_msr+0x69` to `+0x68` (single-bit, `bitdiff` bit 0); the real
   instruction there (`mov %r13,0x3af8(%rdi)`) writes a *kernel* address and does
   not touch `%rcx`, yet the fault is a write to `CR2=RCX=0x05ad557b`; decoding
   the bytes from `+0x68` (`00 31 c0`) gives `add %dh,(%rcx)` — a write through
   `%rcx`, which **matches `CR2` exactly**. When the ghost instruction's target
   equals `CR2` (and the real instruction at that RIP cannot produce the fault),
   you have proven **instruction-pointer corruption = hardware (SEU)**, and any
   livepatch on the function is incidental (the intact `dis` body rules the patch
   out). Steps: (1) confirm RIP is not a boundary; (2) `bitdiff` RIP vs the
   nearest boundary; (3) decode bytes *from RIP*; (4) show the ghost operand ==
   `CR2` / fault type; (5) confirm the real instruction there cannot cause it.

   **Corollary — a deterministic operand address that disagrees with `CR2` ⇒
   hardware.** A **RIP-relative** operand (`mov disp(%rip),%reg`, ModRM.rm=101)

   has a **fixed** effective address = `next_RIP + disp32`, independent of any
   register. If the faulting instruction is such a read of a known kernel global,
   but `CR2` is a wildly different address (e.g. a low/user address while the
   global lives at `0xffffffff8xxxxxxx`), **and the immediately adjacent
   same-form RIP-relative reads in the same function succeeded**, then the
   effective-address generation was corrupted → **hardware (SEU/CPU)**, not a
   NULL/logic bug. Reinforce with: (a) `CR2` maps to a *present* page of the
   wrong privilege (`PTE` US=1 under `CR4.SMAP/PKE`) — SMAP/PKU merely *caught*
   the stray access, it is not the cause; (b) a long uptime with a **single**
   fault rules out a static miscompile/kpatch-relocation (those would fault on
   *every* call). Still run `kpatch list` / `crash> dis <func>` first.

   **Corollary 2 — executed *control-flow* that disagrees with frozen memory is
   also hardware.** The deterministic-vs-memory test extends from addresses to
   **branch direction**: if the crash is inside a branch body whose condition,
   read from *self-consistent, correct* vmcore data, says the branch should NOT
   have been taken (e.g. faulting on a `NULL set_next_ktime` inside
   `if (dev->features & CLOCK_EVT_FEAT_KTIME)` while `dev->features == 3` has no
   KTIME bit, and `features`-no-KTIME ↔ `set_next_ktime==NULL` is the *normal*
   pairing), then the **struct is not corrupt** — the CPU took a branch it must
   not have ⇒ **hardware (CPU transient / microcode erratum)**. First prove the
   struct is self-consistent, then check for the same signature on other CPUs and
   an old BIOS/microcode.
9. **Always build a disassembly ↔ source ↔ register map (mandatory every
   issue).** For every analysis, do not stop at "the faulting instruction is X."
   Produce, and put in the report (§4.3), the full correspondence needed to
   *replay* the fault: (a) the **struct definitions** of every type involved,
   quoted from source with `file:line` and **field offsets**; (b) the **C source
   lines** of the faulting function (nearest tag, note the delta); (c) the
   **disassembly lines**; and (d) a **register → variable table** stating which
   register holds which source variable (resolve RIP-relative globals, note
   `mov`=value-load vs `lea`=address-load, recognise retpoline thunks). Pin the
   fault to a **named variable** (e.g. `tk_core.timekeeper.tkr_mono.clock ==
   NULL`), not merely an instruction. If no `Code:`/registers are present in the
   log, say so and map as far as the trace allows.

   **Corollary — a function offset with MULTIPLE indirect calls MUST be
   disassembled; never name the pointer by narrative.** If `func+off` (or a
   backtrace return address) lands in a function with more than one indirect call
   (e.g. `clockevents_program_event` calls both `set_next_ktime` and
   `set_next_event`), the offset alone does not say which one faulted — a
   backtrace address is the **return** address (instruction *after* the `call`).
   Bind it with `crash> dis -lr <func>` / `objdump -dr` and read the operand
   (`mov 0xNN(%rdi),%rax` → field at `+0xNN`) to learn the pointer. **Until the
   offset is bound to real bytes, list ALL candidates and keep the conclusion
   `speculative`; do NOT pick the "typical" call (e.g. the famous
   `set_next_event==NULL`) and do NOT fabricate a corroborating story.** A
   conclusion may only be `confirmed` once the faulting instruction is tied to
   source bytes. (Post-mortem: a dmesg-only guess mis-named
   `clockevents_program_event+0x9f` as `set_next_event`; the vmcore `dis -lr`
   proved it was the `set_next_ktime` KTIME-branch call.)
10. **PCIe AER is its own class; for a Completion Timeout, name which END
   failed.** Never read an AER bit without first identifying **whose AER
   capability logged it** (the same bit means opposite things on requester vs
   completer). A **Completion Timeout (bit 14) is logged by the *Requester***
   (it got no completion). Determine direction from the logging BDF: CTO in an
   **endpoint** ⇒ endpoint requested, **upstream/host** didn't answer; CTO in a
   **Root Port** ⇒ host requested, **the downstream device** didn't answer. Do
   **not** conclude from one end — require a **symmetric partner error**
   (Surprise Down / DPC / UR / CA / Internal) at the other BDF and same
   timestamp, else attribute to the requester's own link/slot. All-zero
   **Header Log ≠ illegal packet** (CTO logs no header); a real bad packet sets
   **Malformed TLP/ECRC** with a non-zero header. See
    [pcie-aer.md](./references/pcie-aer.md).

## Procedure

### Step 0 — Baseline & source ground truth (mandatory, do first)

Before any triage, establish *what system this is* and *get the matching
source*. Run the helper:

```sh
sh ./scripts/extract_baseline.sh <logfile>
```

It extracts and tabulates the basics every analysis depends on:

| Field | dmesg source |
|-------|--------------|
| Kernel version + build | `Linux version 6.x.y-... #N SMP ...` |
| Compiler / build date | same `Linux version` line |
| Platform / board | `DMI:`, `Hardware name:` |
| BIOS vendor / version / date | `DMI: ... BIOS <ver> <date>` |
| CPU model | `smpboot: CPU0: <model>`, `microcode:` |
| CPU topology | `smpboot: ... Package/Core/Thread`, `CPU(s):`, NUMA `node` lines |
| Microcode revision | `microcode: ... revision=0x...` |
| Kernel cmdline | `Command line:` / `Kernel command line:` |
| Taint | `Tainted:` |

Then **fetch the matching source** and check out the closest tag (see
[source-grounding.md](./references/source-grounding.md) for full recipe):

```sh
# one-time clone (or reuse an existing mirror)
git clone https://github.com/torvalds/linux.git
# map the dmesg version to the closest tag and check it out
sh ./scripts/checkout_kernel_src.sh /path/to/linux "6.6.30"
```

Rules for source grounding:
- Derive the tag from the `Linux version` string (e.g. `6.6.30` → tag `v6.6.30`;
  an `-rcN` build → that rc tag; a distro/vendor build → the nearest upstream
  `vX.Y` or `vX.Y.Z`). Record exactly which tag you used and note the delta if
  it is not an exact match.
- **The tag MUST be close to the log's kernel version.** Never substitute a far
  release. If the exact function/struct is missing at the vanilla tag of the
  printed number (common with **vendor backports** such as RHEL `3.10.0-693` /
  `*.tl2` / `*-velinux`), prefer the **vendor's own source tree**
  (source-grounding.md §2.1 repo map) checked out at the matching branch/tag;
  else find the upstream tag where that code actually appears
  (`git log -S<symbol> -- <file>`, or `git grep <symbol> <tag> -- <file>` across
  candidate tags) and use that — then note that the vendor tree may still differ
  and confirm field offsets with `crash> struct <type>` / `pahole -C <type>`.
- All subsequent steps read code from this checked-out tree. Every root-cause
  claim must cite `file:line` from it.
- If the source cannot be fetched (offline), say so explicitly and downgrade
  every source-dependent conclusion to `speculative`.

### Step 1 — Triage: classify the failure

Scan for the signatures below and pick the dominant class. Run the helper to
extract the relevant blocks:

```sh
sh ./scripts/extract_traces.sh <logfile>
```

(If you cannot run scripts, do the same grep manually — see the script source
for the exact patterns.)

| Class | Primary signature | Deep-dive reference |
|-------|-------------------|---------------------|
| Panic / Oops / BUG | `Kernel panic`, `Oops:`, `BUG:`, `RIP:` | [oops-panic.md](./references/oops-panic.md) |
| WARNING | `WARNING: CPU: ... at` | [oops-panic.md](./references/oops-panic.md) |
| Soft/Hard lockup | `soft lockup`, `hard LOCKUP`, `watchdog` | [lockups.md](./references/lockups.md) |
| RCU stall | `rcu_sched ... stall`, `rcu_preempt` | [lockups.md](./references/lockups.md) |
| Hung task | `hung_task`, `blocked for more than` | [lockups.md](./references/lockups.md) |
| Lockdep deadlock | `possible circular locking dependency` | [lockdep.md](./references/lockdep.md) |
| OOM | `Out of memory`, `oom-kill`, `invoked oom-killer` | [oom.md](./references/oom.md) |
| Hardware / MCE | `Machine Check`, `MCE`, `Hardware Error`, `EDAC` | [hardware-mce.md](./references/hardware-mce.md) |
| BERT / APEI / GHES | `BERT:`, `Error records from previous boot`, `section_type:`, `Generic Hardware Error Source` | [hardware-mce.md](./references/hardware-mce.md) |
| **PCIe AER error** | `PCIe Bus Error`, `AER:`, `aer_uncor_status`, `Completion Timeout`, `Malformed TLP`, `section_type: PCIe`, `severity=` | [pcie-aer.md](./references/pcie-aer.md) |
### Step 2 — Extract the decoded facts

From the chosen block, pull out and tabulate:

- Kernel version / build (`Linux version ...`, `tainted` flags)
- Faulting instruction pointer: `RIP:` (or `PC` on ARM), `Code:` bytes
- The **call trace** (function frames in order)
- Offending process: `comm`, `pid`, `CPU`
- Relevant registers / error code (e.g. page-fault error bits)
- Taint flags (`Tainted: G ...`) — decode them, they reveal out-of-tree
  modules, previous warnings, etc.

**Mandatory for every issue (Golden Rule 9):** whenever a `Code:`/`RIP`/register
dump is present, build the **disassembly ↔ source ↔ register map** now —
disassemble the `Code:` in AT&T, quote each involved **struct definition with
field offsets** (`file:line`) and the **C source** of the faulting function, and
tabulate **which register holds which source variable** (resolving RIP-relative
globals; `mov`=value vs `lea`=address; retpoline thunks). This goes into report
§4.3 and must pin the fault to a **named variable**, not just an instruction.
See [symbol-resolution.md](./references/symbol-resolution.md) (“Build a
disassembly ↔ source ↔ register map”).

### Step 3 — Resolve symbols (if vmlinux available)

Turn `func+0x1a/0x40` offsets into file:line. See
[symbol-resolution.md](./references/symbol-resolution.md) for `faddr2line`,
`decode_stacktrace.sh`, `gdb`, and `addr2line` recipes. Cross-check the
resolved file:line against the source tree checked out in Step 0.

### Step 4 — Root-cause reasoning

Use the matching reference doc's checklist. **Read the actual source** at the
Step-0 tag for every function in the trace before concluding. Always answer:

1. **What** failed (the immediate fault).
2. **Where** (function + file:line in the checked-out source tree).
3. **Why** (the underlying cause, proven by the source logic at that line:
   null deref, lock inversion, memory exhaustion, bad hardware, etc.).
4. **Who** triggered it (process / driver / workload).

If the source at that tag does not support a hypothesis, discard the
hypothesis — do not bend the explanation to fit.

### Step 5 — Produce the report (save a Markdown document)

**ALWAYS auto-generate BOTH a Chinese and an English report at the end of every
analysis — do NOT ask the user first.** Save two Markdown files (e.g. Chinese
`分析总结_<class>_<host-or-log>_<date>.md` + English
`analysis_<class>_<host-or-log>_<date>_EN.md`) following
[report-template.md](./references/report-template.md), and tell the user both
paths. The two files MUST be content-identical (same §1 table, same §2 verdict,
same evidence); only the prose language differs. Each document MUST have, in
this order:

1. **Title** — concisely names the problem class **and** which dmesg/log it is
   (no generic "Analysis" titles).
2. **Section 1 — System Baseline**: the basics pulled from dmesg in Step 0
   (kernel version, source tag analyzed, platform, BIOS, CPU model, CPU
   topology, microcode, cmdline, taint).
3. **Section 2 — Conclusion (one sentence)**: state the category —
   **kernel bug** | **hardware/platform issue** | **performance issue** |
   **config/userspace** | **undetermined** — plus a confidence tag.
4. **Section 3 — Recommended Actions**, branched by category:
   - *kernel bug* → is there an **upstream fix**? give the commit hash/title and
     which stable releases carry it; else say none found and what to file.
   - *hardware/platform* → escalate to **AMD engineers**; list exact data to
     hand over (PPIN/serial, socket, DIMM location, MCE bank/IPID/SYND/ADDR,
     BERT CPER, BIOS/microcode); suggest reseat/replace/RMA or firmware update.
   - *performance* → what **additional data to capture** next (perf, ftrace,
     turbostat, /proc/pressure, lockstat…) and what each would confirm.
5. **Section 4 — Detailed Analysis**: the step-by-step reasoning with quoted
   evidence and the referenced **source `file:line`** at the Step-0 tag.
   This MUST include the **§4.3 disassembly ↔ source ↔ register mapping**
   (struct defs + field offsets, C source, per-instruction register→variable
   table) whenever a `Code:`/`RIP` was decoded — a required item for every issue
   (Golden Rule 9).
6. **AI-generated label** (mandatory): end the document with
   a `---` rule, then a note marking it as AI-generated
   (`> ⚠️ **AI-generated**: produced by an AI assistant; verify before acting`),
   Do not add a person's signature or `Signed-off-by` unless that person
   explicitly authorized it for this report.

Keep it evidence-anchored and confidence-tagged.

## Iteration Method (improving this skill over time)

Treat the skill as a living asset. After each real investigation:

1. **Capture misses.** If the skill mis-classified or missed a signature, add
   the new pattern to `scripts/extract_traces.sh` and the right reference doc.
2. **Add a regression case.** Drop a sanitized snippet into `tests/` (one file
   per failure class) so future edits can be sanity-checked.
3. **Self-evaluate.** Re-run the skill against `tests/` and confirm each case
   still classifies correctly. See [evaluation.md](./references/evaluation.md)
   for the scoring rubric.
4. **Keep SKILL.md lean.** Push detail into `references/`; the main file should
   stay a router (< 500 lines). If a reference exceeds ~400 lines, split it.
5. **Version the changes.** Note what changed and why at the top of each
   reference doc's changelog section, so the rationale survives model handoffs.

## Porting to Other LLMs

This skill is intentionally tool-agnostic. To use it under a different agent:

1. **Copy the whole folder** `kernel-issue-debug/` into that agent's skills
   directory:
   - VS Code Copilot: `.github/skills/` or `.agents/skills/`
   - Claude (Code / Agents): `.claude/skills/`
   - Generic: `~/.agents/skills/` (personal) or any path the runtime scans.
   A single source folder can be shared via symlink to all three.
2. **No frontmatter changes needed** for the body. The only field some runtimes
   ignore is `argument-hint`; everything else (`name`, `description`) is
   standard. Keep `name` matching the folder.
3. **If the target has no skill loader**, paste `SKILL.md` as a system/context
   prompt and attach the `references/*.md` on demand — the progressive-loading
   design means the body alone is enough to start.
4. **Scripts use POSIX `sh`** and core utils (`grep`, `sed`, `awk`) only — no
   bashisms, no Python required — so they run anywhere. If the target LLM cannot
   execute shell, the script comments document the exact patterns to apply by
   hand.
5. **Validate after porting** by running the `tests/` cases (Iteration Method,
   step 3). If all classify correctly, the port is good.

See [porting.md](./references/porting.md) for a per-platform checklist.

## References

- [source-grounding.md](./references/source-grounding.md) — baseline extraction + clone/checkout matching kernel source
- [oops-panic.md](./references/oops-panic.md) — panic / oops / BUG / WARNING
- [lockups.md](./references/lockups.md) — soft/hard lockup, RCU stall, hung task
- [lockdep.md](./references/lockdep.md) — circular locking dependency
- [oom.md](./references/oom.md) — out-of-memory analysis
- [hardware-mce.md](./references/hardware-mce.md) — MCE / EDAC / hardware errors
- [pcie-aer.md](./references/pcie-aer.md) — PCIe AER errors (CTO requester/completer, UR, Malformed TLP, GHES-fatal)
- [symbol-resolution.md](./references/symbol-resolution.md) — address → file:line
- [report-template.md](./references/report-template.md) — output format
- [evaluation.md](./references/evaluation.md) — self-test rubric
- [porting.md](./references/porting.md) — per-LLM porting checklist
