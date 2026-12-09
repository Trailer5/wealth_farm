import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import type { RunArtifact } from "../host/runs.ts";
import type { Workspace } from "./workspace.ts";

export const OUTPUT_DIRECTORY = "output";

export type OutputLimits = {
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly persistDirectory?: string;
  readonly signal?: AbortSignal;
};

async function persistOutput(workspace: Workspace, source: string, directory: string, signal?: AbortSignal): Promise<string> {
  const file = `${randomUUID()}.txt`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await workspace.copyTextFile(source, path.join(directory, file), signal);
  return file;
}

export async function collectOutputArtifacts(workspace: Workspace, limits: OutputLimits = {}): Promise<RunArtifact[]> {
  const maxFiles = limits.maxFiles ?? 10;
  const maxFileBytes = limits.maxFileBytes ?? 256 * 1024;
  const root = path.join(workspace.root, OUTPUT_DIRECTORY);
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory()) return [];
  const artifacts: RunArtifact[] = [];
  const pending = [root];
  let omitted: string | undefined;
  let unsaved = 0;
  collecting: while (pending.length > 0) {
    const directory = pending.shift() as string;
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      limits.signal?.throwIfAborted();
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      const name = path.relative(root, absolute).split(path.sep).join("/");
      const storedOnly = artifacts.length >= maxFiles;
      if (storedOnly && !limits.persistDirectory) {
        omitted = name;
        break collecting;
      }
      try {
        const source = await workspace.resolve(workspace.toRelative(absolute));
        if (storedOnly && limits.persistDirectory) {
          const storedFile = await persistOutput(workspace, source, limits.persistDirectory, limits.signal);
          artifacts.push({ name, mediaType: "text/plain", summary: "Full text saved for paginated reads; no inline preview", content: "", truncated: true, storedFile });
          continue;
        }
        const { content, truncated } = await workspace.readTextPreview(source, maxFileBytes);
        let summary = truncated ? `Preview of output/${name}; full file exceeds the inline export budget` : `${content.length} characters`;
        let storedFile: string | undefined;
        if (truncated && limits.persistDirectory) {
          try {
            storedFile = await persistOutput(workspace, source, limits.persistDirectory, limits.signal);
            summary = `Preview of output/${name}; the full file was saved for paginated reads`;
          } catch {
            limits.signal?.throwIfAborted();
            summary += "; the original could not be saved as text";
          }
        }
        artifacts.push({ name, mediaType: "text/plain", summary, content, truncated, ...(storedFile ? { storedFile } : {}) });
      } catch {
        limits.signal?.throwIfAborted();
        unsaved += 1;
        continue;
      }
    }
  }
  const last = artifacts.at(-1);
  if (last && omitted !== undefined) artifacts[artifacts.length - 1] = { ...last, summary: `${last.summary}. Additional output files were not exported after ${maxFiles} files (starting at ${omitted}).` };
  if (unsaved > 0) {
    const notice = `${unsaved} output ${unsaved === 1 ? "file could" : "files could"} not be saved as UTF-8 text.`;
    if (last) artifacts[artifacts.length - 1] = { ...artifacts.at(-1)!, summary: `${artifacts.at(-1)!.summary}. ${notice}` };
    else artifacts.push({ name: "output-export-status.txt", mediaType: "text/plain", summary: notice, content: notice, truncated: false });
  }
  return artifacts;
}
