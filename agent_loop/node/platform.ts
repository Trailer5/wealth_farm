import { mkdtemp, realpath, rm, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BubblewrapExecutor, WorkspaceManager } from "../src/index.ts";
import { sandboxOptions, type HostConfig } from "./config.ts";

export type HostCheck = { readonly name: string; readonly ok: boolean; readonly detail: string };

export function platformChecks(host: { platform: string; release: string; node: string; uid: number | undefined }, requireWsl2: boolean): HostCheck[] {
  const [major, minor] = host.node.split(".").map(Number);
  const wsl2 = /microsoft.*wsl2/i.test(host.release);
  const wsl1 = /microsoft/i.test(host.release) && !wsl2;
  return [
    { name: "platform", ok: host.platform === "linux", detail: "The entire host must run inside WSL2 or native Linux, not Windows Node." },
    { name: "node", ok: major! > 22 || (major === 22 && minor! >= 6), detail: "Node.js 22.6 or newer is required inside Linux." },
    { name: "wsl2", ok: !wsl1 && (!requireWsl2 || wsl2), detail: wsl2 ? "WSL2 kernel detected." : requireWsl2 || wsl1 ? "A WSL2 kernel is required; WSL1 is not supported." : "Native Linux kernel detected." },
    { name: "owner", ok: host.uid === 0, detail: "The trusted host must run as Linux root; sandbox commands run as an unprivileged user." },
  ];
}

export async function checkDataDirectory(directory: string): Promise<void> {
  let existing = path.resolve(directory);
  for (;;) {
    try {
      const resolved = await realpath(existing);
      const info = await statfs(resolved);
      if (/^\/mnt\/[a-z](?:\/|$)/i.test(resolved) || [0x01021997, 0x5346544e].includes(info.type)) {
        throw new TypeError("dataDir must be on the Linux filesystem, not a Windows/DrvFS mount or a symlink to one");
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existing === path.dirname(existing)) throw error;
      existing = path.dirname(existing);
    }
  }
}

export function localExecutor(config?: HostConfig): BubblewrapExecutor {
  return new BubblewrapExecutor({ ...sandboxOptions(config), homeInWorkspace: true });
}

export async function diagnoseHost(config: HostConfig | undefined, requireWsl2: boolean, signal: AbortSignal): Promise<{ ok: boolean; checks: HostCheck[] }> {
  const checks = platformChecks({ platform: process.platform, release: os.release(), node: process.versions.node, uid: process.getuid?.() }, requireWsl2);
  if (checks.some((check) => !check.ok)) return { ok: false, checks };
  if (config) {
    try {
      await checkDataDirectory(config.dataDir);
      checks.push({ name: "storage", ok: true, detail: "State resolves to a Linux filesystem." });
    } catch (error) {
      checks.push({ name: "storage", ok: false, detail: (error as Error).message });
      return { ok: false, checks };
    }
  }
  const base = await mkdtemp("/var/tmp/agent-loop-doctor-");
  try {
    const { user } = sandboxOptions(config);
    const managed = await new WorkspaceManager({ root: base, owner: user }).create("probe");
    try {
      const result = await localExecutor(config).run(managed.workspace, {
        argv: ["sh", "-c", 'test "$(id -u)" = "$1" && test "$(id -g)" = "$2" && test ! -e /mnt/c && test ! -e /etc/shadow && touch probe && python3 -c \'import socket; s=socket.socket(); assert s.connect_ex(("1.1.1.1", 80)) != 0\' && printf sandbox-ok', "probe", String(user.uid), String(user.gid)],
        cwd: managed.workspace.root,
        timeoutMs: 10_000,
        maxOutputBytes: 4096,
      }, signal);
      checks.push({ name: "sandbox", ok: result.exitCode === 0 && result.stdout === "sandbox-ok", detail: result.exitCode === 0 && result.stdout === "sandbox-ok" ? "systemd + bubblewrap: unprivileged, writable workspace, host files hidden, direct network denied." : `Sandbox probe failed: ${result.stderr.trim() || "check systemd, bubblewrap, python3 and Linux permissions"}` });
    } finally {
      await managed.dispose();
    }
  } catch (error) {
    if (signal.aborted) throw error;
    checks.push({ name: "sandbox", ok: false, detail: (error as Error).message });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  return { ok: checks.every((check) => check.ok), checks };
}