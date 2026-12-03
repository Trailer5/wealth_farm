import { randomUUID } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import {
  BubblewrapExecutor, createDeveloperExecutor, DeveloperAgent, effectPolicy, EgressProxy, importAgentBranch,
  loadSkills, NETWORK_RULES, renderSection, resolveDeveloperSession, startDeveloperWorker, startWorkspaceWorker,
  WorkspaceManager, type CommandExecutor, type DeveloperRepo, type HostedRun, type InstructionSection, type Message,
  type ModelAdapter, type PersistentWorkspace, type WorkspaceContext, type WorkspaceWorkerOptions,
} from "../../../../agent_loop/src/index.ts";
import { sandboxOptions } from "../../../../agent_loop/node/config.ts";
import { checkDataDirectory } from "../../../../agent_loop/node/platform.ts";
import { createLocalModel as createAgentModel, localRunBehavior, parseRunRequest as parseAgentRequest, snapshotOptions, type LocalRunRequest } from "../../../../agent_loop/node/run.ts";
import { hostGit } from "../../../../agent_loop/src/repo/git.ts";
import type { HostConfig } from "./config.ts";
import { createGatewayModel, usesGateway } from "./gateway.ts";

type Env = Readonly<Record<string, string | undefined>>;
type RunRequest = LocalRunRequest & { readonly managerRunId?: string };

export function parseRunRequest(value: unknown): RunRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return parseAgentRequest(value);
  const { managerRunId, ...raw } = value as Record<string, unknown>;
  if ((raw.managerTaskId !== undefined || managerRunId !== undefined) &&
      (typeof raw.managerTaskId !== "string" || !/^T-\d{4,20}$/.test(raw.managerTaskId) ||
        typeof managerRunId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(managerRunId))) {
    throw new TypeError("request must identify both the Manager task and its dispatch run");
  }
  return { ...parseAgentRequest(raw), ...(typeof managerRunId === "string" ? { managerRunId } : {}) };
}

