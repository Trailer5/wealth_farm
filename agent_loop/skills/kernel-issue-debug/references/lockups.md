# Soft/Hard Lockup, RCU Stall, Hung Task

These are **liveness** failures: a CPU or task stopped making progress. Unlike
an oops, the printed trace shows the *stuck* code, which usually *is* the cause.

## Soft lockup

```
watchdog: BUG: soft lockup - CPU#23 stuck for 22s! [stress-ng:7781]
```

Meaning: CPU#23 ran in the kernel without scheduling for >watchdog_thresh
(default 20s). The attached stack is the loop it is stuck in.

Causes to check:
- A long/infinite loop holding a spinlock or with preemption disabled.
- Excessive work in an interrupt/softirq.
- Lock contention storm.

The stack's top frames point at the spinning code. If it is in a lock acquire
path, pair with lockdep.md.

## Hard lockup

```
NMI watchdog: Watchdog detected hard LOCKUP on cpu 5
```

Meaning: CPU#5 stopped servicing interrupts (worse than soft lockup, detected
via NMI). Usually: IRQs disabled in a long loop, deadlock with IRQs off, or
hardware. The stack is the offending path.

**Special cases when the interrupted context is the idle task**
(`swapper/N`, `default_idle` / `native_safe_halt`), i.e. the CPU was *halted*,
not looping — a software spin is unlikely; check these instead:
- **GHES-in-NMI `ioremap_page_range()` deadlock**: if the stack (even as `?`
  frames) shows `ghes_copy_tofrom_phys` + `ioremap_page_range` +
  `vunmap_page_range` + `unmap_kernel_range_noflush`, a firmware-first GHES NMI
  mapped its error record with the unsafe pre-fixmap ioremap path in NMI and
  can deadlock. See hardware-mce.md → "GHES-in-NMI ioremap deadlock" (upstream
  fix `4f89fa286f67` + `b39ab98e2f47`).
- Otherwise a prolonged **SMI/SMM** or **LAPIC/interrupt-delivery** stall: check
  MSR `SMI_COUNT` (0x34) / `turbostat` SMI, `/proc/interrupts` LAPIC-timer,
  `clocksource`/`tsc` messages.

## RCU stall

```
rcu: INFO: rcu_sched self-detected stall on CPU
rcu:  23-....: (5250 ticks this GP) idle=...
```

Meaning: a CPU did not pass through an RCU quiescent state in time — it has been
in-kernel too long (often the same root cause as a soft lockup). Read:
- `self-detected` → the stalled CPU printed its own stack (that's the culprit).
- `detected by` → another CPU noticed; the stalled CPU's stack may be dumped
  separately, find it.

## Hung task

```
INFO: task fsync_worker:1234 blocked for more than 122 seconds.
      Tainted: G ...
"echo 0 > /proc/sys/kernel/hung_task_timeout_secs" disables this message.
task:fsync_worker state:D stack:0 pid:1234 ...
Call Trace:
 __schedule+0x...
 schedule+0x...
 io_schedule+0x...
 ...
```

Meaning: a task was in **uninterruptible sleep (D state)** for >timeout. This is
*waiting*, not spinning. The trace shows *what it is waiting on*:
- `io_schedule` / block layer → stuck I/O (slow/dead disk, storage driver).
- `rwsem`/`mutex` wait → blocked on a lock held by someone else (find the
  holder; check lockdep.md).
- `wait_for_completion` → a completion that never fired.

## Root-cause checklist

1. Spinning (soft/hard lockup, RCU) vs waiting (hung task)? Different cause
   families.
2. Identify the held or awaited resource from the top non-scheduler frames.
3. For waits, find the **holder/blocker** — search the log for another task in
   the same lock/path.
4. Correlate timestamps: what started just before the stall window?
5. Resolve frames to file:line and read the loop/wait condition.

## Changelog
- v1: soft/hard lockup, RCU stall, hung task coverage.
