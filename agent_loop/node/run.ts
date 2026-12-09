import { randomUUID } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  BubblewrapExecutor,
  conversationMessages,
  createDeveloperExecutor,
  DEFAULT_CONTEXT_BUDGET,
  DEFAULT_SNAPSHOT_EXCLUDES,
  DeveloperAgent,
  effectPolicy,
  EgressProxy,
  importAgentBranch,
  isValidBaseRef,
  loadSkills,
  NETWORK_RULES,
  OpenAICompatibleModel,
  OpenAIResponsesModel,
  resolveDeveloperSession,
  renderSection,
  startDeveloperWorker,
  startWorkspaceWorker,
  WorkspaceManager,
  WORKER_ARTIFACT_DIRECTORY_ENV,
  type ChatTurn,
  type CommandExecutor,
  type DeveloperRepo,
  type HostedRun,
  type InstructionSection,
  type Message,
  type ModelAdapter,
  type PersistentWorkspace,
  type RepoSnapshotOptions,
  type RunLimits,
  type RunTrace,
  type WorkspaceContext,
  type WorkspaceInput,
  type WorkspaceWorkerOptions,
} from "../src/index.ts";
import { modelCredentials, parseRunLimits, sandboxOptions, type HostConfig, type RepositoryConfig } from "./config.ts";
import { checkDataDirectory } from "./platform.ts";

export const LOCAL_AGENTS = ["workspace", "developer"] as const;
export type LocalAgent = (typeof LOCAL_AGENTS)[number];

export type LocalRunRequest = {
  readonly input: string;
  readonly sessionId?: string;
  readonly files: readonly { readonly source: string; readonly target: string }[];
  readonly agent: LocalAgent;
  // Developer only: the local agent/* branch to copy instead of HEAD.
  readonly base?: string;
  readonly managerTaskId?: string;
  readonly limits?: Partial<RunLimits>;
};

export function parseRunRequest(value: unknown): LocalRunRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("request must be an object");
  const request = value as Record<string, unknown>;
  if (Object.keys(request).some((key) => !["input", "sessionId", "files", "agent", "base", "limits", "managerTaskId"].includes(key))) throw new TypeError("request contains an unsupported field");
  if (typeof request.input !== "string" || !request.input.trim()) throw new TypeError("request.input must be a non-empty string");
  if (request.sessionId !== undefined && (typeof request.sessionId !== "string" || !request.sessionId.trim())) throw new TypeError("request.sessionId must be a non-empty string");
  if (request.files !== undefined && !Array.isArray(request.files)) throw new TypeError("request.files must be an array");
  if (request.managerTaskId !== undefined && (typeof request.managerTaskId !== "string" || !/^T-\d+$/.test(request.managerTaskId))) throw new TypeError("request.managerTaskId must be a Manager task ID");
  const agent = request.agent ?? "workspace";
  if (!(LOCAL_AGENTS as readonly unknown[]).includes(agent)) throw new TypeError(`request.agent must be one of ${LOCAL_AGENTS.join(", ")}`);
  if (request.base !== undefined && (agent !== "developer" || typeof request.base !== "string" || !isValidBaseRef(request.base))) {
    throw new TypeError("request.base must be a local agent/* branch and is only for the developer agent");
  }
  const files = ((request.files ?? []) as unknown[]).map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("each file must contain source and target");
    const file = value as Record<string, unknown>;
    if (Object.keys(file).some((key) => !["source", "target"].includes(key))) throw new TypeError("file contains an unsupported field");
    if (typeof file.source !== "string" || !path.posix.isAbsolute(file.source) || /[\\\0]/.test(file.source)) throw new TypeError("file.source must be an absolute Linux path");
    if (typeof file.target !== "string" || !file.target || /[\\\0]/.test(file.target) || path.posix.isAbsolute(file.target) || file.target.split("/").some((part) => ["", ".", ".."].includes(part))) {
      throw new TypeError("file.target must be a relative file path without traversal");
    }
    return { source: file.source, target: file.target };
  });
  return {
    input: request.input,
    ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId as string }),
    files,
    agent: agent as LocalAgent,
    ...(request.base === undefined ? {} : { base: request.base as string }),
    ...(request.managerTaskId === undefined ? {} : { managerTaskId: request.managerTaskId }),
    ...(request.limits === undefined ? {} : { limits: parseRunLimits(request.limits, "request.limits") }),
  };
}

