import type { CommandExecutor } from "../executors/executor.ts";
import { ToolRegistry } from "../tools/registry.ts";
import type { Workspace } from "../workspace/workspace.ts";
import { createCommandTool, type CommandToolOptions } from "./command.ts";
import { createFileTools } from "./files.ts";

export type WorkspaceContext = { readonly workspace: Workspace };

export type WorkspaceToolsOptions = Pick<CommandToolOptions<unknown>, "effect" | "environmentNotes" | "defaultTimeoutSeconds" | "maxTimeoutSeconds">;

// File tools plus run_command, all operating on the run's workspace.
export function createWorkspaceTools<TContext extends WorkspaceContext>(executor: CommandExecutor, options: WorkspaceToolsOptions = {}): ToolRegistry<TContext> {
  const registry = new ToolRegistry<TContext>();
  const workspaceOf = (context: TContext) => context.workspace;
  for (const tool of createFileTools<TContext>({ workspaceOf })) {
    registry.register(executor.withWorkspaceFiles ? {
      ...tool,
      execute(input, execution) {
        return executor.withWorkspaceFiles!(execution.context.workspace, async () => {
          execution.signal.throwIfAborted();
          return tool.execute(input, execution);
        });
      },
    } : tool);
  }
  registry.register(createCommandTool<TContext>({ workspaceOf, executor, effect: "write", ...options }));
  return registry;
}
