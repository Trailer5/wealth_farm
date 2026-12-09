import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "../core/types.ts";
import type { ToolDefinition, ToolExecution } from "../tools/tool.ts";
import type { Workspace } from "../workspace/workspace.ts";

export const FILE_TOOL_NAMES = ["list_files", "read_file", "search_files", "write_file", "edit_file"] as const;

const MAX_READ_BYTES = 2 * 1024 * 1024;
const FILE_PAGE_CHARS = 20_000;
const FILE_PAGE_CONTENT_CHARS = FILE_PAGE_CHARS - 512;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);
const offsetProperty = { type: "integer", minimum: 0 } as const;

export type FileToolsOptions<TContext> = {
  // Maps trusted run context to the workspace the tools may touch.
  workspaceOf(context: TContext): Workspace | Promise<Workspace>;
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
    description: "List files and directories in the workspace. Symbolic links are not followed. Continue with the returned offset and keep the path and recursive setting.",
    effect: "read",
    concurrencySafe: true,
    maxResultChars: FILE_PAGE_CHARS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: pathProperty,
        recursive: { type: "boolean", description: "Include subdirectories (skips .git and node_modules)." },
        maxEntries: { type: "integer", minimum: 1, maximum: 1000 },
        offset: offsetProperty,
      },
    },
    async execute(input, execution) {
      const workspace = await workspaceFor(execution);
      const start = await workspace.resolve((input.path as string | undefined) ?? ".");
      const limit = (input.maxEntries as number | undefined) ?? 200;
      const offset = (input.offset as number | undefined) ?? 0;
      const lines: string[] = [];
      let seen = 0;
      let chars = 0;
      for await (const entry of walk(workspace, start, input.recursive === true, execution.signal)) {
        if (seen++ < offset) continue;
        const line = entry.kind === "file" ? `file ${entry.relative} (${entry.size} bytes)` : `${entry.kind} ${entry.relative}`;
        if (lines.length >= limit || chars + line.length + 1 > FILE_PAGE_CONTENT_CHARS) return { content: `${lines.join("\n")}\n[continue at offset ${offset + lines.length}]` };
        lines.push(line);
        chars += line.length + 1;
      }
      return { content: lines.length ? lines.join("\n") : "(empty)" };
    },
  };

  const readFile: ToolDefinition<TContext> = {
    name: "read_file",
    description: "Read a UTF-8 text file, including large files. Line numbers are not part of the file. Continue with the returned startLine and optional startColumn (one-based).",
    effect: "read",
    concurrencySafe: true,
    maxResultChars: FILE_PAGE_CHARS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: pathProperty,
        startLine: { type: "integer", minimum: 1 },
        startColumn: { type: "integer", minimum: 1 },
        maxLines: { type: "integer", minimum: 1, maximum: 2000 },
      },
    },
    async execute(input, execution) {
      const workspace = await workspaceFor(execution);
      const absolute = await workspace.resolve(input.path as string);
      const start = (input.startLine as number | undefined) ?? 1;
      const column = (input.startColumn as number | undefined) ?? 1;
      const count = (input.maxLines as number | undefined) ?? 400;
      const filename = workspace.toRelative(absolute);
      const selected: string[] = [];
      let lineNumber = 0;
      let last = start - 1;
      let chars = filename.length;
      let next = "";
      reading: for await (const lines of workspace.readTextLineChunks(absolute, execution.signal)) {
        if (lineNumber + lines.length < start) {
          lineNumber += lines.length;
          continue;
        }
        for (const line of lines) {
          lineNumber += 1;
          if (lineNumber < start) continue;
          const from = lineNumber === start ? column - 1 : 0;
          if (from > line.length) return { content: "Error: startColumn is past the end of the line.", isError: true };
          const prefix = `${lineNumber}| `;
          const room = FILE_PAGE_CONTENT_CHARS - chars - prefix.length - 1;
          if (selected.length >= count || (selected.length > 0 && line.length - from > room)) {
            next = `\n[continue at startLine ${lineNumber}]`;
            break reading;
          }
          let end = Math.min(line.length, from + room);
          if (/[\uD800-\uDBFF]/.test(line.charAt(end - 1)) && /[\uDC00-\uDFFF]/.test(line.charAt(end))) end += 1;
          const part = `${prefix}${line.slice(from, end)}`;
          selected.push(part);
          chars += part.length + 1;
          last = lineNumber;
          if (end < line.length) {
            next = `\n[continue at startLine ${lineNumber}, startColumn ${end + 1}]`;
            break reading;
          }
        }
      }
      const header = `${filename} (lines ${selected.length ? `${start}-${last}` : "none"}${next ? "" : ` of ${lineNumber}`})`;
      return { content: [header, ...selected].join("\n") + next };
    },
  };

  const searchFiles: ToolDefinition<TContext> = {
    name: "search_files",
    description: "Search UTF-8 files for a literal string. Skips binary files and does not follow symbolic links. Continue with the returned offset using the same query and path.",
    effect: "read",
    concurrencySafe: true,
    maxResultChars: FILE_PAGE_CHARS,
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
        offset: offsetProperty,
      },
    },
    async execute(input, execution) {
      const workspace = await workspaceFor(execution);
      const start = await workspace.resolve((input.path as string | undefined) ?? ".");
      const caseSensitive = input.caseSensitive === true;
      const query = caseSensitive ? (input.query as string) : (input.query as string).toLowerCase();
      const limit = (input.maxResults as number | undefined) ?? 100;
      const offset = (input.offset as number | undefined) ?? 0;
      const matches: string[] = [];
      let chars = 0;
      let seen = 0;
      for await (const entry of walk(workspace, start, true, execution.signal)) {
        if (entry.kind !== "file") continue;
        try {
          let lineNumber = 0;
          for await (const lines of workspace.readTextLineChunks(path.join(workspace.root, entry.relative), execution.signal)) {
            for (const line of lines) {
              lineNumber += 1;
              const hit = (caseSensitive ? line : line.toLowerCase()).indexOf(query);
              if (hit < 0 || seen++ < offset) continue;
              const from = Math.max(0, hit - 100);
              const match = `${entry.relative}:${lineNumber}: ${line.slice(from, from + 300)}${line.length > from + 300 ? "…" : ""}`;
              if (matches.length >= limit || chars + match.length + 1 > FILE_PAGE_CONTENT_CHARS) {
                return { content: `${matches.join("\n")}\n[continue at offset ${offset + matches.length}]` };
              }
              matches.push(match);
              chars += match.length + 1;
            }
          }
        } catch {
          execution.signal.throwIfAborted();
          continue;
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
      const workspace = await workspaceFor(execution);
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
      const workspace = await workspaceFor(execution);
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