export function createLocalModel(config: HostConfig, env: Readonly<Record<string, string | undefined>>, model = config.model): ModelAdapter {
  const options = { ...model, ...modelCredentials(config, env, model), stream: true };
  return model.api === "chat" ? new OpenAICompatibleModel(options) : new OpenAIResponsesModel(options);
}

export function localRunBehavior(config?: HostConfig) {
  return { contextBudget: config?.contextBudget === null ? undefined : config?.contextBudget ?? DEFAULT_CONTEXT_BUDGET, answerOnLimit: true };
}

export function snapshotOptions(repository: RepositoryConfig, owner: RepoSnapshotOptions["owner"] = sandboxOptions().user): RepoSnapshotOptions {
  return {
    projectRoot: repository.path,
    owner,
    exclude: [...DEFAULT_SNAPSHOT_EXCLUDES, ...repository.exclude],
    dependencies: repository.dependencies,
    identity: repository.identity,
    maxFileBytes: repository.maxFileBytes,
    maxTotalBytes: repository.maxTotalBytes,
  };
}

export async function localWorkspaceManager(config: HostConfig) {
  await checkDataDirectory(config.dataDir);
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const dataDir = await realpath(config.dataDir);
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(dataDir)) throw new TypeError("dataDir must resolve to the WSL2 Linux filesystem");
  return { dataDir, manager: new WorkspaceManager({ root: path.join(dataDir, "workspaces"), owner: sandboxOptions(config).user }) };
}

function webSessionKey(userId: string, sessionId: string, agent: LocalAgent): string {
  return `web:${JSON.stringify([userId, sessionId, agent])}`;
}

