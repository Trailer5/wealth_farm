import type { Message, ToolCall, Usage } from "../core/types.ts";
import { describeErrorBody, isEventStream, isRecord, ModelHttpError, postWithRetry, readServerSentEvents, type PostOptions } from "./http.ts";
import { type FinishReason, type ModelAdapter, type ModelObserver, type ModelRequest, type ModelResponse, ModelResponseError } from "./model.ts";

export { ModelHttpError };

export type OpenAICompatibleOptions = {
  readonly baseUrl: string;
  readonly model: string;
  // Sent as "Authorization: Bearer"; omit when the gateway authenticates by header only.
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  // Sent as reasoning_effort; accepted values depend on the model.
  readonly reasoningEffort?: string;
  readonly requestTimeoutMs?: number;
  readonly maxRetries?: number;
  // Extra retry rule for provider-specific transient errors; rate limits and 5xx are always retried.
  readonly retryOn?: (status: number, body: string) => boolean;
  // Request server-sent events and report text deltas through ModelRequest.onTextDelta.
  readonly stream?: boolean;
  readonly fetch?: typeof fetch;
};

type WireToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

function toWireMessage(message: Message): Record<string, unknown> {
  switch (message.role) {
    case "system":
    case "user":
      return { role: message.role, content: message.content };
    case "assistant":
      return message.toolCalls.length === 0
        ? { role: "assistant", content: message.content }
        : {
            role: "assistant",
            content: message.content === "" ? null : message.content,
            tool_calls: message.toolCalls.map(
              (call): WireToolCall => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }),
            ),
          };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
}

function parseContent(content: unknown): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  throw new ModelResponseError("message content has an unsupported shape");
}

function parseToolCalls(value: unknown): ToolCall[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new ModelResponseError("tool_calls must be an array");
  return value.map((entry): ToolCall => {
    if (!isRecord(entry) || !isRecord(entry.function)) throw new ModelResponseError("tool call has an unsupported shape");
    const { name } = entry.function;
    const rawArguments = entry.function.arguments;
    if (typeof entry.id !== "string" || typeof name !== "string") throw new ModelResponseError("tool call is missing id or name");
    const args = typeof rawArguments === "string" ? rawArguments : rawArguments === undefined ? "" : JSON.stringify(rawArguments);
    return { id: entry.id, name, arguments: args };
  });
}

function parseFinishReason(value: unknown): FinishReason {
  switch (value) {
    case "stop":
      return "stop";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "other";
  }
}

function parseUsage(value: unknown): Usage | undefined {
  if (!isRecord(value)) return undefined;
  const { prompt_tokens: input, completion_tokens: output, total_cost: cost } = value;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  const inputDetails = isRecord(value.prompt_tokens_details) ? value.prompt_tokens_details : {};
  const outputDetails = isRecord(value.completion_tokens_details) ? value.completion_tokens_details : {};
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

export function parseChatCompletion(body: unknown): ModelResponse {
  if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length === 0) {
    throw new ModelResponseError("response has no choices");
  }
  const choice = body.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) throw new ModelResponseError("response choice has no message");
  const usage = parseUsage(body.usage);
  return {
    content: parseContent(choice.message.content),
    toolCalls: parseToolCalls(choice.message.tool_calls),
    finishReason: parseFinishReason(choice.finish_reason),
    ...(typeof body.model === "string" ? { model: body.model } : {}),
    ...(usage ? { usage } : {}),
  };
}

type PartialToolCall = { id: string; name: string; arguments: string };

// Accumulates chat.completion.chunk events into one response.
export class ChatCompletionStream {
  #content = "";
  #model: string | undefined;
  #finishReason: FinishReason | undefined;
  #usage: Usage | undefined;
  readonly #calls = new Map<number, PartialToolCall>();
  readonly #onTextDelta: ((text: string) => void) | undefined;

  constructor(onTextDelta?: (text: string) => void) {
    this.#onTextDelta = onTextDelta;
  }

