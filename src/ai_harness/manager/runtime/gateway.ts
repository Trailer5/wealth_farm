import { OpenAICompatibleModel, OpenAIResponsesModel, type ModelAdapter } from "../../../../agent_loop/src/index.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import type { HostConfig } from "./config.ts";

type Env = Readonly<Record<string, string | undefined>>;

export async function projectGatewayEnv(root: string) {
  const settings: Record<string, string> = { WEALTH_FARM_MODEL_SOURCE: "gateway" };
  for (const file of [".env", ".env.local"]) {
    const values = parseEnv(await readFile(join(root, file), "utf8"));
    for (const key of ["llm_gateway_api_key", "llm_gateway_base_url", "LLM_API_KEY", "LLM_SUBSCRIPTION_KEY", "LLM_BASE_URL", "LLM_API",
      "LLM_MODEL", "LLM_LIGHT_MODEL", "LLM_REPORTER_MODEL", "LLM_REASONING_EFFORT", "LLM_LIGHT_REASONING_EFFORT", "LLM_REPORTER_REASONING_EFFORT"]) {
      if (values[key] !== undefined) settings[key] = values[key];
    }
  }
  return settings;
}

export function usesGateway(env: Env): boolean {
  return env.WEALTH_FARM_MODEL_SOURCE === "gateway" || env.WEALTH_FARM_MODEL_SOURCE === "one-stop";
}

function value(env: Env, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

export function createGatewayModel(config: HostConfig, env: Env, role: "main" | "light" | "reporter"): ModelAdapter {
  const baseUrl = value(env, "llm_gateway_base_url") ?? value(env, "LLM_BASE_URL");
  if (!baseUrl) throw new TypeError("Wealth Farm gateway requires llm_gateway_base_url or LLM_BASE_URL");
  const url = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError("Wealth Farm gateway base URL must be an HTTP(S) URL without credentials, query or fragment");
  }
  const apiKey = value(env, "llm_gateway_api_key") ?? value(env, "LLM_API_KEY");
  if (!apiKey) throw new TypeError("Wealth Farm gateway key is not configured; set llm_gateway_api_key or LLM_API_KEY");
  const api = value(env, "LLM_API") ?? "responses";
  if (api !== "responses" && api !== "chat") throw new TypeError("LLM_API must be responses or chat");
  const light = role === "light";
  const reporter = role === "reporter";
  const selected = (reporter ? config.reporterModel : light ? config.lightModel : undefined) ?? config.model;
  const model = (reporter ? value(env, "LLM_REPORTER_MODEL") ?? config.reporterModel?.model :
    light ? value(env, "LLM_LIGHT_MODEL") ?? config.lightModel?.model : undefined)
    ?? value(env, "LLM_MODEL") ?? config.model.model;
  if (!model || model === "REPLACE_WITH_YOUR_MODEL") throw new TypeError("Wealth Farm gateway requires LLM_MODEL or an explicit model in the host config");
  const effort = reporter ? value(env, "LLM_REPORTER_REASONING_EFFORT") ?? config.reporterModel?.reasoningEffort :
    value(env, light ? "LLM_LIGHT_REASONING_EFFORT" : "LLM_REASONING_EFFORT")
      ?? (light ? config.lightModel?.reasoningEffort ?? "low" : config.model.reasoningEffort ?? "xhigh");
  const options = {
    baseUrl, apiKey, model,
    headers: { "Ocp-Apim-Subscription-Key": value(env, "LLM_SUBSCRIPTION_KEY") ?? apiKey },
    ...(effort && effort !== "off" ? { reasoningEffort: effort } : {}),
    requestTimeoutMs: selected.requestTimeoutMs ?? 600_000,
    maxRetries: selected.maxRetries,
    maxOutputTokens: selected.maxOutputTokens,
    retryOn: (status: number, body: string) => status === 400 && body.includes("Missing required header"),
  };
  return api === "responses" ? new OpenAIResponsesModel(options) : new OpenAICompatibleModel(options);
}