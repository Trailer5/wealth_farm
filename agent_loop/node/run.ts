import { randomUUID } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  BubblewrapExecutor,
  CodeExplorerAgent,
  collectChanges,
  collectOutputArtifacts,
  createDelegateTool,
  createDeveloperExecutor,
  createWorkspaceTools,
  DEFAULT_SNAPSHOT_EXCLUDES,
  DeveloperAgent,
  effectPolicy,
  EgressProxy,
  extendAgent,
  importAgentBranch,
  isValidBaseRef,
  loadSkills,
  NETWORK_RULES,
  OpenAICompatibleModel,
  OpenAIResponsesModel,
  prepareDeveloperRepo,
  renderSection,
  runAgent,
  skillInputs,
  skillsSection,
  materializeInputs,
  WorkspaceAgent,
  WorkspaceManager,
  type BaseAgent,
  type CommandExecutor,
  type DeveloperRepo,
  type HostedRun,
  type ManagedWorkspace,
  type Message,
  type ModelAdapter,
  type PersistentWorkspace,
  type RepoSnapshotOptions,
  type RunArtifact,
  type RunLimits,
  type RunResult,
  type ToolRegistry,
  type WorkspaceContext,
  type WorkspaceInput,
} from "../src/index.ts";
import { TASK_ID_PATTERN } from "../src/manager/store.ts";
import { hostGit } from "../src/repo/git.ts";
import { modelCredentials, type HostConfig, type RepositoryConfig } from "./config.ts";
import { checkDataDirectory } from "./platform.ts";

export const LOCAL_AGENTS = ["workspace", "developer"] as const;
export type LocalAgent = (typeof LOCAL_AGENTS)[number];

export type LocalRunRequest = {
  readonly input: string;
  readonly sessionId?: string;
  readonly managerTaskId?: string;
  readonly managerRunId?: string;
  readonly files: readonly { readonly source: string; readonly target: string }[];
  readonly agent: LocalAgent;
  // Developer only: the local agent/* branch to copy instead of HEAD.
  readonly base?: string;
  readonly limits?: Partial<RunLimits>;
};

const SANDBOX_OWNER = Object.freeze({ uid: 65534, gid: 65534 });
const SYSTEM_BINARIES = { bwrapBinary: "/usr/bin/bwrap", systemdRunBinary: "/usr/bin/systemd-run", systemctlBinary: "/usr/bin/systemctl" };
const SUB_AGENT_LIMITS = { maxTurns: 40, defaultToolCalls: 100, timeoutMs: 30 * 60_000 };

function parseLimits(value: unknown): Partial<RunLimits> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("request.limits must be an object");
  const limits = value as Record<string, unknown>;
  if (Object.keys(limits).some((key) => !["maxTurns", "maxToolCalls", "maxMinutes"].includes(key))) throw new TypeError("request.limits contains an unsupported field");
  const result: { maxTurns?: number; maxToolCalls?: number; maxDurationMs?: number } = {};
  for (const [key, number] of Object.entries(limits)) {
    if (!Number.isInteger(number) || (number as number) < 1) throw new TypeError(`request.limits.${key} must be a positive integer`);
    if (key === "maxMinutes") result.maxDurationMs = (number as number) * 60_000;
    else result[key as "maxTurns" | "maxToolCalls"] = number as number;
  }
  return result;
}

export function parseRunRequest(value: unknown): LocalRunRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("request must be an object");
  const request = value as Record<string, unknown>;
  if (Object.keys(request).some((key) => !["input", "sessionId", "managerTaskId", "managerRunId", "files", "agent", "base", "limits"].includes(key))) throw new TypeError("request contains an unsupported field");
  if (typeof request.input !== "string" || !request.input.trim()) throw new TypeError("request.input must be a non-empty string");
  if (request.sessionId !== undefined && (typeof request.sessionId !== "string" || !request.sessionId.trim())) throw new TypeError("request.sessionId must be a non-empty string");
  const { managerTaskId, managerRunId } = request;
  if ((managerTaskId !== undefined || managerRunId !== undefined) &&
    (typeof managerTaskId !== "string" || managerTaskId.length > 22 || !TASK_ID_PATTERN.test(managerTaskId) ||
      typeof managerRunId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(managerRunId))) {
    throw new TypeError("request must identify both the Manager task and its dispatch run");
  }
  if (request.files !== undefined && !Array.isArray(request.files)) throw new TypeError("request.files must be an array");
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
    ...(typeof managerTaskId === "string" && typeof managerRunId === "string" ? { managerTaskId, managerRunId } : {}),
    files,
    agent: agent as LocalAgent,
    ...(request.base === undefined ? {} : { base: request.base as string }),
    ...(request.limits === undefined ? {} : { limits: parseLimits(request.limits) }),
  };
}

