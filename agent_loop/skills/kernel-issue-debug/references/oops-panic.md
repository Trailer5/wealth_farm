# Panic / Oops / BUG / WARNING

The most common and highest-signal class. The **first** such event in the log
is almost always the root cause.

## Signatures

| Type | Signature | Severity |
|------|-----------|----------|
| Panic | `Kernel panic - not syncing: <reason>` | Fatal, system halts |
| Oops | `Oops: <code> [#n]`, `BUG: unable to handle ...` | Often fatal |
| BUG | `BUG: <subsystem> ...` (e.g. `BUG: scheduling while atomic`) | Serious |
| WARNING | `WARNING: CPU: x PID: y at <file>:<line> <func>+0x..` | Recoverable, but a real bug |
| GPF | `general protection fault: <code>` | Fatal |
| NULL deref | `BUG: unable to handle kernel NULL pointer dereference at <addr>` | Fatal |
| Paging | `BUG: unable to handle page fault for address: <addr>` | Fatal |

## Anatomy of an oops

```
BUG: unable to handle kernel NULL pointer dereference at 0000000000000008
PGD 0 P4D 0
Oops: 0002 [#1] SMP NOPTI
CPU: 12 PID: 4823 Comm: kworker/12:1 Tainted: G    B   W  5.15.0-foo #1
RIP: 0010:my_driver_isr+0x4a/0x120 [my_driver]
Code: 48 8b 47 08 ...
RSP: 0018:ffffc900... RAX: 0000000000000000 ...
Call Trace:
 <IRQ>
 __handle_irq_event_percpu+0x4c/0x190
 handle_irq_event+0x39/0x60
 ...
```

Extract, in order:
1. **Fault type & address** — first line. Address `0000000000000008` = NULL +
   offset 8 → a struct member dereferenced through a NULL pointer.
2. **Oops error code** — `Oops: 0002` decodes via the page-fault error bits
   (see below).
3. **RIP** — `my_driver_isr+0x4a/0x120 [my_driver]` → fault is at offset 0x4a
   into `my_driver_isr`, in out-of-tree module `my_driver`. **This is where to
   resolve a line number.**
4. **Taint** — `G B W`: `B` = bad page / BUG previously, `W` = warned before,
   `G` = proprietary-free. Decode all flags; they hint at prior damage.
5. **Call Trace** — read top-down; the top frame below `RIP` is the caller path.

## Page-fault / Oops error code bits

The hex code after `Oops:` (or page-fault `error_code`) is a bitmask:

| Bit | Set means |
|-----|-----------|
| 0 (P) | 0 = page not present, 1 = protection violation |
| 1 (W/R) | 0 = read, 1 = write |
| 2 (U/S) | 0 = kernel mode, 1 = user mode |
| 3 (RSVD) | reserved bit violation (often bad page tables / HW) |
| 4 (I/D) | instruction fetch |

Example `0002`: bit1 set → **write**, bit0 clear → to a **not-present** page,
kernel mode → a kernel write to an unmapped address (classic NULL write).

## WARNING handling

A `WARNING:` is a `WARN_ON()` firing. It is not fatal but flags a real
violated invariant. The `at <file>:<line> <func>` is given directly — no symbol
resolution needed. Read the source at that line to find the asserted condition.

## Root-cause checklist

1. Is the faulting address NULL or near-NULL (< 0x1000)? → uninitialized / freed
   pointer. Trace where it should have been set.
2. Is it a wild/large address? → memory corruption, use-after-free, or stack
   overflow. Cross-check with KASAN lines if present.
3. Which module owns `RIP`? `[modname]` in brackets = that driver. No brackets =
   core kernel.
4. Is the trace in `<IRQ>` / `<NMI>` context? → interrupt-handler bug; watch for
   sleeping-in-atomic.
5. Resolve `RIP` and the top trace frames to file:line
   (see symbol-resolution.md), then read the source.

## Single-bit-flip check (hardware vs software)

Before blaming software, compare the **faulting address (`CR2`)** against the
same pointer as held in the registers (`RDI`/`RSI`/`RBX`/`R12`/... — whatever
the faulting instruction dereferences). If they differ by **one bit** (after
accounting for a small `+N` struct-field offset), that is the fingerprint of a
**transient hardware bit flip** (SEU in core/cache/TLB, or marginal DRAM), not
a software bug. Software bugs give NULL, poison (`0x6b6b...`, `0x5a5a...`), or
wholesale garbage — not a clean-in-registers pointer that flipped one bit only
in the access.

**Always verify the bit math with the tool — never eyeball hex:**

```sh
sh ../scripts/bitdiff.sh <register_pointer> <CR2>
# e.g.
sh ../scripts/bitdiff.sh 0xffff8805bb5204d8 0xffff8885bb5204dc
#   popcount = 2 differing bit(s)   → bits 39 and 2
#   (bit 2 = the +0x4 field offset; bit 39 = the actual flip)
```

`popcount == 1` (after removing the legitimate field offset) ⇒ single-bit flip
⇒ likely hardware. When you find this, pivot to hardware-mce.md: pull MCE/EDAC
/BERT, check ECC CE/UE trends, and escalate with the DIMM/socket data. Note:
manual hex reading routinely mis-numbers bits (a nibble is 4 bits; bit N has
value 2^N) — that is exactly why `bitdiff.sh` exists.

## Mis-aligned RIP (instruction-pointer corruption) — hardware unless livepatched

Always verify that `RIP` lands on a **valid instruction boundary**. Disassemble
the `Code:` bytes in AT&T (see symbol-resolution.md), count bytes to the `<..>`
marker, and check whether the marked byte begins a real instruction.

Red flags that `RIP` is corrupted:
- the `<..>` byte is *inside* a larger instruction (e.g. a `48` REX prefix
  precedes it) — RIP is mid-instruction;
- the "faulting" instruction is register-only (`add`, `cmp`, `mov reg,reg`) yet
  the oops is a `#PF` with a data `CR2`;
- `RIP` is a **single bit** away from a nearby valid boundary (test with
   `bitdiff.sh` on the `func+off` offsets — function base is ≥16-byte aligned so
   the low bits come from the offset).

Decision rule:
1. **Rule out livepatch/ftrace/kprobe on that function first** — taint `K`,
   `kpatch list`, `/sys/kernel/livepatch/*`, `crash> dis <func>` (a trampoline
   `call`/`jmp`/`int3` at entry, or replaced text, makes the printed `Code`/RIP
   misleading). If patched, analyse the patch, not the hardware.
2. **If the function is NOT livepatched, classify as a hardware issue**
   (CPU / single-event upset in the instruction pointer). A misaligned RIP that
   is a single-bit flip of a valid (esp. memory-write) instruction is the
   textbook SEU signature. Pivot to hardware-mce.md: pull MCE/EDAC, check for
   other odd RIPs on the same core/socket, update microcode/BIOS, RMA the CPU if
   it recurs.

Example (real case): `RIP = number+0x104` landed mid-`add`; `bitdiff.sh 0x104
0x100` = single bit (bit 2) from `number+0x100`, the `movb $0x20,(%rbx)` store —
i.e. the IP was bumped one bit off the real faulting instruction ⇒ hardware SEU
(pending the livepatch check).

## Changelog
- v1: initial NULL-deref / GPF / WARNING coverage.
- v2: single-bit-flip (hardware vs software) check via bitdiff.sh.
- v3: mis-aligned RIP rule — hardware (SEU) unless the function is livepatched.
