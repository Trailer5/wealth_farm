import { constants } from "node:fs";
import { chown, copyFile, lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { WorkspacePathError, type Workspace } from "./workspace.ts";

// Files the host places into a workspace before a run: material to analyse, skills, attachments.
export type WorkspaceInput =
  | { readonly target: string; readonly text: string }
  | { readonly target: string; readonly file: string }
  | { readonly target: string; readonly directory: string };

export type InputLimits = { readonly maxTotalBytes?: number; readonly maxFiles?: number };

export type InputReport = { readonly files: number; readonly bytes: number; readonly skipped: readonly string[] };

export class InputLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputLimitError";
  }
}

// Inputs replace whatever is at their target, so a symlink planted in a reused workspace is removed, never followed.
export async function materializeInputs(workspace: Workspace, inputs: readonly WorkspaceInput[], limits: InputLimits = {}): Promise<InputReport> {
  const maxBytes = limits.maxTotalBytes ?? 1024 * 1024 * 1024;
  const maxFiles = limits.maxFiles ?? 10_000;
  let bytes = 0;
  let files = 0;
  const skipped: string[] = [];

  const place = async (target: string): Promise<string> => {
    const normalized = path.posix.normalize(target.replace(/\/+$/, ""));
    const name = path.posix.basename(normalized);
    if (name === "" || name === "." || name === "..") throw new WorkspacePathError("an input needs a file or folder name inside the workspace");
    // Only the parent is resolved: the final entry is removed as it is, so a planted symlink there is never followed.
    const parent = await workspace.resolve(path.posix.dirname(normalized));
    const absolute = path.join(parent, name);
    await rm(absolute, { recursive: true, force: true });
    await workspace.ensureDirectory(parent);
    return absolute;
  };
  const count = (size: number, label: string) => {
    files += 1;
    bytes += size;
    if (files > maxFiles) throw new InputLimitError(`inputs exceed ${maxFiles} files`);
    if (bytes > maxBytes) throw new InputLimitError(`inputs exceed ${maxBytes} bytes at ${label}`);
  };
  const copyRegular = async (source: string, destination: string) => {
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    if (workspace.owner) await chown(destination, workspace.owner.uid, workspace.owner.gid);
  };

  for (const input of inputs) {
    if ("text" in input) {
      const destination = await place(input.target);
      count(Buffer.byteLength(input.text), input.target);
      await workspace.writeText(destination, input.text);
      continue;
    }
    if ("file" in input) {
      const info = await lstat(input.file);
      if (!info.isFile()) throw new InputLimitError(`${input.file} is not a regular file`);
      const destination = await place(input.target);
      count(info.size, input.target);
      await copyRegular(input.file, destination);
      continue;
    }
    const root = input.directory;
    if (!(await lstat(root)).isDirectory()) throw new InputLimitError(`${root} is not a directory`);
    const destinationRoot = await place(input.target);
    await workspace.ensureDirectory(destinationRoot);
    const pending = [""];
    while (pending.length > 0) {
      const relative = pending.shift() as string;
      for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
        const childRelative = path.join(relative, entry.name);
        const destination = path.join(destinationRoot, childRelative);
        if (entry.isDirectory()) {
          await workspace.ensureDirectory(destination);
          pending.push(childRelative);
        } else if (entry.isFile()) {
          count((await lstat(path.join(root, childRelative))).size, path.posix.join(input.target, childRelative));
          await copyRegular(path.join(root, childRelative), destination);
        } else {
          skipped.push(path.posix.join(input.target, childRelative.split(path.sep).join("/")));
        }
      }
    }
  }
  return { files, bytes, skipped };
}
