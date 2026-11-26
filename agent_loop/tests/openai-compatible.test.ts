import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChatCompletionStream, ModelHttpError, OpenAICompatibleModel, parseChatCompletion } from "../src/providers/openai-compatible.ts";
import type { ModelRequest } from "../src/providers/model.ts";

const SECRET = "sk-test-secret-value";

type Captured = { url: string; init: RequestInit };

function fakeFetch(responses: Array<Response | Error>, captured: Captured[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (next === undefined) throw new Error("no fake response left");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const request: ModelRequest = {
  messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "echo", arguments: '{"text":"a"}' }] },
    { role: "tool", toolCallId: "c1", content: "echo:a" },
  ],
  tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", additionalProperties: false, properties: {} } }],
};

const completion = {
  choices: [
    {
      finish_reason: "tool_calls",
      message: { content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "echo", arguments: '{"text":"b"}' } }] },
    },
  ],
  usage: { prompt_tokens: 12, completion_tokens: 4 },
};

describe("OpenAICompatibleModel", () => {
  it("keeps streamed cache usage and the resolved model", () => {
    const stream = new ChatCompletionStream();
    stream.push({ model: "resolved-model", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] });
    stream.push({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 90 }, completion_tokens_details: { reasoning_tokens: 5 } } });
    assert.deepEqual(stream.result(), { content: "ok", toolCalls: [], finishReason: "stop", model: "resolved-model", usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 90, cacheReportedInputTokens: 100, reasoningTokens: 5 } });
  });

  it("preserves cache details, reasoning and gateway cost while distinguishing missing from zero", () => {
    const usage = (details: object) => parseChatCompletion({ choices: [{ finish_reason: "stop", message: { content: "ok" } }], usage: { prompt_tokens: 100, completion_tokens: 20, ...details } }).usage;
    assert.deepEqual(usage({ prompt_tokens_details: { cached_tokens: 90, cache_write_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 12 }, total_cost: 0.01 }), {
      inputTokens: 100, outputTokens: 20, cost: 0.01, cachedInputTokens: 90, cacheReportedInputTokens: 100, cacheWriteInputTokens: 5, reasoningTokens: 12,
    });
    assert.deepEqual(usage({ prompt_tokens_details: { cached_tokens: 0 } }), { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, cacheReportedInputTokens: 100 });
    for (const cached_tokens of [undefined, null, "90", -1, 101, 1.5]) {
      assert.deepEqual(usage({ prompt_tokens_details: { cached_tokens } }), { inputTokens: 100, outputTokens: 20 });
    }
    assert.deepEqual(usage({}), { inputTokens: 100, outputTokens: 20 });
  });

  it("maps requests and responses for an OpenAI-compatible gateway", async () => {
    const captured: Captured[] = [];
    const model = new OpenAICompatibleModel({
      baseUrl: "https://gateway.example/v1/",
      model: "test-model",
      apiKey: SECRET,
      headers: { "Ocp-Apim-Subscription-Key": SECRET },
      temperature: 0,
      fetch: fakeFetch([json(completion)], captured),
    });
    const response = await model.generate(request, new AbortController().signal);

    assert.equal(captured[0]?.url, "https://gateway.example/v1/chat/completions");
    const headers = captured[0]?.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${SECRET}`);
    assert.equal(headers["Ocp-Apim-Subscription-Key"], SECRET);
    const body = JSON.parse(String(captured[0]?.init.body));
    assert.equal(body.model, "test-model");
    assert.equal(body.temperature, 0);
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.tool_choice, "auto");
    assert.deepEqual(body.tools[0].function.name, "echo");
    assert.deepEqual(body.messages[2], {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"a"}' } }],
    });
    assert.deepEqual(body.messages[3], { role: "tool", tool_call_id: "c1", content: "echo:a" });

    assert.deepEqual(response, {
      content: "",
      toolCalls: [{ id: "c2", name: "echo", arguments: '{"text":"b"}' }],
      finishReason: "tool_calls",
      usage: { inputTokens: 12, outputTokens: 4 },
    });
  });

  it("sends the configured reasoning effort", async () => {
    const captured: Captured[] = [];
    const model = new OpenAICompatibleModel({ baseUrl: "https://gateway.example/v1", model: "m", reasoningEffort: "xhigh", fetch: fakeFetch([json(completion)], captured) });
    await model.generate(request, new AbortController().signal);
    assert.equal(JSON.parse(String(captured[0]?.init.body)).reasoning_effort, "xhigh");
  });

  it("omits tools when none are exposed and parses text parts", async () => {
    const captured: Captured[] = [];
    const model = new OpenAICompatibleModel({
      baseUrl: "https://gateway.example/v1",
      model: "m",
      fetch: fakeFetch([json({ choices: [{ finish_reason: "stop", message: { content: [{ type: "text", text: "hello" }] } }] })], captured),
    });
    const response = await model.generate({ messages: [{ role: "user", content: "hi" }], tools: [] }, new AbortController().signal);

    const body = JSON.parse(String(captured[0]?.init.body));
    assert.equal("tools" in body, false);
    assert.equal(response.content, "hello");
    assert.equal(response.finishReason, "stop");
  });

  it("retries rate limits and transient failures, but not client errors", async () => {
    const captured: Captured[] = [];
    const model = new OpenAICompatibleModel({
      baseUrl: "https://gateway.example/v1",
      model: "m",
      fetch: fakeFetch([new TypeError("socket reset"), json({ error: { message: "slow down" } }, 429, { "Retry-After": "0" }), json(completion)], captured),
    });
    await model.generate(request, new AbortController().signal);
    assert.equal(captured.length, 3);

    const rejecting = new OpenAICompatibleModel({
      baseUrl: "https://gateway.example/v1",
      model: "m",
      apiKey: SECRET,
      fetch: fakeFetch([json({ error: { message: "bad request" } }, 400)]),
    });
    await assert.rejects(rejecting.generate(request, new AbortController().signal), (error: unknown) => {
      assert.ok(error instanceof ModelHttpError);
      assert.equal(error.status, 400);
      assert.match(error.message, /HTTP 400: bad request/);
      assert.ok(!error.message.includes(SECRET));
      return true;
    });
  });

  it("retries provider-specific errors only when the host opts in", async () => {
    const transient = () => json({ message: "Missing required header" }, 400, { "Retry-After": "0" });
    const captured: Captured[] = [];
    const model = new OpenAICompatibleModel({
      baseUrl: "https://gateway.example/v1",
      model: "m",
      retryOn: (status, body) => status === 400 && body.includes("Missing required header"),
      fetch: fakeFetch([transient(), json(completion)], captured),
    });
    await model.generate(request, new AbortController().signal);
    assert.equal(captured.length, 2);

    const strict = new OpenAICompatibleModel({ baseUrl: "https://gateway.example/v1", model: "m", fetch: fakeFetch([transient()]) });
    await assert.rejects(strict.generate(request, new AbortController().signal), /HTTP 400: Missing required header/);
  });

  it("does not retry after cancellation and keeps credentials out of inspection", async () => {
    const controller = new AbortController();
    const model = new OpenAICompatibleModel({
      baseUrl: "https://gateway.example/v1",
      model: "m",
      apiKey: SECRET,
      fetch: (async () => {
        controller.abort(new Error("user cancelled"));
        throw new Error("aborted");
      }) as typeof fetch,
    });

    await assert.rejects(model.generate(request, controller.signal), /user cancelled/);
    assert.ok(!JSON.stringify(model).includes(SECRET));
  });

  it("validates configuration and malformed responses", () => {
    assert.throws(() => new OpenAICompatibleModel({ baseUrl: "not a url", model: "m" }), /absolute URL/);
    assert.throws(() => new OpenAICompatibleModel({ baseUrl: "file:///tmp", model: "m" }), /http or https/);
    assert.throws(() => new OpenAICompatibleModel({ baseUrl: "https://x", model: " " }), /model is required/);
    assert.throws(() => parseChatCompletion({ choices: [] }), /no choices/);
    assert.throws(() => parseChatCompletion({ choices: [{ message: { content: null, tool_calls: [{}] } }] }), /unsupported shape/);
  });
});
