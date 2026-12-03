import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "../core/types.ts";
import type { ToolDefinition, ToolExecution } from "../tools/tool.ts";
import type { Workspace } from "../workspace/workspace.ts";

export const FILE_TOOL_NAMES = ["list_files", "read_file", "search_files", "write_file", "edit_file"] as const;

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

export type FileToolsOptions<TContext> = {
  // Maps trusted run context to the workspace the tools may touch.
  workspaceOf(context: TContext): Workspace;
};

type Entry = { readonly relative: string; readonly kind: "dir" | "file" | "link" | "other"; readonly size: number };

async function* walk(workspace: Workspace, start: string, recursive: boolean, signal: AbortSignal): AsyncGenerator<Entry> {
  const pending = [start];
  while (pending.length > 0) {
    if (signal.aborted) return;
    const directory = pending.shift() as string;
    const children = await readdir(directory, { withFileTypes: true });
    children.sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      const absolute = path.join(directory, child.name);
      const relative = workspace.toRelative(absolute);
      if (child.isSymbolicLink()) yield { relative, kind: "link", size: 0 };
      else if (child.isDirectory()) {
        yield { relative, kind: "dir", size: 0 };
        if (recursive && !SKIPPED_DIRECTORIES.has(child.name)) pending.push(absolute);
      } else if (child.isFile()) yield { relative, kind: "file", size: (await lstat(absolute)).size };
      else yield { relative, kind: "other", size: 0 };
    }
  }
}

function countOccurrences(text: string, search: string): number {
  let count = 0;
  for (let index = text.indexOf(search); index !== -1; index = text.indexOf(search, index + search.length)) count += 1;
  return count;
}