export async function createLocalModel(config: HostConfig, env: Env, light = false): Promise<ModelAdapter> {
  if (usesGateway(env)) return createGatewayModel(config, env, light);
  return createAgentModel(config, env, light ? config.lightModel ?? config.model : config.model);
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

export async function startLocalRun(config: HostConfig, request: RunRequest, options: {
  signal: AbortSignal; env: Env; model?: ModelAdapter; executor?: CommandExecutor;
}): Promise<HostedRun & { runId: string; workspacePath: string; traceFile: string }> {
  options.signal.throwIfAborted();
  if (config.manager?.calendarReports) throw new Error("calendar-only configurations cannot run a Worker");
  const repository = request.agent === "developer" ? config.repository : undefined;
  if (request.agent === "developer" && !repository) throw new TypeError("developer runs need repository in the config");
  const [model, lightModel, rules, skills] = await Promise.all([
    options.model ?? createLocalModel(config, options.env),
    !options.model && (config.lightModel || usesGateway(options.env)) ? createLocalModel(config, options.env, true) : undefined,
    repository && committedProjectRules(repository.path),
    loadSkills(config.skills),
  ]);
  await checkDataDirectory(config.dataDir);
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const dataDir = await realpath(config.dataDir);
  const sandbox = sandboxOptions(config);
  const workspaces = new WorkspaceManager({ root: path.join(dataDir, "workspaces"), owner: sandbox.user });
  const sessionKey = request.sessionId && (repository ? `developer:${request.sessionId}` : request.sessionId);
  const persistent = sessionKey ? await workspaces.openPersistent(sessionKey) : undefined;
  const managed = persistent ?? await workspaces.create(repository ? "dev" : "run");
  const runId = randomUUID();
  const traceFile = path.join(dataDir, "runs", `${runId}.jsonl`);
  let descriptor: number | undefined;
  let proxy: EgressProxy | undefined;
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try { await proxy?.close(); }
    finally {
      try { await managed.dispose(); }
      finally { if (descriptor !== undefined) closeSync(descriptor); }
    }
  };
  const trace = (record: object) => { if (!disposed && descriptor !== undefined) writeSync(descriptor, `${JSON.stringify(record)}\n`); };
  try {
    await mkdir(path.dirname(traceFile), { recursive: true, mode: 0o700 });
    descriptor = openSync(traceFile, "wx", 0o600);
    trace({ type: "request", at: new Date().toISOString(), origin: request.managerTaskId ? "manager" : "cli", runId, agent: request.agent,
      input: request.input, sessionId: request.sessionId, base: request.base, managerTaskId: request.managerTaskId, managerRunId: request.managerRunId });
    if (rules) trace({ type: "project_rules", at: new Date().toISOString(), commit: rules.commit });
    const instructions = (skillsSection: InstructionSection | undefined) => [
      "Explicitly supplied input files are under /workspace/inputs. Do not claim access to Windows host commands or files outside this workspace.",
      config.network ? renderSection(NETWORK_RULES) : "Sandbox commands have no network access.",
      ...(config.instructions.trim() ? [config.instructions] : []), ...(rules ? [rules.rules] : []),
      ...(skillsSection ? [renderSection(skillsSection)] : []),
    ];
    let developerRepo: DeveloperRepo | undefined;
    const worker: WorkspaceWorkerOptions<WorkspaceContext> = {
      managed: { ...managed, dispose },
      async executor() {
        if (config.network) {
          proxy = new EgressProxy({ ...config.egress, onRequest: trace });
          await proxy.start();
        }
        const egress = proxy && { socketPath: proxy.socketPath };
        const executor = options.executor ?? (repository
          ? createDeveloperExecutor({ owner: sandbox.user, dependencies: repository.dependencies,
            nodeDistribution: path.dirname(path.dirname(await realpath(process.execPath))), egress, bubblewrap: sandbox })
          : new BubblewrapExecutor({ ...sandbox, egress, homeInWorkspace: true }));
        await executor.cleanupOrphans?.();
        return executor;
      },
      run: { ...localRunBehavior(config), model, lightModel, input: request.input, history: persistent?.data.messages as Message[] | undefined,
        signal: options.signal, runId, trace, limits: request.limits, policy: effectPolicy(["read", "write", ...(config.network ? ["external" as const] : [])]) },
      context: { workspace: managed.workspace }, skills, skillsPath: "/workspace/skills", instructions,
      toolOptions: { effect: config.network ? "external" : "write" },
      readInputs: () => ({ files: request.files.map(({ source, target }) => ({ file: source, target: `inputs/${target}` })) }),
      onInputs: (report) => trace({ type: "inputs", at: new Date().toISOString(), ...report }),
      persist: persistent && ((result) => persistent.setData({ ...(developerRepo ? { developer: developerRepo } : {}),
        messages: result.messages.filter(({ role }) => role !== "system") })),
    };
    const hosted = repository ? await startDeveloperWorker({
      ...worker, agent: new DeveloperAgent(repository.project ? { project: repository.project } : {}),
      async prepareRepository(executor, signal) {
        const { repo, inputCommit } = await resolveDeveloperSession(managed.workspace, {
          ...snapshotOptions(repository, sandbox.user), executor, signal, baseRef: request.base, persistent: persistent as PersistentWorkspace | undefined,
        });
        developerRepo = repo;
        return { ...managed, ...repo, inputCommit };
      },
      importBranch: (workspace, series, workerRunId, signal) => importAgentBranch({
        projectRoot: repository.path, baseCommit: workspace.baseCommit, series, runId: workerRunId, signal, sessionId: request.sessionId, env: options.env,
      }),
    }) : await startWorkspaceWorker(worker);
    return { ...hosted, runId, workspacePath: managed.workspace.root, traceFile };
  } catch (error) {
    await dispose();
    throw error;
  }
}