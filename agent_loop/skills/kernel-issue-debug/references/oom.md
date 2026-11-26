# Out-Of-Memory (OOM) Analysis

The OOM killer fires when the kernel cannot satisfy an allocation and reclaim
fails. The dump tells you *who asked*, *what was available*, and *who got
killed*.

## Signature

```
stress-ng invoked oom-killer: gfp_mask=0x..., order=0, oom_score_adj=0
CPU: 7 PID: 8123 Comm: stress-ng ...
Call Trace:
 dump_stack+...
 out_of_memory+...
 __alloc_pages_slowpath+...
...
Mem-Info:
active_anon:... inactive_anon:... ...
Node 0 ...
Tasks state (memory values in pages):
[  pid  ]   uid  tgid total_vm      rss ... name
[   8123]  1000  8123   262144   261000 ... stress-ng
...
Out of memory: Killed process 8123 (stress-ng) total-vm:..., anon-rss:..., ...
```

## How to read it

1. **Who invoked it** — `<comm> invoked oom-killer`: the allocation that
   triggered reclaim failure (not necessarily the memory hog).
2. **gfp_mask / order** —
   - `order=0` → a single-page allocation failed → genuine memory exhaustion.
   - `order>=1` → needs contiguous pages → could be **fragmentation**, not raw
     exhaustion. Check free memory: if plenty is free but high-order failed,
     it's fragmentation.
   - `gfp_mask` with `GFP_KERNEL` vs `GFP_ATOMIC`/`GFP_NOWAIT` matters: atomic
     allocs can't reclaim and fail earlier.
3. **Mem-Info** — look at `free`, `active_anon`/`inactive_anon` (user pages),
   `slab_*` (kernel objects). High `*_anon` → application memory. High
   `SUnreclaim`/`slab` → a **kernel/driver leak**.
4. **Tasks state table** — sort mentally by `rss`. The biggest `rss`/`total_vm`
   is the prime memory consumer.
5. **Killed process** — the victim chosen by `oom_score`; may differ from the
   real hog (oom_score_adj tuning, cgroups).

## Distinguish the real cases

| Observation | Likely cause |
|-------------|--------------|
| One process with huge `rss` | Application leak / over-commit |
| Many processes, none huge, low free | Genuine undersized RAM / overcommit |
| High `Slab`/`SUnreclaim`, modest user RSS | **Kernel/driver memory leak** |
| `order>0` fails with free memory available | Fragmentation |
| cgroup `memory: ... oom` lines | Per-cgroup limit, not global |

## Root-cause checklist

1. Global OOM or cgroup OOM? (`memory cgroup out of memory` → cgroup limit.)
2. Identify the largest consumer from the task table.
3. Exhaustion vs fragmentation (order + free memory).
4. User memory vs kernel slab (Mem-Info breakdown). Kernel slab growth → chase
   the leaking subsystem (`slabtop`, `/proc/slabinfo` if live).
5. Correlate with workload: what ran at the timestamp of the first oom-killer
   invocation?

## Changelog
- v1: invocation vs victim, fragmentation vs exhaustion, slab leak detection.
