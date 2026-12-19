import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { chown, lstat, mkdir, open, readFile, readlink, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { FileOwner } from "./workspace.ts";

const execute = promisify(execFile);

export async function mountWorkspaceVolume(directory: string, bytes: number, created: boolean, owner?: FileOwner) {
  if (!Number.isSafeInteger(bytes) || bytes < 16 * 1024 ** 2 || bytes % 4096 !== 0) {
    throw new TypeError("Workspace volume must be at least 16 MiB and aligned to 4096 bytes");
  }
  if (await readlink("/proc/self/ns/mnt") === await readlink("/proc/1/ns/mnt") ||
      / shared:\d+ /.test(await readFile("/proc/self/mountinfo", "utf8"))) {
    throw new Error("Workspace volumes require a private mount namespace");
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw new Error("Untrusted workspace volume directory");
  const image = path.join(directory, "disk.ext4");
  const targetPath = path.join(directory, "data");
  const disk = await lstat(image).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!disk) {
    if (!created) throw new Error("Workspace has no bounded volume; start a new conversation or migrate it offline");
    const staging = `${image}.new`;
    await rm(staging, { force: true });
    const file = await open(staging, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try {
      await file.truncate(bytes);
    } finally {
      await file.close();
    }
    await execute("/usr/sbin/mkfs.ext4", ["-q", "-m", "0", staging]);
    await rename(staging, image);
  } else if (!disk.isFile() || disk.uid !== 0 || (disk.mode & 0o077) || disk.size !== bytes) {
    throw new Error("Invalid workspace volume ownership, permissions or size");
  }
  await mkdir(targetPath, { recursive: true, mode: 0o700 });
  const target = await lstat(targetPath);
  if (!target.isDirectory() || target.uid !== 0 || target.dev !== info.dev) throw new Error("Invalid workspace mountpoint");
  await execute("/usr/bin/mount", ["-n", "-t", "ext4", "-o", "loop,nodev,nosuid,discard", image, targetPath]);
  const unmount = async () => { await execute("/usr/bin/umount", ["-n", targetPath]); };
  try {
    const root = path.join(targetPath, "workspace");
    await mkdir(root, { recursive: true, mode: 0o755 });
    if (!(await lstat(root)).isDirectory()) throw new Error("Invalid volume workspace");
    if (owner) await chown(root, owner.uid, owner.gid);
    return { root, unmount, allocatedBytes: async () => (await lstat(image)).blocks * 512 };
  } catch (error) {
    await unmount();
    throw error;
  }
}