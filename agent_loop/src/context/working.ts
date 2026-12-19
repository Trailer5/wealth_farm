import type { JsonObject, Message } from "../core/types.ts";
import { evidencePageProperties, EVIDENCE_RESULT_CHARS, pageEvidence, type EvidencePageInput } from "../tools/evidence.ts";
import type { ToolDefinition } from "../tools/tool.ts";

export function createWorkingContextTool<TContext>(): ToolDefinition<TContext> {
  return {
    name: "working_context",
    description: "Manage this run's tool results only. list shows refs and sizes. omit refs excludes redundant bodies from future summaries without changing sent messages. Keep needed facts first. read one ref to recover the original result even after a summary, without running it again. For pages use nextOffset as offset and revision as expectedRevision.",
    effect: "read",
    maxResultChars: EVIDENCE_RESULT_CHARS,
    inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
      action: { type: "string", enum: ["list", "omit", "read"] },
      refs: { type: "array", items: { type: "integer", minimum: 1 } }, ...evidencePageProperties,
    } },
    execute(input, { scope }) {
      if (!scope?.workingContext) throw new Error("No working context for this run");
      return { content: scope.workingContext(input) };
    },
  };
}

export class WorkingEvidence {
  readonly #results = new Map<number, { message: Message; name: string }>();
  readonly #omitted = new Map<Message, Message>();
  #listing?: string;

  record(index: number, message: Message, name: string) {
    if (message.role === "tool") this.#results.set(index, { message, name });
  }

  view(messages: readonly Message[]): readonly Message[] {
    return this.#omitted.size ? messages.map(message => this.#omitted.get(message) ?? message) : messages;
  }

  execute(input: JsonObject, coveredTo: number): string {
    const page = input as EvidencePageInput;
    if (input.action === "list") {
      if (this.#listing && (page.expectedRevision || page.offset)) return pageEvidence(this.#listing, page);
      const rows = Array.from(this.#results, ([ref, { name, message }]) => ({
        ref, name, chars: message.content.length, summarized: ref <= coveredTo, omitted: this.#omitted.has(message),
      }));
      this.#listing = JSON.stringify(rows);
      return pageEvidence(this.#listing, page);
    }
    const refs = input.refs as number[] | undefined;
    if (!refs?.length || refs.some(ref => !this.#results.has(ref))) throw new Error("Supply valid refs from list for this run");
    if (input.action === "read") {
      if (refs.length !== 1) throw new Error("Read one ref at a time");
      return pageEvidence(this.#results.get(refs[0]!)!.message.content, page);
    }
    if (input.action !== "omit") throw new Error("Unknown working context action");
    for (const ref of refs) {
      const { message } = this.#results.get(ref)!;
      this.#omitted.set(message, { ...message, content: `[omitted; working_context read refs=[${ref}]]` });
    }
    return "Selected results excluded from future summaries. Sent messages stay unchanged; originals remain readable this run.";
  }
}