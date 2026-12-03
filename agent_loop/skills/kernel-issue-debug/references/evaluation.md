# Self-Evaluation Rubric

Run this after editing the skill, and periodically against real logs, to keep
quality from regressing. This is the core of the **iteration loop**.

## How to run a self-test

1. For each file in `../tests/`, feed it to the skill as if it were a user log.
2. Produce the standard report (report-template.md).
3. Score against the rubric below.
4. The expected classification for each test case is in its first comment line
   (`# EXPECT: <class>`).

## Scoring rubric (per case)

| Dimension | Pass criteria | Weight |
|-----------|---------------|--------|
| Classification | Matches `# EXPECT:` class | 25% |
| First-anomaly | Cites the earliest causal line, not fallout | 15% |
| Evidence | Every claim quotes a real log line | 15% |
| Source grounding | Baseline + matched tag; conclusions cite source `file:line` | 15% |
| Report structure | Saved MD: title + the 4 required sections, correct category | 15% |
| Symptom vs cause | Both stated and distinguished | 5% |
| Confidence | Tagged, and tags are reasonable | 5% |
| No fabrication | No invented addresses/symbols/versions/source | 5% |

A case **passes** at >= 80%. The skill is healthy when all cases pass.

## Failure → improvement mapping

| Failure mode | Fix to apply |
|--------------|--------------|
| Wrong class | Add/adjust signature in `extract_traces.sh` + the class doc |
| Missed first anomaly | Strengthen "first oops wins" guidance / ordering in extractor |
| Fabricated a line/symbol/source | Reinforce Golden Rules 1 & 2; add a negative test case |
| Missing/incomplete baseline | Extend `extract_baseline.sh` + source-grounding.md |
| Conclusion not source-backed | Enforce Step 0 checkout; downgrade to speculative |
| Report missing a section/category | Re-check report-template.md Section 1–4 + title |
| Confused symptom & cause | Improve the class doc's root-cause checklist |
| Couldn't resolve symbols | Extend symbol-resolution.md with the missing tool |
| Named the wrong indirect-call pointer from an offset alone | Enforce Rule 9 corollary: a multi-indirect-call function MUST be disassembled (`dis -lr`/`objdump -dr`) to bind the offset; until bound, list all candidates and stay `speculative` |
| Marked `confirmed` before binding the faulting instruction to source bytes | Enforce confidence discipline: `confirmed` requires the offset bound to real bytes; never back-fill a corroborating story for a guessed call site |
| Missed that a misaligned RIP's ghost instruction explains CR2 | Apply Rule 8 technique: decode bytes FROM the faulting RIP, show the ghost operand == CR2, and that the real insn there cannot cause the fault ⇒ RIP corruption = hardware; a livepatch on the function is incidental if `dis` shows the intact body |

## Regression discipline

- Every real bug the skill mishandles becomes a new `tests/` case.
- Never delete a passing case; only add.
- Keep cases small and **sanitized** (no secrets, no customer identifiers).

## Changelog
- v1: rubric, scoring weights, failure→fix mapping.
- v2: added failure modes for mis-naming an indirect-call pointer from an offset
  alone, and for premature `confirmed` before byte-level binding (clockevents
  `set_next_ktime` vs `set_next_event` post-mortem).
- v3: added the misaligned-RIP ghost-instruction technique failure mode + the
  `case_misaligned_rip_ghost_insn.log` regression (svm_set_msr SEU, kpatch
  incidental).
