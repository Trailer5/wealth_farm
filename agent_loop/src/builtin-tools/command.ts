import type { CommandExecutor } from "../executors/executor.ts";
import type { ToolDefinition, ToolEffect } from "../tools/tool.ts";
import type { Workspace } from "../workspace/workspace.ts";

export const COMMAND_TOOL_NAME = "run_command";

export type CommandToolOptions<TContext> = {
  workspaceOf(context: TContext): Workspace;
  readonly executor: CommandExecutor;
  readonly defaultTimeoutSeconds?: number;
  readonly maxTimeoutSeconds?: number;
  readonly maxOutputBytes?: number;
  // "write" when the sandbox has no network; use "external" when commands can reach other systems.
  readonly effect?: ToolEffect;
  // Extra sentences for the description, e.g. what the sandbox can reach.
  readonly environmentNotes?: readonly string[];
};

function section(label: string, text: string): string {
  return text === "" ? "" : `\n--- ${label} ---\n${text.replace(/\s+$/, "")}`;
}

export function createCommandTool<TContext>(options: CommandToolOptions<TContext>): ToolDefinition<TContext> {
  const maxTimeout = options.maxTimeoutSeconds ?? 1800;
  const defaultTimeout = Math.min(options.defaultTimeoutSeconds ?? 120, maxTimeout);
  const maxOutputBytes = options.maxOutputBytes ?? 64 * 1024;

  return {
    name: COMMAND_TOOL_NAME,
    description: [
      "Run a shell command with sh -c in an isolated sandbox whose working directory is the workspace.",
      "Files written in the workspace persist for the session; everything outside the workspace and /tmp is read-only.",
      "Use /tmp only for the current run_command call; write files needed by later calls to the workspace.",
      "Background processes do not survive after the command returns.",
      ...(options.environmentNotes ?? []),
    ].join(" "),
    effect: options.effect ?? "write",
    // Leaves room for the executor to report its own timeout before the loop's hard limit.
    timeoutMs: (maxTimeout + 30) * 1000,
    maxResultChars: maxOutputBytes * 2 + 1000,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1, maxLength: 20_000 },
        cwd: { type: "string", maxLength: 1024, description: "Working directory relative to the workspace root." },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: maxTimeout },
      },
    },
    async execute(input, execution) {
      const workspace = options.workspaceOf(execution.context);
      const cwd = await workspace.resolve((input.cwd as string | undefined) ?? ".");
      const timeoutSeconds = (input.timeoutSeconds as number | undefined) ?? defaultTimeout;
      const result = await options.executor.run(
        workspace,
        { argv: ["sh", "-c", input.command as string], cwd, timeoutMs: timeoutSeconds * 1000, maxOutputBytes },
        execution.signal,
      );
      const status = result.timedOut ? `timed out after ${timeoutSeconds}s` : `exit code ${result.exitCode}`;
      const truncated = result.outputTruncated ? `\n[output truncated at ${maxOutputBytes} bytes per stream]` : "";
      return {
        content: `${status} (${result.durationMs}ms)${section("stdout", result.stdout)}${section("stderr", result.stderr)}${truncated}`,
        isError: result.timedOut || result.exitCode !== 0,
      };
    },
  };
}