export async function removeLocalRunWorkspaces(config: HostConfig, userId: string, sessionId: string): Promise<void> {
  try {
    await lstat(path.join(config.dataDir, "workspaces", "persistent"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const { manager } = await localWorkspaceManager(config);
  for (const agent of LOCAL_AGENTS) await manager.removePersistent(webSessionKey(userId, sessionId, agent));
}

type LocalRunOptions = {
  readonly signal: AbortSignal;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly model?: ModelAdapter;
  readonly executor?: CommandExecutor;
  readonly hosted?: {
    readonly runId: string;
    readonly userId: string;
    readonly history: readonly ChatTurn[];
    readonly trace?: RunTrace;
  };
};
type LocalHostedRun = HostedRun & { readonly runId: string; readonly workspacePath: string; readonly traceFile?: string };

export function startLocalRun(config: HostConfig, request: LocalRunRequest, options: LocalRunOptions & { readonly hosted?: undefined }): Promise<LocalHostedRun & { readonly traceFile: string }>;
export function startLocalRun(config: HostConfig, request: LocalRunRequest, options: LocalRunOptions): Promise<LocalHostedRun>;
export async function startLocalRun(config: HostConfig, request: LocalRunRequest, options: LocalRunOptions): Promise<LocalHostedRun> {
  options.signal.throwIfAborted();
  const developer = request.agent === "developer";
  if (developer && !config.repository) throw new TypeError("developer runs need repository in the config");
  const model = options.model ?? createLocalModel(config, options.env);
  const lightModel = config.lightModel && createLocalModel(config, options.env, config.lightModel);
  const { dataDir, manager } = await localWorkspaceManager(config);
  const sessionKey = request.sessionId && (options.hosted ? webSessionKey(options.hosted.userId, request.sessionId, request.agent) : developer ? `developer:${request.sessionId}` : request.sessionId);
  const managed = sessionKey ? await manager.openPersistent(sessionKey) : await manager.create(developer ? "dev" : "run");
  const runId = options.hosted?.runId ?? randomUUID();
  const traceFile = options.hosted ? undefined : path.join(dataDir, "runs", `${runId}.jsonl`);
  let traceFd: number | undefined;
  let proxy: EgressProxy | undefined;
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      await proxy?.close();
    } finally {
      try {
        await managed.dispose();
      } finally {
        if (traceFd !== undefined) closeSync(traceFd);
      }
    }
  };
  const trace = (record: object) => {
    if (traceFd !== undefined) writeSync(traceFd, `${JSON.stringify(record)}\n`);
    else options.hosted?.trace?.write(record);
  };
  try {
    if (traceFile) {
      await mkdir(path.dirname(traceFile), { recursive: true, mode: 0o700 });
      traceFd = openSync(traceFile, "wx", 0o600);
      trace({ type: "request", origin: request.managerTaskId ? "manager" : "cli", ...(request.managerTaskId ? { managerTaskId: request.managerTaskId } : {}),
        at: new Date().toISOString(), runId, agent: request.agent, ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.base ? { base: request.base } : {}), input: request.input });
    }
    const skills = await loadSkills(config.skills);
    const inputs: WorkspaceInput[] = request.files.map((file) => ({ target: `inputs/${file.target}`, file: file.source }));
    const makeExecutor = async () => {
      if (config.network) {
        proxy = new EgressProxy({ ...config.egress, onRequest: trace });
        await proxy.start();
      }
      const egress = proxy ? { socketPath: proxy.socketPath } : undefined;
      const sandbox = sandboxOptions(config);
      const executor = options.executor ?? (developer
        ? createDeveloperExecutor({
        owner: sandbox.user,
            dependencies: config.repository!.dependencies,
            nodeDistribution: path.dirname(path.dirname(await realpath(process.execPath))),
            ...(egress ? { egress } : {}),
            bubblewrap: sandbox,
          })
        : new BubblewrapExecutor({ ...sandbox, homeInWorkspace: true, ...(egress ? { egress } : {}) }));
      await executor.cleanupOrphans?.();
      return executor;
    };
    const instructions = (skills: InstructionSection | undefined) => [
      "Explicitly supplied input files are under /workspace/inputs. Do not claim access to Windows host commands or files outside this workspace.",
      config.network ? renderSection(NETWORK_RULES) : "Sandbox commands have no network access.",
      ...(config.instructions.trim() ? [config.instructions] : []),
      ...(skills ? [renderSection(skills)] : []),
    ];
    const persistent = request.sessionId ? (managed as PersistentWorkspace) : undefined;
    let developerRepo: DeveloperRepo | undefined;
    const history = options.hosted ? conversationMessages(options.hosted.history) : persistent?.data.messages as Message[] | undefined;
    const run = {
      ...localRunBehavior(config),
      model, lightModel, input: request.input, history, signal: options.signal, runId, trace,
      policy: effectPolicy<WorkspaceContext>(["read", "write", ...(config.network ? ["external" as const] : [])]),
      ...(request.limits ? { limits: request.limits } : {}),
    };
    const worker: WorkspaceWorkerOptions<WorkspaceContext> = {
      managed: { ...managed, dispose }, executor: makeExecutor, run,
      artifactDirectory: !options.hosted && request.managerTaskId ? options.env[WORKER_ARTIFACT_DIRECTORY_ENV] : undefined,
      toolOptions: { effect: config.network ? "external" : "write" },
      context: { workspace: managed.workspace }, skills, skillsPath: "/workspace/skills",
      readInputs: () => ({ files: inputs }),
      onInputs: (report) => trace({ type: "inputs", at: new Date().toISOString(), ...report }),
      instructions,
      persist: persistent && ((result) => persistent.setData({
        ...(developerRepo ? { developer: developerRepo } : {}),
        ...(options.hosted ? {} : { messages: result.messages.filter((message) => message.role !== "system") }),
      })),
    };
    const repository = config.repository;
    const hosted = developer && repository ? await startDeveloperWorker({
      ...worker,
      agent: new DeveloperAgent(repository.project ? { project: repository.project } : {}),
      repositoryRead: { projectRoot: repository.path, exclude: repository.exclude },
      async prepareRepository(executor, signal) {
        const { repo, inputCommit } = await resolveDeveloperSession(managed.workspace, {
          ...snapshotOptions(repository, sandboxOptions(config).user), executor, signal, baseRef: request.base, persistent,
        });
        developerRepo = repo;
        return { ...managed, ...repo, inputCommit };
      },
      importBranch: (workspace, series, runId, signal) => importAgentBranch({
        projectRoot: repository.path, baseCommit: workspace.baseCommit, series, runId, signal,
        ...(sessionKey ? { sessionId: options.hosted ? sessionKey : request.sessionId } : {}), env: options.env,
      }),
    }) : await startWorkspaceWorker(worker);
    return { ...hosted, runId, workspacePath: managed.workspace.root, traceFile };
  } catch (error) {
    await dispose();
    throw error;
  }
}
