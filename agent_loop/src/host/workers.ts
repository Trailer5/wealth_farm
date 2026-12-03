import { extendAgent, type BaseAgent } from "../agents/base-agent.ts";
import { renderSection, type InstructionSection } from "../agents/identity.ts";
import { CodeExplorerAgent, DeveloperAgent, WorkspaceAgent } from "../agents/workers.ts";
import { createDelegateTool } from "../builtin-tools/delegate.ts";
import { createWorkspaceTools, type WorkspaceContext, type WorkspaceToolsOptions } from "../builtin-tools/workspace-tools.ts";
import type { CommandExecutor } from "../executors/executor.ts";
import { runAgent, type RunOptions, type RunResult } from "../core/loop.ts";
import { developerArtifacts, type ImportedBranch } from "../repo/branches.ts";
import { collectChanges, type ChangeSet, type DeveloperWorkspace } from "../repo/snapshot.ts";
import { skillInputs, skillsSection, type Skill } from "../skills/skills.ts";
import { collectOutputArtifacts } from "../workspace/outputs.ts";
import { materializeInputs, type InputReport, type WorkspaceInput } from "../workspace/inputs.ts";
import type { ManagedWorkspace } from "../workspace/workspace.ts";
import type { HostedRun, RunArtifact } from "./runs.ts";
import { randomUUID } from "node:crypto";

export type WorkerInputs = {
  readonly files: readonly WorkspaceInput[];
  readonly sections?: readonly InstructionSection[];
};

export type WorkspaceWorkerOptions<Context extends WorkspaceContext> = {
  readonly managed: ManagedWorkspace;
  readonly executor: CommandExecutor | (() => Promise<CommandExecutor>);
  readonly context: Context;
  readonly run: Omit<RunOptions<Context>, "agent" | "tools" | "context" | "allowedTools">;
  readonly agent?: BaseAgent;
  readonly toolOptions?: WorkspaceToolsOptions;
  readonly skills?: readonly Skill[];
  readonly skillsPath?: string;
  readInputs?(): WorkerInputs | Promise<WorkerInputs>;
  onInputs?(report: InputReport): void;
  instructions?(skills: InstructionSection | undefined, inputs: readonly InstructionSection[]): readonly string[];
  configureTools?(tools: ReturnType<typeof createWorkspaceTools<Context>>): Iterable<string> | void;
  persist?(result: RunResult): Promise<void>;
};

export type DeveloperWorkerOptions<Context extends WorkspaceContext> = WorkspaceWorkerOptions<Context> & {
  prepareRepository(executor: CommandExecutor, signal: AbortSignal): DeveloperWorkspace | Promise<DeveloperWorkspace>;
  collectChanges?(workspace: DeveloperWorkspace, signal: AbortSignal): Promise<ChangeSet>;
  importBranch(workspace: DeveloperWorkspace, series: string, runId: string, signal?: AbortSignal): Promise<ImportedBranch | null>;
};

type WorkerDelivery = {
  readonly inputCommit?: string;
  artifacts(signal: AbortSignal): Promise<RunArtifact[]>;
};

function managedRun<Context extends WorkspaceContext>(run: RunOptions<Context>, lifecycle: {
  inputCommit?: string;
  dispose(): Promise<void>;
  persist?(result: RunResult): Promise<void>;
  artifacts(signal: AbortSignal): Promise<RunArtifact[]>;
}): HostedRun {
  const controller = new AbortController();
  const signal = run.signal ? AbortSignal.any([controller.signal, run.signal]) : controller.signal;
  let result: RunResult | undefined;
  let finished = false;
  const events = (async function* () {
    result = yield* runAgent({ ...run, signal });
    return result;
  })();
  return {
    events,
    ...(lifecycle.inputCommit ? { inputCommit: lifecycle.inputCommit } : {}),
    async finish(finishSignal) {
      if (finished) return [];
      finished = true;
      try {
        controller.abort(new Error("run resources released"));
        await events.return(undefined as never);
        if (result) await lifecycle.persist?.(result);
        return await lifecycle.artifacts(finishSignal);
      } finally {
        await lifecycle.dispose();
      }
    },
  };
}

async function startWorker<Context extends WorkspaceContext>(
  options: WorkspaceWorkerOptions<Context>,
  defaultAgent: () => BaseAgent,
  prepareDelivery: (executor: CommandExecutor, tools: ReturnType<typeof createWorkspaceTools<Context>>) => WorkerDelivery | Promise<WorkerDelivery>,
): Promise<HostedRun> {
  const { managed, run, context } = options;
  try {
    run.signal?.throwIfAborted();
    const skills = options.skills ?? [];
    const inputs = await options.readInputs?.();
    const report = await materializeInputs(managed.workspace, [...(inputs?.files ?? []), ...skillInputs(skills)]);
    options.onInputs?.(report);
    const executor = typeof options.executor === "function" ? await options.executor() : options.executor;
    const tools = createWorkspaceTools<Context>(executor, options.toolOptions);
    const delivery = await prepareDelivery(executor, tools);
    const allowedTools = options.configureTools?.(tools) ?? tools.names();
    const section = skills.length ? skillsSection(skills, { workspacePath: options.skillsPath ?? "skills" }) : undefined;
    const attached = inputs?.sections ?? [];
    const instructions = options.instructions?.(section, attached) ?? [...(section ? [section] : []), ...attached].map(renderSection);
    const base = options.agent ?? defaultAgent();
    const agent = instructions.length ? extendAgent(base, { instructions }) : base;
    return managedRun({ ...run, agent, tools, allowedTools, context }, {
      ...delivery,
      dispose: () => managed.dispose(),
      persist: options.persist,
    });
  } catch (error) {
    await managed.dispose();
    throw error;
  }
}

export function startWorkspaceWorker<Context extends WorkspaceContext>(options: WorkspaceWorkerOptions<Context>): Promise<HostedRun> {
  return startWorker(options, () => new WorkspaceAgent(), () => ({ artifacts: () => collectOutputArtifacts(options.managed.workspace) }));
}

export async function startDeveloperWorker<Context extends WorkspaceContext>(options: DeveloperWorkerOptions<Context>): Promise<HostedRun> {
  const hosted = await startWorker(options, () => new DeveloperAgent(), async (executor, tools) => {
    const signal = options.run.signal ?? new AbortController().signal;
    const workspace = await options.prepareRepository(executor, signal);
    tools.register(createDelegateTool<Context>({
      agents: [new CodeExplorerAgent()], concurrencySafe: true, maxTurns: 40, defaultToolCalls: 100, timeoutMs: 30 * 60_000,
    }));
    return {
      inputCommit: workspace.inputCommit,
      async artifacts(finishSignal) {
        if (finishSignal.aborted) return [];
        const changes = options.collectChanges ? await options.collectChanges(workspace, finishSignal) : await collectChanges(workspace, executor, finishSignal);
        if (finishSignal.aborted) return [];
        return developerArtifacts(changes, workspace.baseCommit, (series) => options.importBranch(workspace, series, options.run.runId ?? randomUUID(), finishSignal), finishSignal);
      },
    };
  });
  return { ...hosted, finishSignal: options.run.signal };
}