# Symbol Resolution — Address → file:line

Turn `func+0xoffset/0xsize` and raw addresses into source locations. Requires
the matching **vmlinux** (with debug info) or module `.ko`, and ideally the
`System.map` for that exact build. **Version must match the crashing kernel.**

## Disassembling the `Code:` line (use AT&T syntax)

The oops `Code:` dump is raw bytes with `regs->ip` wrapped in `<..>`. Decode it
with objdump (default is **AT&T** syntax — always prefer AT&T):

```sh
# put the bytes (drop the < >) into a raw file, then:
printf '\xc6\x03\x20\x48\x83\xc3\x01 ...' > code.bin
objdump -D -b binary -m i386:x86-64 -M att code.bin       # 64-bit, AT&T
# also disassemble starting AT the marked RIP byte to pin the faulting insn:
objdump -D -b binary -m i386:x86-64 -M att --start-address=<off> code.bin
```

- Count the bytes before `<..>` to get the RIP offset; disassemble both from 0
  (self-syncs to real boundaries) and from the RIP offset.
- **Watch for RIP landing mid-instruction or on a non-memory op.** If the `<..>`
  byte is inside a larger instruction (e.g. a `48` REX prefix precedes it), or
  the "faulting" instruction is register-only (`add`, `cmp`) yet `CR2` shows a
  data address, the printed `Code`/`RIP`/registers are **inconsistent with a
  clean fault** → suspect livepatch/ftrace-modified text (taint `K`) or memory
  corruption, and get the vmcore (`crash> dis <func>` shows the *live* bytes).

## Build a disassembly ↔ source ↔ register map (for replay-ability)

Decoding the faulting *instruction* is not enough — map it back to **named
variables** so a reviewer can re-walk the logic and the root cause names a
concrete field, not just a register. For each interesting instruction record:

1. **Struct definitions** of every type involved, quoted from source
   (`path/file.h:NN`) with the **field offsets** you rely on. Confirm offsets
   against the *crashing* build with `crash> struct <type>` /
   `pahole -C <type> vmlinux` — vendor/distro layouts can differ from upstream.
2. **The C source** of the faulting function (or nearest-version reference —
   note the version delta) so each asm block maps to a C statement.
3. A **register → variable** table, one row per key instruction:

   | asm (off) | register | variable (source) | resolved addr | struct offset |
   |---|---|---|---|---|

- **Resolve RIP-relative globals**: target = (address of the *next*
  instruction) + `disp32`. Back-compute the instruction address from
  `RIP = func+off` and the byte offset of the marker in `Code:`. Note the
  address and confirm the symbol with `crash> sym <addr>` / `System.map`.
- **`mov (%rip),%reg` (load value) vs `lea (%rip),%reg` (load address)** name
  *different* things: the former derefs a global pointer (reg = the pointer's
  value), the latter is the address of a global. Getting this wrong misnames
  the variable.
- **Retpoline**: `mov (ptr),%rax` then a *direct* `call <__x86_indirect_thunk_*>`
  is an **indirect** call `(*rax)(...)`, not a plain call — common in post-2018
  builds (Spectre v2). Don't read the thunk as the real callee.
- **A function offset with MULTIPLE indirect calls ⇒ you MUST disassemble to bind
  the offset; never name the pointer by narrative.** If `func+off` (or a
  backtrace return address) lands in a function that has more than one indirect
  call (e.g. `clockevents_program_event` calls both `dev->set_next_ktime` at one
  line and `dev->set_next_event` at another), the raw offset alone does **not**
  tell you which call faulted. A backtrace address is the **return** address =
  the instruction *after* a `call`; enumerate every `call` whose next instruction
  equals that offset. Resolve it with `crash> dis -lr <func>` /
  `objdump -dr`, then read the operand (`mov 0xNN(%rdi),%rax` → the field at
  `+0xNN`) to learn *which* pointer. **Until the offset is bound to real bytes,
  list ALL candidate calls and keep the conclusion `speculative` — do NOT pick
  the "common/typical" one (e.g. the famous `set_next_event==NULL`) and do NOT
  invent a corroborating story.** (Real post-mortem: with only a dmesg trace,
  `clockevents_program_event+0x9f` was mis-assigned to `set_next_event`; the
  vmcore `dis -lr` showed `+0x9a call *rax` with `rax=0x10(%rdi)` =
  `set_next_ktime`, i.e. the KTIME branch, overturning the guess.)
