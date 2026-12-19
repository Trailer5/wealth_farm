export function createAgentClient(baseUrl = new URL("api/", import.meta.url)) {
  const root = new URL(baseUrl, globalThis.document?.baseURI ?? import.meta.url);
  if (!root.pathname.endsWith("/")) root.pathname += "/";

  function api(path, { method = "GET", body, signal } = {}) {
    return fetch(new URL(path, root), {
      method,
      signal,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
  }

  async function json(path, options) {
    const response = await api(path, options);
    await assertOk(response);
    return response.json();
  }

  return { api, json, runLines };
}

async function assertOk(response) {
  if (response.ok) return;
  const message = (await response.json().catch(() => null))?.error;
  const error = new Error(typeof message === "string" ? message : `Request failed (${response.status})`);
  error.status = response.status;
  throw error;
}

export const { api, json } = createAgentClient(globalThis.document?.querySelector('meta[name="agent-api-base"]')?.content || undefined);

export async function* runLines(response) {
  await assertOk(response);
  if (!response.body) throw new Error("The run did not return a stream.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (pending + value).split("\n");
      pending = lines.pop();
      for (const line of lines) if (line.trim()) yield JSON.parse(line);
    }
    if (pending.trim()) yield JSON.parse(pending);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}