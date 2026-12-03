# Report Template

The final deliverable is a **saved Markdown document** (not just chat output).
Write it to a file named after the problem, e.g.
`analysis_<class>_<host-or-log>_<date>.md` (example:
`analysis_mce_node12_2026-06-26.md`), and tell the user its path.

Keep it evidence-anchored: every claim cites a log line or a source `file:line`;
every conclusion carries a confidence tag (`confirmed` / `likely` /
`speculative`). `confirmed` requires source proof at the Step-0 tag.

## Title

The H1 title must concisely capture **what class of problem** and **which
dmesg/log** was analyzed. Examples:

- `# Uncorrected Memory MCE on EPYC 9755 (node12 dmesg, 2026-06-26)`
- `# NULL-deref Oops in my_driver ISR (serial console, host fhc-07)`
- `# OOM-kill under MaxCoreStim (AMD FHC testfail_1 log)`

## Body structure (exact order)

> **两种语言都必须遵守 / Applies to BOTH languages**: 无论生成中文报告还是英文
> 报告，第 1 章都用标题「1. 基本信息」、第 2 章都用「2. 一句话结论」，且第 1 章
> 表格必须包含下方 10 项必填字段、缺失即填 `NA`。英文报告可保留英文括注，但字段
> 集合、顺序、NA 规则完全一致。

```markdown
# <concise title: problem class + which dmesg/log>

## 1. 基本信息 (System Baseline, from dmesg)
| Field | Value |
|-------|-------|
| 内核版本 (Kernel version) | <Linux version ... #N> |
| 分析用源代码 (Source used) | <vX.Y.Z — 精确匹配 exact | 基线版本一致 base-version +delta | 无 none (offline)> |
| 平台/主板 (Platform / board) | <DMI / Hardware name> |
| BIOS | <vendor version date> |
| CPU型号 (CPU model) | <model> |
| microcode版本 (microcode) | <revision=0x...> |
| kdump情况 (kdump) | <是否配置/触发 crashkernel、vmcore 是否生成> |
| 污点 (Taint) | <decoded taint flags> |
| NUMA配置 (NUMA) | <sockets / cores / threads, NUMA nodes> |
| 出错的任务 (Faulting task) | <comm/PID, e.g. "swapper/365 PID 0"> |

> 上表 10 项为**必填**。凡从 log 中未能提取到有效信息的字段，直接标记为 **NA**，不得省略行。

## 2. 一句话结论 (Conclusion, one sentence)
**保持极简：一句话说清「什么原因 → 引起什么问题」，并给出怀疑方向（硬件 / 软件 /
其它）。** 不要在这里堆证据、寄存器、偏移 —— 那些放到第 4 章。
Keep it minimal: ONE sentence — **<cause> → <problem>**, plus the suspected
direction. The suspected direction MUST be one of:
**硬件 (hardware)** | **软件 (software: kernel/driver/userspace)** |
**其它/待定 (other/undetermined)**。
- 模板 / template: 「**<原因>** 引起 **<问题>**，怀疑是 **<硬件 | 软件 | 其它>** 问题。」
- 例 / e.g. 「CPU 指令指针单比特翻转引起内核写非法地址崩溃，怀疑是**硬件**问题。」
  ("A CPU instruction-pointer single-bit flip caused a kernel write to a bad
  address — suspected **hardware** issue.")
- **Confidence**: <confirmed | likely | speculative>

## 3. Recommended Actions
<Branch by the category chosen in Section 2:>
- **If kernel bug**: name the offending function/commit and state whether an
  **upstream fix exists** (search `git log`, the stable trees, and
  lore.kernel.org). Give the fix commit hash + title if found and which stable
  releases carry it; otherwise say "no upstream fix found — candidate for a bug
  report" and what to file (subsystem, maintainers, reproducer).
- **If hardware/platform issue**: recommend escalating to **AMD engineers**,
  and list the exact data to hand over (PPIN/serial, socket, DIMM location,
  MCE bank/IPID/SYND/ADDR, BERT CPER, BIOS + microcode versions). Suggest
  reseat / replace / RMA or a firmware/microcode update as appropriate.
- **If performance issue**: state **what additional data to capture next**
  (e.g. `perf record` / `perf sched`, ftrace, `turbostat`, flamegraph,
  `/proc/pressure`, lockstat) and which hypothesis each would confirm.
- **If config/userspace**: the cmdline / sysctl / driver-option to change.

## 4. Detailed Analysis (evidence & source)

### 4.1 Triage
<which class, and the signature line(s) verbatim>

> <quoted log line>

### 4.2 Decoded facts
<RIP, call trace with file:line, registers / error code, offending process>

### 4.3 Disassembly ↔ source ↔ register mapping (whenever a `Code:`/RIP is decoded)
For replay-ability, do NOT stop at "the faulting instruction is X". Also lay out
the correspondence so a reviewer can re-walk it:
1. **Struct definitions** of every type touched, quoted from source with
   `path/file.h:NN` and the **field offsets** (annotate `/* +0x.. */`).
2. **The C source** of the faulting function (or closest-version reference,
   noting the version delta) with the relevant lines.
3. A **mapping table** with one row per key instruction:

   | asm line (off) | register | variable it holds (source) | resolved addr | struct offset |
   |---|---|---|---|---|
   | `0x1d mov (%rip),%r13` | `r13` | `tk->tkr_mono.clock` | `0x812ee4e0` | `tkr_mono+0x00` |
   | `0x2b mov 0x0(%r13),%rax` | `rax←[r13]` | `clock->read` | — | `clock+0x00` |

   - Resolve RIP-relative globals by back-computing the address from the RIP
     offset + displacement; note them and say to confirm names with
     `crash> sym <addr>` / `System.map`.
   - Distinguish **load-of-value** (`mov (%rip),%reg` = deref a global pointer)
     from **load-of-address** (`lea (%rip),%reg`) — they mean different variables.
   - Recognise post-Spectre **retpoline** thunks: a `mov (ptr),%rax` + direct
     `call <thunk>` is an *indirect* call `(*rax)(...)`, not a plain function call.
4. State, in one line, **which named variable the fault pins down** (e.g.
   "`tk_core.timekeeper.tkr_mono.clock == NULL`"), so the root cause is concrete.

### 4.4 Source grounding
<for each suspect function, quote the relevant source from the checked-out
tag with `path/file.c:NNN`, and explain how the code produces the fault>

```c
// drivers/foo/bar.c:123  (tag v6.6.30)
<the actual lines that prove the cause>
```

### 4.5 Root cause
- **What**: <immediate fault>
- **Where**: <function + file:line at the noted tag>
- **Why**: <cause, proven by the quoted source>
- **Trigger**: <process / driver / workload>

## 5. Gaps / Next Data Needed
- <missing vmlinux, truncated log, offline (no source), need full dmesg, etc.>

---
> ⚠️ **AI-generated**: This document was produced by an AI assistant
> (kernel-issue-debug skill). Verify all conclusions against the source and
> hardware before acting.

```

