import { createHash } from "node:crypto";
import type { JsonObject, Message, ToolCall, Usage } from "../core/types.ts";
import { errorMessage } from "../core/util.ts";
import { describeErrorBody, isEventStream, isRecord, postWithRetry, readServerSentEvents, type PostOptions } from "./http.ts";
import { type FinishReason, type ModelAdapter, type ModelObserver, type ModelRequest, type ModelResponse, type ModelStreamDiagnostics, ModelResponseError } from "./model.ts";

export type OpenAIResponsesOptions = {
  readonly baseUrl: string;
  readonly model: string;
  // Sent as "Authorization: Bearer"; omit when the gateway authenticates by header only.
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  // Sent as reasoning.effort; accepted values depend on the model.
  readonly reasoningEffort?: string;
  readonly instructionsInInput?: boolean;
  readonly maxOutputTokens?: number;
  readonly requestTimeoutMs?: number;
  readonly maxRetries?: number;
  // Extra retry rule for provider-specific transient errors; rate limits and 5xx are always retried.
  readonly retryOn?: (status: number, body: string) => boolean;
  // Request server-sent events and report text deltas through the observer.
  readonly stream?: boolean;
  readonly fetch?: typeof fetch;
};

// Nothing is stored at the provider: each request carries the whole conversation, with reasoning items passed back encrypted.
function toInput(messages: readonly Message[]): { instructions: string; input: JsonObject[] } {
  const instructions: string[] = [];
  const input: JsonObject[] = [];
  for (const message of messages) {
    switch (message.role) {
      case "system":
        instructions.push(message.content);
        break;
      case "user":
        input.push({ role: "user", content: message.content });
        break;
      case "assistant":
        input.push(...(message.providerItems ?? []));
        if (message.content !== "") input.push({ role: "assistant", content: message.content });
        for (const call of message.toolCalls) input.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.arguments });
        break;
      case "tool":
        input.push({ type: "function_call_output", call_id: message.toolCallId, output: message.content });
        break;
    }
  }
  return { instructions: instructions.join("\n\n"), input };
}

function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function parseUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const { input_tokens: input, output_tokens: output, total_cost: cost } = value;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  const inputDetails = isRecord(value.input_tokens_details) ? value.input_tokens_details : {};
  const outputDetails = isRecord(value.output_tokens_details) ? value.output_tokens_details : {};
  const cached = inputDetails.cached_tokens;
  const written = inputDetails.cache_write_tokens;
  const reasoning = outputDetails.reasoning_tokens;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(typeof cost === "number" ? { cost } : {}),
    ...(typeof cached === "number" && Number.isInteger(cached) && cached >= 0 && cached <= input ? { cachedInputTokens: cached, cacheReportedInputTokens: input } : {}),
    ...(typeof written === "number" && Number.isInteger(written) && written >= 0 && written <= input ? { cacheWriteInputTokens: written } : {}),
    ...(typeof reasoning === "number" && Number.isInteger(reasoning) && reasoning >= 0 && reasoning <= output ? { reasoningTokens: reasoning } : {}),
  };
}

function finishReason(response: Record<string, unknown>, hasCalls: boolean): FinishReason {
  if (response.status === "completed") return hasCalls ? "tool_calls" : "stop";
  const reason = isRecord(response.incomplete_details) ? response.incomplete_details.reason : undefined;
  if (reason === "max_output_tokens") return "length";
  if (reason === "content_filter") return "content_filter";
  return "other";
}

export function parseResponse(body: unknown): ModelResponse {
  if (!isRecord(body) || !Array.isArray(body.output)) throw new ModelResponseError("response has no output");
  if (body.status === "failed") throw new ModelResponseError(`response failed: ${describeErrorBody(JSON.stringify(body))}`);
  let content = "";
  const toolCalls: ToolCall[] = [];
  const providerItems: JsonObject[] = [];
  for (const item of body.output) {
    if (!isRecord(item)) continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (isRecord(part) && (part.type === "output_text" || part.type === "refusal")) content += String(part.type === "refusal" ? part.refusal : part.text);
      }
    } else if (item.type === "function_call") {
      if (typeof item.call_id !== "string" || typeof item.name !== "string") throw new ModelResponseError("function call is missing call_id or name");
      toolCalls.push({ id: item.call_id, name: item.name, arguments: typeof item.arguments === "string" ? item.arguments : "" });
    } else if (item.type === "reasoning") {
      providerItems.push(item as JsonObject);
    }
  }
  const usage = parseUsage(body.usage);
  return {
    content,
    toolCalls,
    finishReason: finishReason(body, toolCalls.length > 0),
    ...(typeof body.model === "string" ? { model: body.model } : {}),
    ...(usage ? { usage } : {}),
    ...(providerItems.length ? { providerItems } : {}),
  };
}

const FINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);
const REQUEST_ID_HEADERS = ["x-request-id", "apim-request-id", "x-ms-request-id", "x-ms-client-request-id", "x-ms-correlation-request-id", "request-id"];

function traceId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) ? value : undefined;
}

