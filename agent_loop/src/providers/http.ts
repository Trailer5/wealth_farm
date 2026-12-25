import { abortableDelay } from "../core/abort.ts";
import { errorMessage } from "../core/util.ts";

export class ModelHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ModelHttpError";
    this.status = status;
  }
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 30_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function describeErrorBody(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const nested = isRecord(parsed.error) ? parsed.error.message : parsed.error;
      const message = typeof nested === "string" ? nested : parsed.message;
      if (isRecord(parsed.error) && parsed.error.code === "context_length_exceeded") {
        return `context_length_exceeded: ${typeof message === "string" ? errorMessage(message, 260) : "input too long"}`;
      }
      if (typeof message === "string") return errorMessage(message, 300);
    }
  } catch {
    // Not JSON; fall back to the raw text below.
  }
  return errorMessage(text.trim() || "no response body", 300);
}

function retryDelayMs(response: Response | undefined, attempt: number): number {
  const header = response?.headers.get("retry-after");
  const seconds = header === null || header === undefined ? Number.NaN : Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
  return Math.min(500 * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

export type PostOptions = {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly requestTimeoutMs: number;
  readonly maxRetries: number;
  readonly retryOn?: ((status: number, body: string) => boolean) | undefined;
  readonly fetch: typeof fetch;
};

// POSTs with retries for network errors, rate limits, 5xx and provider-specific transient errors; returns only a successful response.
// The timeout covers each attempt until headers arrive and while the caller reads the body.
export async function postWithRetry(options: PostOptions, body: string, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(options.requestTimeoutMs)]);
    let response: Response;
    try {
      response = await options.fetch(options.endpoint, { method: "POST", headers: options.headers, body, signal: attemptSignal });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (attempt < options.maxRetries) {
        await abortableDelay(retryDelayMs(undefined, attempt), signal);
        continue;
      }
      throw new ModelHttpError(0, `model request failed: ${errorMessage(error, 200)}`);
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => "");
    const retryable = RETRYABLE_STATUSES.has(response.status) || options.retryOn?.(response.status, text) === true;
    if (retryable && attempt < options.maxRetries) {
      await abortableDelay(retryDelayMs(response, attempt), signal);
      continue;
    }
    throw new ModelHttpError(response.status, `model request failed with HTTP ${response.status}: ${describeErrorBody(text)}`);
  }
}

export function isEventStream(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").includes("text/event-stream") && response.body !== null;
}

// Calls onEvent for each server-sent event; returning true stops reading.
export async function readServerSentEvents(response: Response, onEvent: (event: string | undefined, data: string) => boolean | void): Promise<void> {
  const decoder = new TextDecoder();
  const reader = response.body!.getReader();
  let buffer = "";
  let event: string | undefined;
  let data: string[] = [];
  let done = false;
  const dispatch = () => {
    const payload = data.join("\n");
    const name = event;
    data = [];
    event = undefined;
    if (payload !== "" && onEvent(name, payload) === true) done = true;
  };
  try {
    while (!done) {
      const { value, done: ended } = await reader.read();
      buffer += decoder.decode(value, { stream: !ended });
      let newline = buffer.search(/\r?\n/);
      while (newline !== -1 && !done) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(buffer[newline] === "\r" ? newline + 2 : newline + 1);
        if (line === "") dispatch();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        newline = buffer.search(/\r?\n/);
      }
      if (ended) {
        if (buffer.startsWith("data:")) data.push(buffer.slice(5).trimStart());
        if (!done) dispatch();
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