## Rules

- **Always save the document to a file** and report its path to the user.
- **Always auto-generate BOTH a Chinese and an English report** at the end of
  every analysis — do NOT ask the user first. Save two content-identical files
  (Chinese `分析总结_<class>_<host>_<date>.md` + English
  `analysis_<class>_<host>_<date>_EN.md`); only the prose language differs.
- End the document with the AI-generated label. Never add a person's signature
  or `Signed-off-by` without explicit authorization for that report.
- The **title** must name the problem class and the log source — never a
  generic title like "Analysis".
- **Annotate technical proper nouns / acronyms on FIRST use.** Any specialized
  term or abbreviation (e.g. **SEU**, **MCE**, **ECC**, **SMAP**, **PKU**,
  **IPI**, **RCU**, **NOHZ**, **CTO**, **AER**) must be expanded on its first
  occurrence: give the full English name **and** a short Chinese gloss, e.g.
  「SEU（Single Event Upset，单粒子翻转，指高能粒子导致的瞬态位翻转）」. English
  reports use the full name + a brief gloss, e.g. "SEU (Single Event Upset)".
  Later uses may just use the acronym.
- Section 2 is **one sentence** + a confidence tag — no hedging paragraphs.
- Every Section 4 conclusion must quote either a log line or source
  `file:line`. If a claim has neither, mark it `speculative` and say what is
  missing.
- If a field is unknown, write `unknown — <why>`; do not fabricate.
- **Every source-code reference/quote MUST carry its file path and line
  number(s)** — e.g. `kernel/irq_work.c:23` or `arch/x86/kvm/svm.c:3421-3435`,
  and state the kernel version/tag it was read from (e.g. `@v3.10`). When quoting
  a code block, annotate each relevant line with its line number (or lead with a
  `// path/file.c:NN` header). No bare snippets without file:line provenance.
- Whenever a `Code:`/RIP is decoded, include the **§4.3 disassembly ↔ source ↔
  register mapping** (struct defs with field offsets, the C source, and the
  per-instruction register→variable table) so the analysis is replay-able and
  the fault is pinned to a **named variable**, not just an instruction.
- For hardware cases, Section 3 must be hardware/escalation steps, not code.
- For kernel-bug cases, Section 3 must address upstream fix status explicitly.