- A load of `[reg+0]` where the struct's field-0 is a function pointer, followed
  by `mov reg,%rdi; call thunk`, is the classic `obj->op(obj)` virtual-call
  idiom (e.g. `clock->read(clock)`); if `reg==0` the *object pointer* was NULL.
- **Deterministic operand vs `CR2` mismatch ⇒ hardware.** A RIP-relative read has
  a *fixed* effective address (`next_RIP + disp32`), independent of registers. If
  the faulting `mov disp(%rip),%reg` targets a known global (e.g.
  `tk_core.timekeeper.tkr_mono.xtime_nsec` at `0xffffffff8xxxxxxx`) yet `CR2` is a
  totally different address (e.g. a low/user address), **and the adjacent
  same-form RIP-relative reads of the same struct succeeded**, the address
  generation was corrupted → suspect **hardware (SEU/CPU)**, not a NULL/logic bug.
  Corroborate: `CR2` resolving to a *present* page of wrong privilege (`PTE` US=1
  under `CR4.SMAP/PKE`) means SMAP/PKU merely *caught* the stray access; and a
  long uptime with a **single** fault excludes a static miscompile/kpatch
  relocation (which would fault on every call). Still `kpatch list` /
  `crash> dis <func>` first to rule out livepatch.
- **Executed control-flow that disagrees with frozen memory ⇒ hardware, too.**
  The deterministic-vs-memory test is not only for addresses — it also applies to
  **branch direction**. If a taken branch's condition reads *self-consistent,
  correct* data in the vmcore that says the branch should NOT have been taken
  (e.g. crashed inside the `if (dev->features & CLOCK_EVT_FEAT_KTIME)` body while
  `dev->features == 3` has no KTIME bit, calling a legitimately-`NULL`
  `set_next_ktime`), then the **device/struct is not corrupt** — the CPU took a
  branch it shouldn't have → **hardware (CPU transient / microcode erratum)**.
  Prove the struct is self-consistent first (here `features` lacking KTIME ↔
  `set_next_ktime==NULL` is the *normal* pairing), and check whether the same
  signature recurs on other CPUs / an old microcode is in play.
- **Misaligned `RIP`: decode the "ghost instruction" and match it to `CR2`.**
  When `RIP` is not on an instruction boundary, disassemble the bytes **starting
  at the faulting `RIP`** (that is what the CPU decoded), not at the boundary.
  The misaligned decode is the **ghost instruction**; its operand very often
  *exactly* explains the fault. Recipe: (1) from `crash> dis -lr <func>` /
  `objdump -dr`, confirm `RIP` sits inside an instruction (boundaries are the
  listed `+0xNN` addresses); (2) `bitdiff.sh RIP nearest_boundary` — a single-bit
  delta is the SEU signature; (3) decode the real bytes from `RIP` by hand (e.g.
  `00 31 c0` → `add %dh,(%rcx)`); (4) show the ghost operand equals `CR2` / the
  fault type (write vs read); (5) show the *real* instruction at that RIP cannot
  produce the fault (different register/target). Worked case: `svm_set_msr+0x68`
  (single-bit from `+0x69`), real insn `mov %r13,0x3af8(%rdi)` (kernel write, no
  `%rcx`), but ghost `add %dh,(%rcx)` with `RCX==CR2==0x05ad557b` → RIP
  corruption = **hardware (SEU)**; the kpatch on `svm_set_msr` was incidental
  because the `dis` body was the intact original.

## Quickest: faddr2line (in-tree script)

```sh
# scripts/faddr2line lives in the kernel source tree
./scripts/faddr2line /path/to/vmlinux 'func+0x4a/0x120'
```
For a module symbol `func+0x4a/0x120 [my_driver]`, point it at the module's
unstripped object:
```sh
./scripts/faddr2line /lib/modules/$(uname -r)/.../my_driver.ko 'func+0x4a/0x120'
```

