import path from "node:path";
import {
  BubblewrapExecutor,
  DockerExecutor,
  OpenAICompatibleModel,
  OpenAIResponsesModel,
  WorkspaceManager,
  type BaseAgent,
  type CommandExecutor,
  type ContextBudget,
  type FileOwner,
  type OpenAICompatibleOptions,
  type SandboxEgress,
} from "./agentLoop.ts";

export { createWorkspaceTools, type WorkspaceContext } from "./agentLoop.ts";

// Server-side only: reads gateway credentials and sandbox settings from the process environment.

export const DEFAULT_GATEWAY_BASE_URL = "https://llm-api.amd.com/Unified/v1";
// Main model for agents and the manager; the light model writes context summaries and runs delegated sub-agents.
export const DEFAULT_GATEWAY_MODEL = "gpt-6.2-sol";
export const DEFAULT_REASONING_EFFORT = "xhigh";
export const DEFAULT_LIGHT_GATEWAY_MODEL = "gpt-6.2-sol";
export const DEFAULT_LIGHT_REASONING_EFFORT = "low";
// High reasoning effort on a large context can take several minutes per request.
export const GATEWAY_REQUEST_TIMEOUT_MS = 600_000;
// The gateway's gpt-6 models accept function tools with a reasoning effort only on /responses; LLM_API=chat uses /chat/completions.
export const GATEWAY_APIS = ["responses", "chat"] as const;
export type GatewayApi = (typeof GATEWAY_APIS)[number];
export const GATEWAY_SUBSCRIPTION_HEADER = "Ocp-Apim-Subscription-Key";
// Older steps are summarized at 200k characters (about 50k tokens), keeping the latest 60k verbatim; 400k is the hard cap.
export const DEFAULT_CONTEXT_BUDGET: ContextBudget = Object.freeze({
  maxChars: 400_000,
  keepRecentToolResults: 6,
  summarizeAtChars: 200_000,
  keepRecentChars: 60_000,
  maxSummaryChars: 12_000,
});

// Outside the repository; /var/tmp is not cleared at boot, so stale workspaces need explicit cleanup.
export const DEFAULT_WORKSPACE_ROOT = "/var/tmp/one-stop-agent/workspaces";
export const DEFAULT_SANDBOX_IMAGE = "python:3.12-slim";
export const SANDBOX_USER: FileOwner = Object.freeze({ uid: 65534, gid: 65534 });
// Conversation workspaces: removed after 7 idle days; one may hold 2 GB, all together 50 GB (least recently used go first).
export const WORKSPACE_RETENTION = Object.freeze({ maxIdleMs: 7 * 24 * 3600 * 1000, maxBytes: 2 * 1024 ** 3, maxTotalBytes: 50 * 1024 ** 3 });

// Generic skills ship with the runtime; One-stop skills only go to One-stop agents. Which agent gets which is in skillAssignments.ts.
export function skillDirectories(projectRoot: string): string[] {
  return [path.join(projectRoot, "agent_loop", "skills"), path.join(projectRoot, "src", "oneStopAgent", "skills")];
}

const API_KEY_VARIABLES = ["llm_gateway_api_key", "LLM_API_KEY"] as const;
const SUBSCRIPTION_KEY_VARIABLES = ["LLM_SUBSCRIPTION_KEY"] as const;

type Environment = Readonly<Record<string, string | undefined>>;

export type GatewayOverrides = Pick<OpenAICompatibleOptions, "temperature" | "maxOutputTokens" | "requestTimeoutMs" | "maxRetries" | "stream" | "fetch"> & {
  readonly model?: string;
  // Use the light model and its reasoning effort.
  readonly light?: boolean;
};

// Observed twice on the first request after a long idle period; identical requests then succeed.
export function isTransientGatewayError(status: number, body: string): boolean {
  return status === 400 && body.includes("Missing required header");
}

export type GatewaySummary = {
  readonly baseUrl: string;
  readonly api: GatewayApi;
  readonly model: string;
  // undefined: the request carries no reasoning_effort.
  readonly reasoningEffort: string | undefined;
  readonly lightModel: string;
  readonly lightReasoningEffort: string | undefined;
  readonly apiKeyVariable: string | undefined;
  readonly subscriptionKeyVariable: string | undefined;
};

function firstSet(env: Environment, names: readonly string[]): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return { name, value };
  }
  return undefined;
}

// "off" sends no reasoning_effort, for models that do not accept it.
function effort(env: Environment, name: string, fallback: string): string | undefined {
  const value = firstSet(env, [name])?.value ?? fallback;
  return value === "off" ? undefined : value;
}

export function describeGatewayConfig(env: Environment = process.env): GatewaySummary {
  const api = firstSet(env, ["LLM_API"])?.value ?? "responses";
  if (!(GATEWAY_APIS as readonly string[]).includes(api)) throw new Error(`LLM_API must be one of ${GATEWAY_APIS.join(", ")}`);
  return {
    baseUrl: firstSet(env, ["LLM_BASE_URL"])?.value ?? DEFAULT_GATEWAY_BASE_URL,
    api: api as GatewayApi,
    model: firstSet(env, ["LLM_MODEL"])?.value ?? DEFAULT_GATEWAY_MODEL,
    reasoningEffort: effort(env, "LLM_REASONING_EFFORT", DEFAULT_REASONING_EFFORT),
    lightModel: firstSet(env, ["LLM_LIGHT_MODEL"])?.value ?? DEFAULT_LIGHT_GATEWAY_MODEL,
    lightReasoningEffort: effort(env, "LLM_LIGHT_REASONING_EFFORT", DEFAULT_LIGHT_REASONING_EFFORT),
    apiKeyVariable: firstSet(env, API_KEY_VARIABLES)?.name,
    subscriptionKeyVariable: firstSet(env, SUBSCRIPTION_KEY_VARIABLES)?.name ?? firstSet(env, API_KEY_VARIABLES)?.name,
  };
}

