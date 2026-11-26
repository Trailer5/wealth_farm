# kernel-issue-debug skill

A portable, LLM-agnostic skill for triaging and root-causing Linux kernel
problems from text logs (dmesg, serial console, kdump one-liners, test-harness
output such as AMD Field Health Check).

## Layout

```
kernel-issue-debug/
├── SKILL.md                     # Entry point: golden rules, procedure, iteration & porting
├── scripts/
│   ├── extract_baseline.sh      # Step 0: kernel/platform/BIOS/CPU/topo/cmdline + suggested git tag
│   ├── checkout_kernel_src.sh   # Step 0: clone upstream stable Linux & check out closest tag
│   ├── bitdiff.sh               # verify bit-flip / address-delta claims (per-nibble, exact for 64-bit)
│   └── extract_traces.sh        # POSIX-sh triage extractor (single source of truth for patterns)├── references/                  # Loaded on demand by class
│   ├── source-grounding.md      # Step 0: baseline + matching-source rules
│   ├── oops-panic.md
│   ├── lockups.md
│   ├── lockdep.md
│   ├── oom.md
│   ├── hardware-mce.md
│   ├── symbol-resolution.md
│   ├── report-template.md
│   ├── evaluation.md            # Self-test rubric (iteration loop)
│   └── porting.md               # Per-LLM porting checklist
└── tests/                       # Sanitized regression cases (one per class)
    ├── case_oops_null_deref.log
    ├── case_oom_single_hog.log
    ├── case_mce_corrected.log
    └── case_bert_prev_boot.log
```

## Use it

In chat, type `/kernel-issue-debug` (or just paste a kernel log and ask to
analyze it — the description triggers auto-load). Then point it at a log file.

Step 0 — baseline + matching source (always first):

```sh
sh scripts/extract_baseline.sh /path/to/dmesg.log
sh scripts/checkout_kernel_src.sh /path/to/linux 6.6.30
```

Quick manual triage:

```sh
sh scripts/extract_traces.sh /path/to/dmesg.log
```

## Iterate (improve over time)

1. Hit a log it mishandles → add the signature to `scripts/extract_traces.sh`
   and the relevant `references/*.md`.
2. Add a sanitized snippet to `tests/` with a `# EXPECT: <class>` first line.
3. Re-run all `tests/` and score with `references/evaluation.md` (pass ≥ 80%).
4. Keep `SKILL.md` a lean router; push detail into `references/`.

## Port to another LLM

Copy the whole folder into the target's skills dir
(`.github/skills/`, `.claude/skills/`, `.agents/skills/`, …), keep `name`
matching the folder, then run the `tests/` cases to verify. Full matrix in
`references/porting.md`. Scripts are POSIX `sh` + coreutils only; if the target
can't run shell, the script comments document the patterns to apply by hand.
