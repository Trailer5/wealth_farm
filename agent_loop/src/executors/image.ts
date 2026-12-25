import { execFile } from "node:child_process";
import { chown, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { mountWorkspaceVolume } from "../workspace/volume.ts";
import type { FileOwner } from "../workspace/workspace.ts";
import { validateEnv } from "./executor.ts";

const execute = promisify(execFile);

export async function mountImage(image: string, bundle: string, bytes: number, owner: FileOwner) {
  const directory = path.resolve(image);
  const lower = path.join(directory, "bundle/rootfs");
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o077) || /[,:\\\n]/.test(lower) ||
      await realpath(lower) !== lower || directory.startsWith(path.dirname(bundle) + "/")) {
    throw new Error("Untrusted OCI image directory");
  }
  const base = await lstat(lower);
  if (!base.isDirectory() || base.uid !== owner.uid || base.gid !== owner.gid) throw new Error("OCI image owner mismatch");
  const { process: imageProcess } = JSON.parse(await readFile(path.join(directory, "bundle/config.json"), "utf8"));
  const entries: unknown = imageProcess.env ?? [];
  if (!Array.isArray(entries)) throw new Error("Invalid OCI image environment");
  const env = Object.fromEntries(entries.map(entry => {
    if (typeof entry !== "string") throw new Error("Invalid OCI image environment");
    const split = entry.indexOf("=");
    if (split < 1) throw new Error("Invalid OCI image environment");
    return [entry.slice(0, split), entry.slice(split + 1)];
  }));
  validateEnv(env);
  const volume = await mountWorkspaceVolume(bundle, bytes, true);
  const root = path.join(bundle, "rootfs");
  const upper = path.join(volume.root, "upper");
  const work = path.join(volume.root, "work");
  try {
    await mkdir(root);
    await mkdir(upper);
    await chown(upper, owner.uid, owner.gid);
    await mkdir(work);
    await execute("/usr/bin/mount", ["-n", "-t", "overlay", "overlay", "-o",
      `nodev,nosuid,lowerdir=${lower},upperdir=${upper},workdir=${work}`, root]);
  } catch (error) {
    await volume.unmount();
    throw error;
  }
  return {
    root, env,
    async unmount() {
      await execute("/usr/bin/umount", ["-n", root]);
      await volume.unmount();
    },
  };
}