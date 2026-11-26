import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import type { RunArtifact } from "../host/runs.ts";
import type { Workspace } from "./workspace.ts";

export const OUTPUT_DIRECTORY = "output";

export type OutputLimits = { readonly maxFiles?: number; readonly maxFileBytes?: number };

// Text files the agent left under output/ are returned to the caller; symlinks, binaries and oversized files are skipped.
export async function collectOutputArtifacts(workspace: Workspace, limits: OutputLimits = {}): Promise<RunArtifact[]> {
  const maxFiles = limits.maxFiles ?? 10;
  const maxFileBytes = limits.maxFileBytes ?? 256 * 1024;
  const root = path.join(workspace.root, OUTPUT_DIRECTORY);
  const info = await lstat(root).catch(() => null);
  if (!info?.isDirectory()) return [];
  const artifacts: RunArtifact[] = [];
  const pending = [root];
  while (pending.length > 0 && artifacts.length < maxFiles) {
    const directory = pending.shift() as string;
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (artifacts.length >= maxFiles) break;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(absolute);
        continue;
      }
      if (!entry.isFile()) continue;
      let content: string;
      try {
        content = await workspace.readText(await workspace.resolve(workspace.toRelative(absolute)), maxFileBytes);
      } catch {
        continue;
      }
      const name = path.relative(root, absolute).split(path.sep).join("/");
      artifacts.push({ name, mediaType: "text/plain", summary: `${content.length} characters`, content, truncated: false });
    }
  }
  return artifacts;
}
