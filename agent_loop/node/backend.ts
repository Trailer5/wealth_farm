import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentBackend, createChatRunner, parseAgentRunBody, RunRequestError, type AgentBackendOptions, type ModelAdapter,
} from "../src/index.ts";
import type { HostConfig } from "./config.ts";
import { checkDataDirectory } from "./platform.ts";
import { createLocalModel, LOCAL_AGENTS, removeLocalRunWorkspaces, startLocalRun, type LocalAgent } from "./run.ts";

export { parseHostConfig, readHostConfig } from "./config.ts";

export type LocalAgentBackendOptions = Omit<AgentBackendOptions, "runner" | "dataDir" | "parseRunExtensions"> & {
  readonly model?: ModelAdapter;
  readonly chatInstructions?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly workers?: readonly string[];
  readonly authorizeWorker?: (context: { readonly userId: string; readonly agent: LocalAgent }) => boolean | Promise<boolean>;
};

export async function createLocalAgentBackend(config: HostConfig, options: LocalAgentBackendOptions = {}) {
  const { workers: requestedWorkers = [], env = process.env, model: configuredModel, chatInstructions, authorizeWorker, onConversationDeleted, ...backendOptions } = options;
  const workers = [...new Set(requestedWorkers)].map((name) => {
    if (!(LOCAL_AGENTS as readonly string[]).includes(name)) throw new TypeError(`Unknown worker: ${name}`);
    if (name === "developer" && !config.repository) throw new TypeError("The Developer worker requires a repository in the config");
    return name as LocalAgent;
  });
  const model = configuredModel ?? createLocalModel(config, env);
  const lightModel = config.lightModel && createLocalModel(config, env, config.lightModel);
  await checkDataDirectory(config.dataDir);
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const chat = createChatRunner({ model, lightModel, instructions: chatInstructions, contextBudget: config.contextBudget, historyLimits: config.historyLimits, maxStoredAnswerChars: config.maxStoredAnswerChars });

  const backend = createAgentBackend({
    ...backendOptions, dataDir: config.dataDir,
    conversations: backendOptions.conversations ?? { file: join(config.dataDir, "conversations.sqlite"), maxMessages: config.maxConversationMessages },
    async onConversationDeleted(userId, conversationId) {
      await removeLocalRunWorkspaces(config, userId, conversationId);
      await onConversationDeleted?.(userId, conversationId);
    },
    runner: {
      ...chat,
      async prepare(request) {
        if (!workers.length || (request.agent ?? "chat") === "chat") return { ...(await chat.prepare(request)), origin: "web" };
        const parsed = parseAgentRunBody(request, { agents: workers, defaultAgent: workers[0]!, historyLimits: config.historyLimits });
        const userId = String(request.userId);
        if (authorizeWorker && !await authorizeWorker({ userId, agent: parsed.kind })) throw new RunRequestError(403, "worker is not authorized");
        const limits = parsed.maxTokens === undefined ? undefined : { maxTokens: parsed.maxTokens };
        return {
          ...parsed, agent: parsed.kind, userId, origin: "web",
          async start({ runId, history, signal, trace }) {
            return startLocalRun(config, { agent: parsed.kind, input: parsed.input, files: [], sessionId: parsed.conversationId, limits }, {
              model, signal, env, hosted: { runId, userId, history, trace },
            });
          },
        };
      },
    },
  });
  return { ...backend, session: { demo: false, agent: "chat", agents: ["chat", ...workers], model: model.model ?? config.model.model } };
}