async function readResponseStream(response: Response, onTextDelta: ((text: string) => void) | undefined): Promise<ModelResponse> {
  if (!isEventStream(response)) {
    // Some gateways ignore the stream flag and answer with a regular response.
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new ModelResponseError("response body is not valid JSON");
    }
    const result = parseResponse(parsed);
    if (result.content) onTextDelta?.(result.content);
    return result;
  }
  let final: unknown;
  let end: ModelStreamDiagnostics["end"] = "read_error";
  let lastEvent: string | undefined;
  let responseId: string | undefined;
  let events = 0;
  try {
    await readServerSentEvents(response, (event, payload) => {
      if (payload === "[DONE]") {
        end = "done";
        return true;
      }
      events++;
      let data: unknown;
      try {
        data = JSON.parse(payload);
      } catch {
        end = "invalid_event";
        throw new ModelResponseError("stream event is not valid JSON");
      }
      const type = isRecord(data) && typeof data.type === "string" ? data.type : undefined;
      const eventType = type ?? event;
      lastEvent = eventType && eventType.length <= 80 && /^(?:response(?:\.[a-z_]+)+|error|ping)$/.test(eventType) ? eventType : "unknown";
      if (!isRecord(data)) return;
      responseId = traceId(isRecord(data.response) ? data.response.id : data.response_id) ?? responseId;
      if (type === "response.output_text.delta" && typeof data.delta === "string" && data.delta) onTextDelta?.(data.delta);
      else if (type === "error") {
        end = "stream_error";
        throw new ModelResponseError(`stream error: ${describeErrorBody(JSON.stringify(data))}`);
      } else if (type && FINAL_EVENTS.has(type)) {
        end = "terminal";
        final = data.response;
        return true;
      }
    });
    if (end === "read_error") end = "eof";
    if (final === undefined) throw new ModelResponseError("stream ended without a final response");
    return parseResponse(final);
  } catch (error) {
    const requestIds: Record<string, string> = {};
    for (const name of REQUEST_ID_HEADERS) {
      const id = traceId(response.headers.get(name));
      if (id) requestIds[name] = id;
    }
    throw new ModelResponseError(errorMessage(error), {
      httpStatus: response.status, end, events,
      ...(Object.keys(requestIds).length ? { requestIds } : {}),
      ...(responseId ? { responseId } : {}),
      ...(lastEvent ? { lastEvent } : {}),
    });
  }
}

// OpenAI Responses API adapter. Needed for models that accept function tools together with a reasoning effort only here.
export class OpenAIResponsesModel implements ModelAdapter {
  readonly model: string;
  readonly #post: PostOptions;
  readonly #reasoningEffort: string | undefined;
  readonly #instructionsInInput: boolean;
  readonly #maxOutputTokens: number | undefined;
  readonly #stream: boolean;

  constructor(options: OpenAIResponsesOptions) {
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new TypeError("baseUrl must be an absolute URL");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("baseUrl must use http or https");
    if (typeof options.model !== "string" || options.model.trim() === "") throw new TypeError("model is required");
    const maxRetries = options.maxRetries ?? 2;
    const requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    if (!(Number.isInteger(maxRetries) && maxRetries >= 0)) throw new TypeError("maxRetries must be a non-negative integer");
    if (!(Number.isInteger(requestTimeoutMs) && requestTimeoutMs > 0)) throw new TypeError("requestTimeoutMs must be a positive integer");
    this.model = options.model;
    this.#reasoningEffort = options.reasoningEffort;
    this.#instructionsInInput = options.instructionsInInput === true;
    this.#maxOutputTokens = options.maxOutputTokens;
    this.#stream = options.stream === true;
    this.#post = {
      endpoint: `${options.baseUrl.replace(/\/+$/, "")}/responses`,
      headers: Object.freeze({
        "Content-Type": "application/json",
        Accept: this.#stream ? "text/event-stream" : "application/json",
        ...options.headers,
        ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
      }),
      requestTimeoutMs,
      maxRetries,
      retryOn: options.retryOn,
      fetch: options.fetch ?? globalThis.fetch,
    };
  }

  async generate(request: ModelRequest, signal: AbortSignal, observer?: ModelObserver): Promise<ModelResponse> {
    const { instructions, input } = toInput(request.messages);
    const instructionsInInput = this.#instructionsInInput && instructions !== "";
    const tools = request.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false }));
    if (observer?.onRequestDiagnostics) {
      observer.onRequestDiagnostics({
        instructionsPlacement: instructionsInInput ? "input" : instructions ? "top_level" : "none",
        instructionsHash: fingerprint(instructions),
        toolsHash: fingerprint(JSON.stringify(tools)),
        toolCount: tools.length,
        ...(this.#reasoningEffort === undefined ? {} : { reasoningEffort: this.#reasoningEffort }),
      });
    }
    const body = JSON.stringify({
      model: this.model,
      ...(instructions && !instructionsInInput ? { instructions } : {}),
      input: instructionsInInput ? [{ role: "system", content: instructions }, ...input] : input,
      ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
      ...(this.#reasoningEffort === undefined ? {} : { reasoning: { effort: this.#reasoningEffort }, include: ["reasoning.encrypted_content"] }),
      ...(this.#maxOutputTokens === undefined ? {} : { max_output_tokens: this.#maxOutputTokens }),
      store: false,
      ...(this.#stream ? { stream: true } : {}),
    });
    const response = await postWithRetry(this.#post, body, signal);
    if (this.#stream) return readResponseStream(response, observer?.onTextDelta);
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new ModelResponseError("response body is not valid JSON");
    }
    return parseResponse(parsed);
  }
}