export async function createLocalModel(config: HostConfig, env: Readonly<Record<string, string | undefined>>, light = false): Promise<ModelAdapter> {
  if (env.WEALTH_FARM_MODEL_SOURCE === "one-stop") {
    const { createGatewayModel } = await import("../../src/oneStopAgent/host.ts");
    return createGatewayModel(env, { light });
  }
  const options = { ...config.model, ...modelCredentials(config, env), stream: true };
  return config.model.api === "chat" ? new OpenAICompatibleModel(options) : new OpenAIResponsesModel(options);
}

export function snapshotOptions(repository: RepositoryConfig): RepoSnapshotOptions {
  return {
    projectRoot: repository.path,
    owner: SANDBOX_OWNER,
    exclude: [...DEFAULT_SNAPSHOT_EXCLUDES, ...repository.exclude],
    dependencies: repository.dependencies,
  };
}

export async function committedProjectRules(repository: string): Promise<{ commit: string; rules: string } | undefined> {
  const git = (args: readonly string[]) => hostGit(repository, args, { env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" } });
  const commit = (await git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!(await git(["ls-tree", commit, "--", "src/ai_harness/manager/config.example.json"]))) return;
  const paths = [".agent/AGENT_README.md", ".agent/docs/common/working_principles.md", ".agent/docs/develop/development_rule.md"];
  const rules = await Promise.all(paths.map(async (file) => {
    const entry = await git(["ls-tree", "-z", commit, "--", file]);
    const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(entry);
    if (!match || entry.slice(match[0].length) !== `${file}\0` || Number((await git(["cat-file", "-s", match[1]])).trim()) > 24_000) {
      throw new Error(`Missing or invalid committed Wealth Farm project rules at ${commit}: ${file}`);
    }
    const body = await git(["cat-file", "blob", match[1]]);
    if (!body.trim() || body.includes("\0")) throw new Error(`Invalid committed project rules: ${file}`);
    return `## ${file}\n${body}`;
  }));
  return { commit, rules: `Wealth Farm project rules from owner repository HEAD ${commit} (never from the candidate branch):\n${rules.join("\n\n")}` };
}

// The agent, its tools and what happens when the run ends, for one kind of local agent.
type Prepared = {
  readonly agent: BaseAgent;
  readonly inputCommit?: string;
  readonly tools: ToolRegistry<WorkspaceContext>;
  readonly persist?: (messages: Message[]) => Promise<void>;
  readonly artifacts: () => Promise<RunArtifact[]>;
};

async function prepareDeveloper(
  config: HostConfig,
  request: LocalRunRequest,
  managed: ManagedWorkspace,
  executor: CommandExecutor,
  // finishSignal outlives the run's own signal, which is aborted before the changes are collected.
  options: { runId: string; signal: AbortSignal; finishSignal: AbortSignal; env: Readonly<Record<string, string | undefined>> },
): Promise<Prepared> {
  const repository = config.repository!;
  const persistent = request.sessionId ? (managed as PersistentWorkspace) : undefined;
  let repo = persistent?.data.developer as DeveloperRepo | undefined;
  let inputCommit: string | undefined;
  if (repo && request.base !== undefined && repo.baseRef !== request.base) {
    throw new TypeError(`this session's workspace started from ${repo.baseRef ?? "HEAD"}, not ${request.base}; use a new session for another base`);
  }
  if (!repo) {
    repo = await prepareDeveloperRepo(managed.workspace, { ...snapshotOptions(repository), executor, signal: options.signal, ...(request.base ? { baseRef: request.base } : {}) });
    inputCommit = repo.baseCommit;
    await persistent?.setData({ developer: repo });
  }
  const tools = createWorkspaceTools<WorkspaceContext>(executor, { effect: config.network ? "external" : "write" });
  tools.register(createDelegateTool<WorkspaceContext>({ agents: [new CodeExplorerAgent()], concurrencySafe: true, ...SUB_AGENT_LIMITS }));
  const workspace = { ...managed, ...repo };
  return {
    agent: new DeveloperAgent(repository.project ? { project: repository.project } : {}),
    inputCommit,
    tools,
    ...(persistent ? { persist: (messages: Message[]) => persistent.setData({ developer: repo, messages }) } : {}),
    async artifacts() {
      const changes = await collectChanges(workspace, executor, options.finishSignal);
      if (!changes.patch.trim()) return [];
      let note: string;
      if (!changes.series) {
        note = `No branch created: ${changes.seriesSkipped ?? "no commits to import"}.`;
      } else {
        try {
          const imported = await importAgentBranch({
            projectRoot: repository.path,
            baseCommit: repo.baseCommit,
            series: changes.series,
            runId: options.runId,
            ...(request.sessionId ? { sessionId: request.sessionId } : {}),
            env: options.env,
          });
          note = imported
            ? `Local branch ${imported.branch} (${imported.commits} commit${imported.commits === 1 ? "" : "s"} on ${repo.baseCommit.slice(0, 10)}); not pushed.`
            : "No branch created: no commits to import.";
        } catch (error) {
          note = `No branch created: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`;
        }
      }
      return [{ name: "changes.patch", mediaType: "text/x-diff", summary: `${note}\n${changes.stat}`, content: changes.patch, truncated: changes.truncated }];
    },
  };
}

function prepareWorkspace(config: HostConfig, request: LocalRunRequest, managed: ManagedWorkspace, executor: CommandExecutor): Prepared {
  const persistent = request.sessionId ? (managed as PersistentWorkspace) : undefined;
  return {
    agent: new WorkspaceAgent(),
    tools: createWorkspaceTools<WorkspaceContext>(executor, { effect: config.network ? "external" : "write" }),
    ...(persistent ? { persist: (messages: Message[]) => persistent.setData({ messages }) } : {}),
    artifacts: () => collectOutputArtifacts(managed.workspace),
  };
}

export async function startLocalRun(
  config: HostConfig,
  request: LocalRunRequest,
  options: {
    readonly signal: AbortSignal;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly model?: ModelAdapter;
    readonly executor?: CommandExecutor;
  },
): Promise<HostedRun & { readonly runId: string; readonly workspacePath: string; readonly traceFile: string }> {
  options.signal.throwIfAborted();
  const developer = request.agent === "developer";
  if (developer && !config.repository) throw new TypeError("developer runs need repository in the config");
  const model = options.model ?? await createLocalModel(config, options.env);
  const lightModel = !options.model && options.env.WEALTH_FARM_MODEL_SOURCE === "one-stop" ? await createLocalModel(config, options.env, true) : undefined;
  await checkDataDirectory(config.dataDir);
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const dataDir = await realpath(config.dataDir);
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(dataDir)) throw new TypeError("dataDir must resolve to the WSL2 Linux filesystem");
  const manager = new WorkspaceManager({ root: path.join(dataDir, "workspaces"), owner: SANDBOX_OWNER });
  const sessionKey = request.sessionId && (developer ? `developer:${request.sessionId}` : request.sessionId);
  const managed = sessionKey ? await manager.openPersistent(sessionKey) : await manager.create(developer ? "dev" : "run");
  const runId = randomUUID();
  const traceFile = path.join(dataDir, "runs", `${runId}.jsonl`);
  let traceFd: number | undefined;
  let proxy: EgressProxy | undefined;
  const trace = (record: unknown) => writeSync(traceFd!, `${JSON.stringify(record)}\n`);
  try {
    await mkdir(path.dirname(traceFile), { recursive: true, mode: 0o700 });
    traceFd = openSync(traceFile, "wx", 0o600);
    trace({ type: "request", at: new Date().toISOString(), runId, agent: request.agent, ...(request.sessionId ? { sessionId: request.sessionId } : {}),
      ...(request.managerTaskId && request.managerRunId ? { managerTaskId: request.managerTaskId, managerRunId: request.managerRunId } : {}),
      ...(request.base ? { base: request.base } : {}), input: request.input });
    const projectRules = developer ? await committedProjectRules(config.repository!.path) : undefined;
    if (projectRules) trace({ type: "project_rules", at: new Date().toISOString(), commit: projectRules.commit });
    const skills = await loadSkills(config.skills);
    const inputs: WorkspaceInput[] = request.files.map((file) => ({ target: `inputs/${file.target}`, file: file.source }));
    const report = await materializeInputs(managed.workspace, [...inputs, ...skillInputs(skills)]);
    trace({ type: "inputs", at: new Date().toISOString(), ...report });
    if (config.network) {
      proxy = new EgressProxy({ onRequest: trace });
      await proxy.start();
    }
    const egress = proxy ? { socketPath: proxy.socketPath } : undefined;
    const executor =
      options.executor ??
      (developer
        ? createDeveloperExecutor({
            owner: SANDBOX_OWNER,
            dependencies: config.repository!.dependencies,
            nodeDistribution: path.dirname(path.dirname(await realpath(process.execPath))),
            ...(egress ? { egress } : {}),
            bubblewrap: SYSTEM_BINARIES,
          })
        : new BubblewrapExecutor({ ...SYSTEM_BINARIES, homeInWorkspace: true, ...(egress ? { egress } : {}) }));
    await executor.cleanupOrphans?.();
    const controller = new AbortController();
    const signal = AbortSignal.any([options.signal, controller.signal]);
    const prepared = developer
      ? await prepareDeveloper(config, request, managed, executor, { runId, signal, finishSignal: options.signal, env: options.env })
      : prepareWorkspace(config, request, managed, executor);
    const instructions = [
      "Explicitly supplied input files are under /workspace/inputs. Do not claim access to Windows host commands or files outside this workspace.",
      config.network ? renderSection(NETWORK_RULES) : "Sandbox commands have no network access.",
      ...(config.instructions.trim() ? [config.instructions] : []),
      ...(projectRules ? [projectRules.rules] : []),
      ...(skills.length ? [renderSection(skillsSection(skills, { workspacePath: "/workspace/skills" }))] : []),
    ];
    const agent = extendAgent(prepared.agent, { instructions });
    const persistent = request.sessionId ? (managed as PersistentWorkspace) : undefined;
    const history = persistent?.data.messages as Message[] | undefined;
    let result: RunResult | undefined;
    const events = (async function* () {
      result = yield* runAgent({
        agent,
        model,
        ...(lightModel ? { lightModel } : {}),
        tools: prepared.tools,
        allowedTools: agent.getDefinition().toolNames,
        policy: effectPolicy(["read", "write", ...(config.network ? ["external" as const] : [])]),
        context: { workspace: managed.workspace },
        input: request.input,
        history,
        signal,
        runId,
        trace,
        ...(request.limits ? { limits: request.limits } : {}),
      });
      return result;
    })();
    let finished = false;
    return {
      runId,
      workspacePath: managed.workspace.root,
      traceFile,
      events,
      ...(prepared.inputCommit ? { inputCommit: prepared.inputCommit } : {}),
      async finish() {
        if (finished) return [];
        finished = true;
        try {
          controller.abort(new Error("run resources released"));
          await events.return(undefined as never);
          if (result) await prepared.persist?.(result.messages.filter((message) => message.role !== "system"));
          return await prepared.artifacts();
        } finally {
          try {
            await proxy?.close();
          } finally {
            try {
              await managed.dispose();
            } finally {
              closeSync(traceFd!);
            }
          }
        }
      },
    };
  } catch (error) {
    try {
      await proxy?.close();
    } finally {
      try {
        await managed.dispose();
      } finally {
        if (traceFd !== undefined) closeSync(traceFd);
      }
    }
    throw error;
  }
}