export function createFileTools<TContext>(options: FileToolsOptions<TContext>): ToolDefinition<TContext>[] {
  const workspaceFor = (execution: ToolExecution<TContext>) => options.workspaceOf(execution.context);
  const pathProperty = { type: "string", maxLength: 1024, description: "Path relative to the workspace root." } as const;

  const listFiles: ToolDefinition<TContext> = {
    name: "list_files",
    description: "List files and directories in the workspace. Symbolic links are reported but not followed.",
    effect: "read",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: pathProperty,
        recursive: { type: "boolean", description: "Include subdirectories (skips .git and node_modules)." },
        maxEntries: { type: "integer", minimum: 1, maximum: 1000 },
      },
    },
    async execute(input, execution) {
      const workspace = workspaceFor(execution);
      const start = await workspace.resolve((input.path as string | undefined) ?? ".");
      const limit = (input.maxEntries as number | undefined) ?? 200;
      const lines: string[] = [];
      let truncated = false;
      for await (const entry of walk(workspace, start, input.recursive === true, execution.signal)) {
        if (lines.length >= limit) {
          truncated = true;
          break;
        }
        lines.push(entry.kind === "file" ? `file ${entry.relative} (${entry.size} bytes)` : `${entry.kind} ${entry.relative}`);
      }
      if (lines.length === 0) return { content: "(empty)" };
      return { content: `${lines.join("\n")}${truncated ? `\n[listing truncated at ${limit} entries]` : ""}` };
    },
  };

  const readFile: ToolDefinition<TContext> = {
    name: "read_file",
    description: "Read a UTF-8 text file. Output lines are prefixed with their line numbers, which are not part of the file.",
    effect: "read",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: pathProperty,
        startLine: { type: "integer", minimum: 1 },
        maxLines: { type: "integer", minimum: 1, maximum: 2000 },
      },
    },
    async execute(input, execution) {
      const workspace = workspaceFor(execution);
      const absolute = await workspace.resolve(input.path as string);
      const lines = (await workspace.readText(absolute, MAX_READ_BYTES)).split("\n");
      const start = (input.startLine as number | undefined) ?? 1;
      const count = (input.maxLines as number | undefined) ?? 400;
      const selected = lines.slice(start - 1, start - 1 + count);
      const end = start + selected.length - 1;
      const header = `${workspace.toRelative(absolute)} (lines ${selected.length ? `${start}-${end}` : "none"} of ${lines.length})`;
      const width = String(Math.max(end, 1)).length;
      return { content: [header, ...selected.map((line, index) => `${String(start + index).padStart(width)}| ${line}`)].join("\n") };
    },
  };

  const searchFiles: ToolDefinition<TContext> = {
    name: "search_files",
    description: "Search text files for a literal string (not a regular expression). Skips binary and large files.",
    effect: "read",
    concurrencySafe: true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200 },
        path: {
          ...pathProperty,
          description: "Directory path relative to the workspace root (not a file). Omit to search the workspace root. To read a single file, use read_file.",
        },
        caseSensitive: { type: "boolean" },
        maxResults: { type: "integer", minimum: 1, maximum: 500 },
      },
    },
    async execute(input, execution) {
      const workspace = workspaceFor(execution);
      const start = await workspace.resolve((input.path as string | undefined) ?? ".");
      const caseSensitive = input.caseSensitive === true;
      const query = caseSensitive ? (input.query as string) : (input.query as string).toLowerCase();
      const limit = (input.maxResults as number | undefined) ?? 100;
      const matches: string[] = [];
      for await (const entry of walk(workspace, start, true, execution.signal)) {
        if (entry.kind !== "file" || entry.size > MAX_SEARCH_FILE_BYTES) continue;
        let text: string;
        try {
          text = await workspace.readText(path.join(workspace.root, entry.relative), MAX_SEARCH_FILE_BYTES);
        } catch {
          continue;
        }
        const lines = text.split("\n");
        for (const [index, line] of lines.entries()) {
          if (!(caseSensitive ? line : line.toLowerCase()).includes(query)) continue;
          matches.push(`${entry.relative}:${index + 1}: ${line.length > 300 ? `${line.slice(0, 300)}…` : line}`);
          if (matches.length >= limit) return { content: `${matches.join("\n")}\n[results truncated at ${limit} matches]` };
        }
      }
      return { content: matches.length ? matches.join("\n") : "No matches." };
    },
  };

  const writeFile: ToolDefinition<TContext> = {
    name: "write_file",
    description: "Create or overwrite a UTF-8 text file. Parent directories are created as needed.",
    effect: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: { path: pathProperty, content: { type: "string", maxLength: 1_000_000 } },
    },
    async execute(input, execution) {
      const workspace = workspaceFor(execution);
      const absolute = await workspace.resolve(input.path as string);
      if (absolute === workspace.root) return { content: "Error: path must name a file.", isError: true };
      await workspace.writeText(absolute, input.content as string);
      return { content: `Wrote ${(input.content as string).length} characters to ${workspace.toRelative(absolute)}.` };
    },
  };

  const editFile: ToolDefinition<TContext> = {
    name: "edit_file",
    description: "Replace an exact text fragment in a file. Fails unless oldText matches exactly once, or replaceAll is true.",
    effect: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "oldText", "newText"],
      properties: {
        path: pathProperty,
        oldText: { type: "string", minLength: 1, maxLength: 200_000 },
        newText: { type: "string", maxLength: 200_000 },
        replaceAll: { type: "boolean" },
      },
    },
    async execute(input: JsonObject, execution) {
      const workspace = workspaceFor(execution);
      const absolute = await workspace.resolve(input.path as string);
      const original = await workspace.readText(absolute, MAX_READ_BYTES);
      const oldText = input.oldText as string;
      const occurrences = countOccurrences(original, oldText);
      if (occurrences === 0) return { content: "Error: oldText was not found; read the file again and copy the exact text.", isError: true };
      if (occurrences > 1 && input.replaceAll !== true) {
        return { content: `Error: oldText occurs ${occurrences} times; add surrounding context or set replaceAll.`, isError: true };
      }
      await workspace.writeText(absolute, original.split(oldText).join(input.newText as string));
      return { content: `Replaced ${occurrences} occurrence(s) in ${workspace.toRelative(absolute)}.` };
    },
  };

  return [listFiles, readFile, searchFiles, writeFile, editFile];
}
