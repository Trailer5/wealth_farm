import { createHash } from "node:crypto";

export const EVIDENCE_PAGE_CHARS = 30_000;
export const EVIDENCE_RESULT_CHARS = 32_000;

export const evidencePageProperties = {
  offset: { type: "integer", minimum: 0 },
  maxChars: { type: "integer", minimum: 1, maximum: EVIDENCE_PAGE_CHARS },
  expectedRevision: { type: "string", minLength: 64, maxLength: 64 },
} as const;

export type EvidencePageInput = { readonly offset?: number; readonly maxChars?: number; readonly expectedRevision?: string };

export function pageEvidence(content: string, { offset = 0, maxChars = EVIDENCE_PAGE_CHARS, expectedRevision }: EvidencePageInput): string {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > content.length) throw new RangeError("offset is outside the evidence; restart at offset 0");
  if (!Number.isSafeInteger(maxChars) || maxChars < 1 || maxChars > EVIDENCE_PAGE_CHARS) throw new RangeError("invalid evidence page size");
  if (offset === 0 && expectedRevision === undefined && content.length <= maxChars) return content;
  const revision = createHash("sha256").update(content).digest("hex");
  if (expectedRevision !== undefined && expectedRevision !== revision) throw new Error("evidence changed; restart at offset 0");
  let end = Math.min(offset + maxChars, content.length);
  if (/[\uD800-\uDBFF]/.test(content.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(content.charAt(end))) end += 1;
  return `${JSON.stringify({ offset, nextOffset: end < content.length ? end : null, totalChars: content.length, revision })}\n${content.slice(offset, end)}`;
}