## Decode a whole trace: decode_stacktrace.sh

```sh
# Paste the dmesg trace on stdin
cat oops.txt | ./scripts/decode_stacktrace.sh /path/to/vmlinux /path/to/source
```
It rewrites each frame with file:line inline. Best for full `Call Trace` blocks.

## addr2line (raw addresses)

```sh
addr2line -e /path/to/vmlinux -f -i 0xffffffff81234abc
```
Works only for absolute addresses; for KASLR'd logs you must subtract the
randomization offset first (or use a non-KASLR/`nokaslr` build).

## gdb (interactive)

```sh
gdb /path/to/vmlinux
(gdb) list *(func+0x4a)
(gdb) info line *0xffffffff81234abc
```

## Getting the right vmlinux

- Distro kernels: install the matching `*-dbg` / `*-debuginfo` package
  (`vmlinux` ends up under `/usr/lib/debug/...`).
- Self-built: it's in the build tree root (`vmlinux`), built with
  `CONFIG_DEBUG_INFO=y`.
- Verify match: the `Linux version ... #N` string and `System.map` build-id
  must equal the crashing kernel's. A mismatched vmlinux yields **plausible but
  wrong** lines — always confirm the version banner.

## KASLR note

If the log shows randomized addresses, prefer offset-form symbols
(`func+0x..`) with `faddr2line` (KASLR-agnostic) rather than absolute
`addr2line`. Or reproduce with `nokaslr` on the kernel command line.

## When no vmlinux is available

State this explicitly. You can still:
- Use the symbol *names* in the trace to identify the subsystem/driver.
- Read the named functions from matching upstream source (note the version).
- Mark line-level conclusions as `speculative`.

## Reading `?`-prefixed (unreliable) frames — analyse, do not skip

On x86 frame-pointer/guess unwinders, a `?` before a symbol means the unwinder
found that address on the stack but is **not certain it is a live call frame**.
`?` means *uncertain*, **not** *irrelevant* — every route in a callback/trace
must be examined.

- **Never dismiss a `?` frame unexamined.** For each one, decide and *state*
  whether it is (a) stale residue from an earlier call on the same stack, or
  (b) a genuine lead — and give the reason.
- **Distinguish the live chain from residue by call-graph plausibility**: if a
  `?` frame cannot be called by the frame below it, it is not part of *this*
  live chain — but it may still be a meaningful footprint of a *recent* path on
  the same stack (especially the NMI/IST stacks, which are reused).
- **A specific, coherent cluster of `?` symbols is usually real signal**, not
  noise. Example: `ghes_copy_tofrom_phys` + `ioremap_page_range` +
  `vunmap_page_range` + `unmap_kernel_range_noflush` together are the fingerprint
  of a GHES CPER record mapped in NMI via the pre-fixmap ioremap path (a known
  deadlock — see hardware-mce.md). Skipping these because they were `?` would
  miss the root cause.
- **Random, incoherent single `?` symbols** (unrelated one-offs with no call
  relationship) are more likely leftover residue — but still say so explicitly.
- When possible, resolve `?` frames with `faddr2line`/`decode_stacktrace.sh` to
  confirm whether the offset lands inside a real call site.

**Lesson learned:** treating `?` frames as automatically ignorable once led to
missing a GHES-in-NMI `ioremap_page_range()` deadlock. Analyse every route.

## Changelog
- v1: faddr2line, decode_stacktrace, addr2line, gdb, KASLR, version matching.
- v2: how to read `?`-prefixed frames — analyse every route, never skip a `?`.
- v3: disassemble `Code:` with objdump AT&T; RIP-mid-instruction / non-memory-op
  = livepatch/corruption signal.
- v4: build a disassembly ↔ source ↔ register map (struct defs + offsets, C
  source, per-instruction register→variable table); resolve RIP-relative
  globals; value-load vs address-load; retpoline thunks; `obj->op(obj)` idiom.