  push(chunk: unknown): void {
    if (!isRecord(chunk)) throw new ModelResponseError("stream chunk is not an object");
    if (chunk.error !== undefined) throw new ModelResponseError(`stream error: ${describeErrorBody(JSON.stringify(chunk))}`);
    if (typeof chunk.model === "string") this.#model = chunk.model;
    this.#usage = parseUsage(chunk.usage) ?? this.#usage;
    if (!Array.isArray(chunk.choices)) return;
    for (const choice of chunk.choices) {
      if (!isRecord(choice) || (choice.index !== undefined && choice.index !== 0)) continue;
      if (choice.finish_reason !== null && choice.finish_reason !== undefined) this.#finishReason = parseFinishReason(choice.finish_reason);
      const delta = choice.delta;
      if (!isRecord(delta)) continue;
      const text = delta.content === null || delta.content === undefined ? "" : parseContent(delta.content);
      if (text) {
        this.#content += text;
        this.#onTextDelta?.(text);
      }
      if (delta.tool_calls === undefined || delta.tool_calls === null) continue;
      if (!Array.isArray(delta.tool_calls)) throw new ModelResponseError("tool_calls delta must be an array");
      for (const entry of delta.tool_calls) {
        if (!isRecord(entry) || typeof entry.index !== "number") throw new ModelResponseError("tool call delta has no index");
        const call = this.#calls.get(entry.index) ?? { id: "", name: "", arguments: "" };
        if (typeof entry.id === "string" && entry.id) call.id = entry.id;
        if (isRecord(entry.function)) {
          if (typeof entry.function.name === "string") call.name += entry.function.name;
          if (typeof entry.function.arguments === "string") call.arguments += entry.function.arguments;
        }
        this.#calls.set(entry.index, call);
      }
    }
  }

  result(): ModelResponse {
    const toolCalls = [...this.#calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => ({ ...call }));
    if (this.#finishReason === undefined && toolCalls.length === 0 && this.#content === "") {
      throw new ModelResponseError("stream ended without any choice data");
    }
    return {
      content: this.#content,
      toolCalls,
      finishReason: this.#finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "other"),
      ...(this.#model ? { model: this.#model } : {}),
      ...(this.#usage ? { usage: this.#usage } : {}),
    };
  }
}

async function readEventStream(response: Response, onTextDelta: ((text: string) => void) | undefined): Promise<ModelResponse> {
  if (!isEventStream(response)) {
    // Some gateways ignore the stream flag and answer with a regular completion.
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new ModelResponseError("response body is not valid JSON");
    }
    const result = parseChatCompletion(parsed);
    if (result.content) onTextDelta?.(result.content);
    return result;
  }
  const stream = new ChatCompletionStream(onTextDelta);
  await readServerSentEvents(response, (_event, payload) => {
    if (payload === "[DONE]") return true;
    let chunk: unknown;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw new ModelResponseError("stream event is not valid JSON");
    }
    stream.push(chunk);
  });
  return stream.result();
}

export class OpenAICompatibleModel implements ModelAdapter {
  readonly model: string;
  readonly #endpoint: string;
  readonly #headers: Readonly<Record<string, string>>;
  readonly #temperature: number | undefined;
  readonly #maxOutputTokens: number | undefined;
  readonly #reasoningEffort: string | undefined;
  readonly #requestTimeoutMs: number;
  readonly #maxRetries: number;
  readonly #retryOn: ((status: number, body: string) => boolean) | undefined;
  readonly #stream: boolean;
  readonly #fetch: typeof fetch;

  constructor(options: OpenAICompatibleOptions) {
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
    this.#endpoint = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.#headers = Object.freeze({
      "Content-Type": "application/json",
      Accept: options.stream === true ? "text/event-stream" : "application/json",
      ...options.headers,
      ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
    });
    this.#temperature = options.temperature;
    this.#maxOutputTokens = options.maxOutputTokens;
    this.#reasoningEffort = options.reasoningEffort;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#maxRetries = maxRetries;
    this.#retryOn = options.retryOn;
    this.#stream = options.stream === true;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async generate(request: ModelRequest, signal: AbortSignal, observer?: ModelObserver): Promise<ModelResponse> {
    const body = JSON.stringify({
      model: this.model,
      messages: request.messages.map(toWireMessage),
      ...(request.tools.length > 0
        ? {
            tools: request.tools.map((tool) => ({
              type: "function",
              function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
            })),
            tool_choice: "auto",
          }
        : {}),
      ...(this.#temperature === undefined ? {} : { temperature: this.#temperature }),
      ...(this.#maxOutputTokens === undefined ? {} : { max_tokens: this.#maxOutputTokens }),
      ...(this.#reasoningEffort === undefined ? {} : { reasoning_effort: this.#reasoningEffort }),
      ...(this.#stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    });

    const post: PostOptions = {
      endpoint: this.#endpoint,
      headers: this.#headers,
      requestTimeoutMs: this.#requestTimeoutMs,
      maxRetries: this.#maxRetries,
      retryOn: this.#retryOn,
      fetch: this.#fetch,
    };
    const response = await postWithRetry(post, body, signal);
    if (this.#stream) return readEventStream(response, observer?.onTextDelta);
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new ModelResponseError("response body is not valid JSON");
    }
    return parseChatCompletion(parsed);
  }
}
