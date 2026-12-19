import { createHash } from "node:crypto";
import { DECISION_VALUES, REPORT_STATUSES, type DeliverableFacts, type ItemAudit, type ReportAudit, type ReportDecision, type ReportMeta, type ReportStatus, type ReportSummary } from "./types.ts";

// A report is one Markdown file: a small front matter block, then fixed sections. The owner reviews it on the page or in
// an editor; decisions are lines inside "## 需要你决定" blocks, so both ways produce the same file.

export const REPORT_ID_PATTERN = /^R-\d{8}-\d{3}$/;
export const SECTIONS = Object.freeze({
  summary: "摘要",
  decisions: "需要你决定",
  findings: "调查结论",
  ideas: "想法",
  notices: "知会",
  comments: "其他意见",
  log: "处理记录",
});
const NONE = "（无）";

export class ReportFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportFormatError";
  }
}

export type ParsedReport = { readonly meta: ReportMeta; readonly body: string; readonly decisions: readonly ReportDecision[] };

export function reviewIndex(report: ParsedReport): string {
  const { meta, body, decisions } = report;
  const comments = body.split("\n");
  const start = comments.findIndex(line => line.trim() === `## ${SECTIONS.comments}`);
  return [
    `### ${meta.id} (revision ${meta.revision}) ${meta.title}`,
    ...decisions.map(item => `${item.id} ${item.title}: ${item.decision}\n${item.comment}`),
    start < 0 ? body : comments.slice(start).join("\n"),
  ].join("\n");
}

export function reportTag(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseReport(source: string): ParsedReport {
  const text = source.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) throw new ReportFormatError("report must start with a --- front matter block");
  const end = text.indexOf("\n---\n", 4);
  if (end < 0) throw new ReportFormatError("front matter block is not closed with ---");
  const fields = new Map<string, string>();
  for (const line of text.slice(4, end).split("\n")) {
    if (!line.trim()) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) throw new ReportFormatError(`invalid front matter line: ${line.slice(0, 80)}`);
    fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  const id = fields.get("id") ?? "";
  if (!REPORT_ID_PATTERN.test(id)) throw new ReportFormatError(`invalid report id ${JSON.stringify(id)}`);
  const status = fields.get("status") as ReportStatus;
  if (!REPORT_STATUSES.includes(status)) throw new ReportFormatError(`status must be one of ${REPORT_STATUSES.join(", ")}`);
  const revision = Number(fields.get("revision"));
  if (!Number.isInteger(revision) || revision < 1) throw new ReportFormatError("revision must be a positive integer");
  const tasks = (fields.get("tasks") ?? "")
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const meta: ReportMeta = {
    id,
    ...(fields.get("incident") ? { incidentId: fields.get("incident") } : {}),
    title: fields.get("title") ?? "",
    status,
    revision,
    created: fields.get("created") ?? "",
    updated: fields.get("updated") ?? "",
    tasks,
  };
  const body = text.slice(end + 5).replace(/^\n+/, "");
  return { meta, body, decisions: parseDecisions(body) };
}

export function renderReport(meta: ReportMeta, body: string): string {
  const header = [
    "---",
    `id: ${meta.id}`,
    `title: ${singleLine(meta.title)}`,
    `status: ${meta.status}`,
    `revision: ${meta.revision}`,
    `created: ${meta.created}`,
    `updated: ${meta.updated}`,
    `tasks: [${meta.tasks.join(", ")}]`,
    ...(meta.incidentId ? [`incident: ${singleLine(meta.incidentId)}`] : []),
    "---",
    "",
  ].join("\n");
  return `${header}${body.replace(/\r\n/g, "\n").replace(/\s+$/, "")}\n`;
}

type Range = { readonly start: number; readonly end: number };

// Lines of "## name" up to the next level-2 heading; start is the heading line.
function sectionRange(lines: readonly string[], name: string): Range | undefined {
  const start = lines.findIndex((line) => line.trim() === `## ${name}`);
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !/^##\s/.test(lines[end]!)) end += 1;
  return { start, end };
}

