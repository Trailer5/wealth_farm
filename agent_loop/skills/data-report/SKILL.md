---
name: data-report
description: Turn data files (CSV, JSON, text logs) in the workspace into a verified Markdown report with the numbers computed by a script. Use when asked to summarise, count, aggregate or compare data and deliver a report.
---

# Data report

1. **Inspect before computing.** For CSV files run `python3 skills/data-report/scripts/profile_csv.py <file>`: it prints the row count, the columns with their inferred types, empty-value counts and a few sample values. For JSON or text, look at the structure with a short script or `head`.
2. **Compute with a script, not by hand.** Write the analysis to `output/analysis.py` (standard library first; install packages with pip only when needed) and run it. Numbers in the report must come from its output.
3. **Check the result.** Re-count one figure in a different way (for example a row count against `wc -l`, or a total against the sum of its parts). Note any rows that were skipped and why.
4. **Write `output/report.md`:**
   - one-paragraph summary with the key numbers;
   - a table per question asked;
   - method: input files, filters, how each figure was computed;
   - caveats: missing values, assumptions, anything not verified.
5. In the reply, give the summary and list the output files.
