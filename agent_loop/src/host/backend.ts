import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { handleManagerCode, type ManagerCodeOptions } from "../manager/code.ts";
import {
  handleGetReport, handleGetTask, handleManagerControl, handleManagerOverview, handleManagerStatistics, handleSaveReview, handleSaveReviewRequest,
  type OverviewOptions,
} from "../manager/http.ts";
import { ManagerStore } from "../manager/store.ts";
import { createChatRunner, type ChatRunnerOptions } from "./chat.ts";
import { handleDeleteConversation, handleGetConversation, handleListConversations } from "./conversations/http.ts";
import { createSQLiteConversationStore } from "./conversations/sqlite.ts";
import { resolveHistoryLimits, type ConversationStore } from "./conversations/store.ts";
import { executeHostedRun, type ExecuteHostedRunOptions } from "./execute.ts";
import {
  createProcessLauncher, handleCancelRun, handleCreateRun, handleListRuns,
  type CreateRunOptions, type RunnerCommand, type RunnerLauncher,
} from "./runService.ts";
import { RunRegistry } from "./runs.ts";
import { openRunTraceLog } from "./trace.ts";
import { DEFAULT_MAX_BODY_BYTES, MAX_JSON_BYTES_PER_CODE_UNIT } from "./web.ts";

export type AgentBackendOptions = {
  readonly runner: ChatRunnerOptions | Omit<ExecuteHostedRunOptions, "signal" | "conversations"> | { readonly launcher: RunnerLauncher } | { readonly command: RunnerCommand };
  readonly registry?: RunRegistry;
  readonly parseRunExtensions?: CreateRunOptions["parseExtensions"];
  readonly onRunLine?: CreateRunOptions["onLine"];
  readonly dataDir?: string;
  readonly trace?: boolean;
  readonly conversations?: ConversationStore | { readonly file: string; readonly maxMessages?: number };
  readonly onConversationDeleted?: (userId: string, conversationId: string) => Promise<void>;
  readonly manager?: true | {
    readonly store?: ManagerStore;
    readonly projectRoot?: string;
    readonly reviewRepository?: string | false;
    readonly readRun?: () => Promise<boolean | null>;
    readonly setRun?: (run: boolean) => Promise<void>;
    readonly code?: ManagerCodeOptions;
  };
};

export function createAgentBackend(options: AgentBackendOptions) {
  const { runner: configuredRunner, dataDir } = options;
  const manager = options.manager === true ? {} : options.manager;
  const managerStore = manager && (manager.store ?? (dataDir === undefined ? undefined : new ManagerStore(join(dataDir, "manager"))));
  if (manager && !managerStore) throw new TypeError("Manager requires dataDir or an explicit store");
  const customRunner = "prepare" in configuredRunner || "launcher" in configuredRunner || "command" in configuredRunner;
  const runner = customRunner ? configuredRunner : createChatRunner(configuredRunner);
  const traceDirectory = options.trace && dataDir !== undefined ? join(dataDir, "runs") : undefined;
  if (options.trace && (!traceDirectory || !("prepare" in runner))) throw new TypeError("Default run tracing requires dataDir and an in-process runner");
  const registry = options.registry ?? new RunRegistry();
  const storage = options.conversations ?? (dataDir === undefined ? undefined : { file: join(dataDir, "conversations.sqlite") });
  if (!options.conversations && dataDir !== undefined) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const conversations = storage && ("file" in storage ? createSQLiteConversationStore(storage.file, storage) : storage);
  const launcher: RunnerLauncher = "launcher" in runner ? runner.launcher : "command" in runner ? createProcessLauncher(runner.command)
    : (request, signal) => executeHostedRun(request, {
        ...runner, signal, conversations,
        openTrace: runner.openTrace ?? (traceDirectory ? (runId) => openRunTraceLog(traceDirectory, runId) : undefined),
      });
  const history = "prepare" in runner && runner.historyLimits ? resolveHistoryLimits(runner.historyLimits) : undefined;
  const maxBodyBytes = history && DEFAULT_MAX_BODY_BYTES + MAX_JSON_BYTES_PER_CODE_UNIT * history.maxChars + history.maxMessages * '{"role":"assistant","content":""},'.length;
  if (maxBodyBytes !== undefined && !Number.isSafeInteger(maxBodyBytes)) throw new RangeError("historyLimits exceed the request byte budget");
  const createOptions: CreateRunOptions = { launcher, registry, maxBodyBytes, parseExtensions: options.parseRunExtensions, onLine: options.onRunLine };
  const code = manager?.code ?? (manager?.projectRoot ? { projectRoot: manager.projectRoot } : undefined);
  const reviewRepository = manager?.reviewRepository === false ? undefined : manager?.reviewRepository ?? manager?.projectRoot;

  return {
    session: customRunner ? undefined : { agent: "chat", agents: ["chat"], model: configuredRunner.model.model ?? "chat", demo: false },
    runs: {
      create: (userId: string, request: Request) => handleCreateRun(request, userId, createOptions),
      list: (userId: string) => handleListRuns(userId, registry),
      cancel: (userId: string, runId: string) => handleCancelRun(userId, runId, registry),
    },
    conversations: conversations && {
      list: (userId: string) => handleListConversations(userId, conversations),
      get: (userId: string, id: string) => handleGetConversation(userId, id, conversations),
      remove: (userId: string, id: string) => handleDeleteConversation(userId, id, conversations, async () => { await options.onConversationDeleted?.(userId, id); }),
    },
    manager: manager && managerStore && {
      overview: (query?: OverviewOptions) => handleManagerOverview(managerStore, manager.projectRoot, { ...query, readRun: manager.readRun }),
      statistics: () => handleManagerStatistics(managerStore, manager.projectRoot),
      report: (id: string) => handleGetReport(managerStore, id),
      task: (id: string) => handleGetTask(managerStore, id),
      review: (userId: string, id: string, body: unknown) => handleSaveReview(managerStore, id, body, userId, reviewRepository),
      reviewRequest: (userId: string, id: string, request: Request) => handleSaveReviewRequest(managerStore, id, request, userId, reviewRepository),
      control: (userId: string, body: unknown) => handleManagerControl(managerStore, body, userId, manager.setRun),
      code: code && ((query: URLSearchParams) => handleManagerCode(managerStore, query, code)),
    },
  };
}