function decisionBlocks(lines: readonly string[]): (Range & { id: string; title: string })[] {
  const section = sectionRange(lines, SECTIONS.decisions);
  if (!section) return [];
  const blocks: (Range & { id: string; title: string })[] = [];
  for (let index = section.start + 1; index < section.end; index += 1) {
    const match = /^###\s+(D\d+)\b\s*(.*)$/.exec(lines[index]!);
    if (!match) continue;
    let end = index + 1;
    while (end < section.end && !/^###\s/.test(lines[end]!)) end += 1;
    blocks.push({ id: match[1]!, title: match[2]!.trim(), start: index, end });
  }
  return blocks;
}

const FIELD = { proposal: /^-\s*建议[:：]\s?(.*)$/, decision: /^-\s*决定[:：]\s*(.*)$/, comment: /^-\s*意见[:：]\s?(.*)$/ };

function dedent(lines: readonly string[]): string {
  return lines.map((line) => line.replace(/^ {2}/, "")).join("\n").trim();
}

function indentContinuation(text: string): string {
  const [first = "", ...rest] = text.trim().split("\n");
  return [first, ...rest.map((line) => (line.trim() ? `  ${line}` : ""))].join("\n");
}

function parseDecisions(body: string): ReportDecision[] {
  const lines = body.split("\n");
  return decisionBlocks(lines).map((block) => {
    const inner = lines.slice(block.start + 1, block.end);
    const find = (pattern: RegExp) => inner.findIndex((line) => pattern.test(line));
    const proposalAt = find(FIELD.proposal);
    const decisionAt = find(FIELD.decision);
    const commentAt = find(FIELD.comment);
    const detailEnd = [proposalAt, decisionAt, commentAt].filter((at) => at >= 0).sort((a, b) => a - b)[0] ?? inner.length;
    const detail = inner.slice(0, detailEnd).join("\n").trim();
    const proposalEnd = [decisionAt, commentAt].filter((at) => at > proposalAt).sort((a, b) => a - b)[0] ?? inner.length;
    const proposal = proposalAt < 0 ? "" : dedent([FIELD.proposal.exec(inner[proposalAt]!)![1]!, ...inner.slice(proposalAt + 1, proposalEnd)]);
    const decision = decisionAt < 0 ? "pending" : (FIELD.decision.exec(inner[decisionAt]!)![1]!.trim().toLowerCase() || "pending");
    const comment = commentAt < 0 ? "" : dedent([FIELD.comment.exec(inner[commentAt]!)![1]!, ...inner.slice(commentAt + 1)]);
    return { id: block.id, title: block.title, detail, proposal, decision, comment };
  });
}

export function pendingDecisionCount(decisions: readonly ReportDecision[]): number {
  return decisions.filter((item) => item.decision === "pending").length;
}

export function summarizeReport(text: string): ReportSummary {
  const parsed = parseReport(text);
  return { ...parsed.meta, decisions: parsed.decisions.length, pendingDecisions: pendingDecisionCount(parsed.decisions) };
}

// Model-written text must not create headings that change the report structure.
function demoteHeadings(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/^#{1,3}(\s)/gm, "####$1").trim();
}

// Detail text must not contain lines the parser would read as the owner's decision fields.
function escapeFields(text: string): string {
  return text.replace(/^(\s*)-(\s*(?:建议|决定|意见)[:：])/gm, "$1\\-$2");
}

// proposal: the recommendation the owner approves or rejects; detail: what the owner needs to judge it.
export type DraftDecision = { readonly title: string; readonly detail?: string; readonly proposal: string; readonly audit?: ItemAudit };
export type DraftFinding = { readonly title: string; readonly detail: string; readonly audit?: ItemAudit };

export type ReportDraft = {
  readonly summary: string;
  readonly decisions?: readonly DraftDecision[];
  // Finished investigations and other results that need no decision.
  readonly findings?: readonly DraftFinding[];
  // Proposals and ways of working worth the owner's attention; they need no decision.
  readonly ideas?: string;
  readonly notices?: string;
};

export function composeReportBody(draft: ReportDraft): string {
  const decisions = draft.decisions ?? [];
  const findings = draft.findings ?? [];
  const blocks = decisions.map((item, index) =>
    [
      `### D${index + 1} ${singleLine(item.title)}`,
      ...(item.detail?.trim() ? [escapeFields(demoteHeadings(item.detail)), ""] : []),
      `- 建议：${indentContinuation(demoteHeadings(item.proposal))}`,
      "- 决定：pending",
      "- 意见：",
    ].join("\n"),
  );
  return [
    `## ${SECTIONS.summary}`,
    demoteHeadings(draft.summary),
    `## ${SECTIONS.decisions}`,
    blocks.length ? blocks.join("\n\n") : NONE,
    ...(findings.length ? [`## ${SECTIONS.findings}`, findings.map((item) => `### ${singleLine(item.title)}\n\n${demoteHeadings(item.detail)}`).join("\n\n")] : []),
    ...(draft.ideas?.trim() ? [`## ${SECTIONS.ideas}`, demoteHeadings(draft.ideas)] : []),
    ...(draft.notices?.trim() ? [`## ${SECTIONS.notices}`, demoteHeadings(draft.notices)] : []),
    `## ${SECTIONS.comments}`,
    "",
  ].join("\n\n");
}

const MAX_LISTED_FILES = 15;

// The changed files of each deliverable, from facts the deployment gathered.
export function renderDeliverables(facts: readonly DeliverableFacts[]): string {
  return facts
    .map((fact) => {
      const added = fact.files.reduce((sum, file) => sum + file.added, 0);
      const deleted = fact.files.reduce((sum, file) => sum + file.deleted, 0);
      const head = `**代码**：\`${singleLine(fact.name)}\`${fact.base ? `（基于 \`${fact.base.slice(0, 10)}\`）` : ""}，${fact.files.length} 个文件，+${added} −${deleted}`;
      if (!fact.files.length) return head;
      const rows = fact.files.slice(0, MAX_LISTED_FILES).map((file) => `| \`${file.path.replace(/\|/g, "\\|")}\` | ${file.added} | ${file.deleted} |`);
      const more = fact.files.length > MAX_LISTED_FILES ? ["", `另有 ${fact.files.length - MAX_LISTED_FILES} 个文件。`] : [];
      return [head, "", "| 文件 | 增 | 删 |", "|---|---:|---:|", ...rows, ...more].join("\n");
    })
    .join("\n\n");
}

