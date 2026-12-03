import type { JsonObject, Message, ToolCall, Usage } from "../core/types.ts";
import type { JsonSchema } from "../tools/schema.ts";

export type ToolSpec = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
};

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "other";

export type ModelRequest = {
  readonly messages: readonly Message[];
  readonly tools: readonly ToolSpec[];
};

export type ModelRequestDiagnostics = {
  readonly instructionsPlacement: "none" | "top_level" | "input";
  readonly instructionsHash: string;
  readonly toolsHash: string;
  readonly toolCount: number;
  readonly reasoningEffort?: string;
};

export type ModelObserver = {
  // Streaming adapters report assistant text as it arrives; the complete response is still returned at the end.
  readonly onTextDelta?: (text: string) => void;
  readonly onRequestDiagnostics?: (diagnostics: ModelRequestDiagnostics) => void;
};

export type ModelResponse = {
  readonly content: string;
  readonly toolCalls: readonly ToolCall[];
  readonly finishReason: FinishReason;
  readonly model?: string;
  readonly usage?: Usage;
  // Kept on the assistant message and sent back with the next request.
  readonly providerItems?: readonly JsonObject[];
};

export type ModelAdapter = {
  readonly model?: string;
  generate(request: ModelRequest, signal: AbortSignal, observer?: ModelObserver): Promise<ModelResponse>;
};

export type ModelStreamDiagnostics = {
  readonly httpStatus: number;
  readonly requestIds?: Readonly<Record<string, string>>;
  readonly responseId?: string;
  readonly lastEvent?: string;
  readonly events: number;
  readonly end: "eof" | "done" | "terminal" | "stream_error" | "invalid_event" | "read_error";
};

export class ModelResponseError extends Error {
  readonly streamDiagnostics?: ModelStreamDiagnostics;

  constructor(message: string, streamDiagnostics?: ModelStreamDiagnostics) {
    super(message);
    this.name = "ModelResponseError";
    this.streamDiagnostics = streamDiagnostics;
  }
}