export function createGatewayModel(env: Environment = process.env, overrides: GatewayOverrides = {}): OpenAIResponsesModel | OpenAICompatibleModel {
  const apiKey = firstSet(env, API_KEY_VARIABLES)?.value;
  if (!apiKey) throw new Error(`LLM gateway key is not configured; set one of: ${API_KEY_VARIABLES.join(", ")}`);
  const subscriptionKey = firstSet(env, SUBSCRIPTION_KEY_VARIABLES)?.value ?? apiKey;
  const summary = describeGatewayConfig(env);
  const { model, light, temperature, ...modelOptions } = overrides;
  const reasoningEffort = light ? summary.lightReasoningEffort : summary.reasoningEffort;
  const common = {
    requestTimeoutMs: GATEWAY_REQUEST_TIMEOUT_MS,
    ...modelOptions,
    baseUrl: summary.baseUrl,
    model: model ?? (light ? summary.lightModel : summary.model),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    apiKey,
    headers: { [GATEWAY_SUBSCRIPTION_HEADER]: subscriptionKey },
    retryOn: isTransientGatewayError,
  };
  // Reasoning models on /responses take no temperature.
  if (summary.api === "responses") return new OpenAIResponsesModel(common);
  return new OpenAICompatibleModel({ ...common, ...(temperature !== undefined ? { temperature } : {}) });
}

export type SandboxConfig = {
  readonly workspaceRoot: string;
  readonly image: string;
};

export function readSandboxConfig(env: Environment = process.env, projectRoot: string = process.cwd()): SandboxConfig {
  const configuredRoot = firstSet(env, ["AGENT_WORKSPACE_ROOT"])?.value ?? DEFAULT_WORKSPACE_ROOT;
  if (!path.isAbsolute(configuredRoot)) throw new Error("AGENT_WORKSPACE_ROOT must be an absolute path");
  const workspaceRoot = path.resolve(configuredRoot);
  const relativeToProject = path.relative(path.resolve(projectRoot), workspaceRoot);
  if (relativeToProject === "" || !(relativeToProject.startsWith("..") || path.isAbsolute(relativeToProject))) {
    throw new Error("AGENT_WORKSPACE_ROOT must be outside the project directory");
  }
  return {
    workspaceRoot,
    image: firstSet(env, ["AGENT_SANDBOX_IMAGE"])?.value ?? DEFAULT_SANDBOX_IMAGE,
  };
}

export function createWorkspaceManager(config: SandboxConfig): WorkspaceManager {
  return new WorkspaceManager({ root: config.workspaceRoot, owner: SANDBOX_USER, maxPersistentBytes: WORKSPACE_RETENTION.maxBytes });
}

// "host-tools": bubblewrap over host binaries for controlled toolsets; "container": docker-ce for dedicated tasks.
export const EXECUTION_PROFILES = ["host-tools", "container"] as const;
export type ExecutionProfile = (typeof EXECUTION_PROFILES)[number];
export const DEFAULT_EXECUTION_PROFILE: ExecutionProfile = "host-tools";

// HOME and user-level installs live in the workspace; with egress, commands reach the network through the proxy.
export function createSandboxExecutor(config: SandboxConfig, profile: string = DEFAULT_EXECUTION_PROFILE, egress?: SandboxEgress): CommandExecutor {
  switch (profile) {
    case "host-tools":
      return new BubblewrapExecutor({ user: SANDBOX_USER, homeInWorkspace: true, ...(egress ? { egress } : {}) });
    case "container":
      return new DockerExecutor({ image: config.image, user: SANDBOX_USER, network: "none", homeInWorkspace: true, ...(egress ? { egress } : {}) });
    default:
      throw new Error(`unknown execution profile ${JSON.stringify(profile)}; expected one of ${EXECUTION_PROFILES.join(", ")}`);
  }
}

export function createExecutorForAgent(config: SandboxConfig, agent: BaseAgent): CommandExecutor {
  return createSandboxExecutor(config, agent.getDefinition().executionProfile ?? DEFAULT_EXECUTION_PROFILE);
}

export type OrphanCleanupReport = { readonly workspaces: string[]; readonly sandboxes: string[]; readonly expired: string[] };

// Removes workspaces and sandboxes whose creating process has exited, and conversation workspaces past retention.
export async function cleanupSandboxOrphans(config: SandboxConfig): Promise<OrphanCleanupReport> {
  const sandboxes: string[] = [];
  for (const profile of EXECUTION_PROFILES) {
    sandboxes.push(...((await createSandboxExecutor(config, profile).cleanupOrphans?.()) ?? []));
  }
  const manager = createWorkspaceManager(config);
  const expired = await manager.cleanupPersistent({ maxIdleMs: WORKSPACE_RETENTION.maxIdleMs, maxTotalBytes: WORKSPACE_RETENTION.maxTotalBytes });
  return { workspaces: await manager.cleanupOrphans(), sandboxes, expired };
}

// Keys of the workspaces a conversation may own; removing the conversation removes them.
export function conversationWorkspaceKeys(userId: string, conversationId: string): { workspace: string; developer: string } {
  return { workspace: `workspace:${userId}:${conversationId}`, developer: `developer:${userId}:${conversationId}` };
}