export function composeReportAudit(meta: ReportMeta, draft: ReportDraft, replaces: readonly string[] = []): ReportAudit {
  return {
    report: meta.id,
    created: meta.created,
    ...(replaces.length ? { replaces: [...replaces] } : {}),
    items: [
      ...(draft.decisions ?? []).map((item, index) => ({ ref: `D${index + 1}`, title: item.title, ...item.audit })),
      ...(draft.findings ?? []).map((item, index) => ({ ref: `F${index + 1}`, title: item.title, ...item.audit })),
    ],
  };
}

function replaceLines(lines: string[], range: Range, replacement: readonly string[]): string[] {
  return [...lines.slice(0, range.start), ...replacement, ...lines.slice(range.end)];
}

function setSection(body: string, name: string, content: string): string {
  const lines = body.split("\n");
  const range = sectionRange(lines, name);
  const replacement = [`## ${name}`, "", ...content.replace(/\r\n/g, "\n").trim().split("\n"), ""];
  if (!range) return `${body.replace(/\s+$/, "")}\n\n${replacement.join("\n")}`;
  return replaceLines(lines, range, replacement).join("\n");
}

function appendToSection(body: string, name: string, entry: string): string {
  const lines = body.split("\n");
  const range = sectionRange(lines, name);
  if (!range) return `${body.replace(/\s+$/, "")}\n\n## ${name}\n\n${entry}\n`;
  let insertAt = range.end;
  while (insertAt > range.start + 1 && !lines[insertAt - 1]!.trim()) insertAt -= 1;
  return [...lines.slice(0, insertAt), entry, "", ...lines.slice(range.end)].join("\n");
}

export type DecisionChange = { readonly decision?: string; readonly comment?: string };

