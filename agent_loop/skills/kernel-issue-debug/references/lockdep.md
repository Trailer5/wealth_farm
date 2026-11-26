# Lockdep — Circular Locking Dependency

Lockdep (`CONFIG_PROVE_LOCKING`) reports *potential* deadlocks before they
actually hang. The report is a proof; read it as one.

## Signature

```
======================================================
WARNING: possible circular locking dependency detected
6.1.0-foo #1 Tainted: G        W
------------------------------------------------------
kworker/3:2/412 is trying to acquire lock:
 ffff8881... (&b->lock){+.+.}-{3:3}, at: funcB+0x12/0x80

but task is already holding lock:
 ffff8882... (&a->lock){+.+.}-{3:3}, at: funcA+0x44/0x100

which lock already depends on the new lock.
```

## How to read it

Lockdep then prints `the existing dependency chain (in reverse order)`:

```
-> #1 (&a->lock){+.+.}: ... acquired while holding &b->lock
-> #0 (&b->lock){+.+.}: ... acquired while holding &a->lock
```

This is the classic **AB-BA inversion**:
- Path 1 takes `&a->lock` then `&b->lock`.
- Path 2 takes `&b->lock` then `&a->lock`.
- Run concurrently → deadlock.

## Lock state annotation `{+.+.}-{n:m}`

The 4 chars describe IRQ safety; the most important reading:
- A `-` in a position vs `+`/`?` tells whether the lock is taken with IRQs/softirqs
  enabled. A mismatch between the two paths can also be an **IRQ-unsafe →
  IRQ-safe** inversion (e.g. lock taken in process context AND in hardirq).

## Variants

- `inconsistent {HARDIRQ-ON-W} -> {IN-HARDIRQ-W} usage` — same lock used with
  and without IRQs disabled. Fix: consistent `spin_lock_irqsave`.
- `possible recursive locking` — same lock acquired twice on one path.

## Root-cause checklist

1. Identify the two (or more) locks by their names (`&a->lock`, `&b->lock`).
2. From each `at:` site, note the **acquisition order** in each path.
3. The fix is to **establish one global order** and make all paths obey it, or
   use `_nested` annotations / trylock where ordering can't be fixed.
4. Resolve the `at:` functions to file:line and confirm the order in source.

Lockdep is predictive: even if the machine did not hang this boot, the inversion
is a real bug to fix.

## Changelog
- v1: AB-BA inversion, IRQ-state inconsistency, recursive locking.
