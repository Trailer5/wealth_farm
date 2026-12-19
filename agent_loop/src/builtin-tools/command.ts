import path from "node:path";
import type { CommandExecutor } from "../executors/executor.ts";
import type { ToolDefinition, ToolEffect } from "../tools/tool.ts";
import type { Workspace } from "../workspace/workspace.ts";

export const COMMAND_TOOL_NAME = "run_command";

export type CommandToolOptions<TContext> = {
  workspaceOf(context: TContext): Workspace | Promise<Workspace>;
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
      ...(options.executor.environmentNotes ?? [
        "Files written in the workspace persist for the session; everything outside the workspace and /tmp is read-only.",
        "Use /tmp only for the current run_command call; write files needed by later calls to the workspace.",
        "Background processes do not survive after the command returns.",
      ]),
      "For long stdout and stderr, set outputFile to a new file under the workspace root, then page it with read_file. The parent directory must already exist.",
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
        outputFile: { type: "string", minLength: 1, maxLength: 1024, description: "New workspace-relative file capturing both stdout and stderr." },
      },
    },
    async execute(input, execution) {
      const workspace = await options.workspaceOf(execution.context);
      execution.signal.throwIfAborted();
      const cwd = await workspace.resolve((input.cwd as string | undefined) ?? ".");
      const timeoutSeconds = (input.timeoutSeconds as number | undefined) ?? defaultTimeout;
      const command = input.command as string;
      const output = typeof input.outputFile === "string" ? workspace.toRelative(await workspace.resolve(input.outputFile)) : undefined;
      if (output === ".") return { content: "Error: outputFile must name a new file.", isError: true };
      const argv = output === undefined ? ["sh", "-c", command] : [
        "sh", "-c", 'set -C\nexec sh -c "$1" > "$2" 2>&1', "capture-output", command, path.posix.join(workspace.mountPath, output),
      ];
      const result = await options.executor.run(
        workspace,
        { argv, cwd, timeoutMs: timeoutSeconds * 1000, maxOutputBytes },
        execution.signal,
      );
      const status = result.timedOut ? `timed out after ${timeoutSeconds}s` : `exit code ${result.exitCode}`;
      const truncated = result.outputTruncated ? `\n[preview truncated at ${maxOutputBytes} bytes per stream; use outputFile for complete output on a subsequent invocation]` : "";
      const saved = output === undefined ? "" : `\n[output file: ${output}; use read_file]`;
      return {
        content: `${status} (${result.durationMs}ms)${section("stdout", result.stdout)}${section("stderr", result.stderr)}${truncated}${saved}`,
        isError: result.timedOut || result.exitCode !== 0,
      };
    },
  };
}