function applyDecision(body: string, id: string, change: DecisionChange): string {
  let lines = body.split("\n");
  const block = decisionBlocks(lines).find((item) => item.id === id);
  if (!block) throw new ReportFormatError(`unknown decision ${id}`);
  if (change.decision !== undefined && !(DECISION_VALUES as readonly string[]).includes(change.decision)) {
    throw new ReportFormatError(`decision must be one of ${DECISION_VALUES.join(", ")}`);
  }
  const inner = lines.slice(block.start + 1, block.end);
  let commentAt = inner.findIndex((line) => FIELD.comment.test(line));
  if (change.decision !== undefined) {
    const decisionAt = inner.findIndex((line) => FIELD.decision.test(line));
    const line = `- 决定：${change.decision}`;
    if (decisionAt >= 0) inner[decisionAt] = line;
    else if (commentAt >= 0) {
      inner.splice(commentAt, 0, line);
      commentAt += 1;
    } else inner.push(line);
  }
  if (change.comment !== undefined) {
    const text = `- 意见：${indentContinuation(change.comment.replace(/\r\n/g, "\n"))}`.replace(/\s+$/, "");
    const kept = commentAt >= 0 ? inner.slice(0, commentAt) : [...inner];
    while (kept.length && !kept[kept.length - 1]!.trim()) kept.pop();
    inner.splice(0, inner.length, ...kept, ...text.split("\n"), "");
  }
  lines = replaceLines(lines, { start: block.start + 1, end: block.end }, inner);
  return lines.join("\n");
}

export type ReportReview = {
  // Full replacement of the body, when the owner edited the text itself.
  readonly body?: string;
  readonly decisions?: Readonly<Record<string, DecisionChange>>;
  readonly comment?: string;
};

// The owner's save: applies the edits and marks the report reviewed.
export function applyReview(source: string, review: ReportReview, now: string): string {
  const { meta, body: current } = parseReport(source);
  let body = review.body !== undefined ? review.body.replace(/\r\n/g, "\n") : current;
  for (const [id, change] of Object.entries(review.decisions ?? {})) body = applyDecision(body, id, change);
  if (review.comment !== undefined) body = setSection(body, SECTIONS.comments, review.comment);
  return renderReport({ ...meta, status: "reviewed", revision: meta.revision + 1, updated: now }, body);
}

// The manager's confirmation that it acted on a reviewed report; the owner's decisions and comments stay untouched.
// A report with decisions still pending goes back to the owner instead of being put away.
export function acknowledgeReview(source: string, note: string, now: string, discard = false): string {
  const { meta, body, decisions } = parseReport(source);
  if (meta.status !== "reviewed") throw new ReportFormatError(`report ${meta.id} is ${meta.status}, not reviewed`);
  const pending = pendingDecisionCount(decisions) > 0;
  if (discard && (pending || decisions.some(({ decision }) => decision === "revise"))) {
    throw new ReportFormatError(`report ${meta.id} has unresolved decisions and cannot be discarded`);
  }
  const entry = `- ${now} ${indentContinuation(demoteHeadings(note))}`;
  const status = discard ? "discarded" : pending ? "awaiting-review" : "acknowledged";
  return renderReport({ ...meta, status, revision: meta.revision + 1, updated: now }, appendToSection(body, SECTIONS.log, entry));
}

// Puts away a report that a newer one replaces; its pending decisions live on in the newer report.
export function closeReport(source: string, note: string, now: string): string {
  const { meta, body } = parseReport(source);
  if (meta.status === "closed" || meta.status === "discarded") throw new ReportFormatError(`report ${meta.id} is already ${meta.status}`);
  const entry = `- ${now} ${indentContinuation(demoteHeadings(note))}`;
  return renderReport({ ...meta, status: "closed", revision: meta.revision + 1, updated: now }, appendToSection(body, SECTIONS.log, entry));
}

// A note in 处理记录 that leaves the status and the owner's text as they are, for example the outcome of a merge.
export function appendReportLog(source: string, note: string, now: string): string {
  const { meta, body } = parseReport(source);
  const entry = `- ${now} ${indentContinuation(demoteHeadings(note))}`;
  return renderReport({ ...meta, updated: now }, appendToSection(body, SECTIONS.log, entry));
}
