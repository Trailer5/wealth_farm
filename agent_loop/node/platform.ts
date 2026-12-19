import { mkdtemp, realpath, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { OciExecutor, WorkspaceManager } from "../src/index.ts";
import { sandboxOptions, type HostConfig } from "./config.ts";

export type HostCheck = { readonly name: string; readonly ok: boolean; readonly detail: string };

export function platformChecks(host: { platform: string; node: string; uid: number | undefined }): HostCheck[] {
  const [major, minor] = host.node.split(".").map(Number);
  return [
    { name: "platform", ok: host.platform === "linux", detail: "The host requires Linux." },
    { name: "node", ok: major! > 22 || (major === 22 && minor! >= 6), detail: "Node.js 22.6 or newer is required inside Linux." },
    { name: "owner", ok: host.uid === 0, detail: "The trusted host requires Linux root; sandbox commands use a non-root host identity." },
  ];
}

export async function checkDataDirectory(directory: string): Promise<void> {
  let existing = path.resolve(directory);
  for (;;) {
    try {
      const resolved = await realpath(existing);
      const info = await statfs(resolved);
      if (/^\/mnt\/[a-z](?:\/|$)/i.test(resolved) || [0x01021997, 0x5346544e].includes(info.type)) {
        throw new TypeError("dataDir must resolve to a local Linux filesystem");
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existing === path.dirname(existing)) throw error;
      existing = path.dirname(existing);
    }
  }
}

export function localExecutor(config?: HostConfig): OciExecutor {
  return new OciExecutor({ ...sandboxOptions(config), profile: "light" });
}

export async function diagnoseHost(config: HostConfig | undefined, signal: AbortSignal): Promise<{ ok: boolean; checks: HostCheck[] }> {
  const checks = platformChecks({ platform: process.platform, node: process.versions.node, uid: process.getuid?.() });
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
      checks.push({ name: "sandbox", ok: result.exitCode === 0 && result.stdout === "sandbox-ok", detail: result.exitCode === 0 && result.stdout === "sandbox-ok" ? "OCI Light: unprivileged, writable workspace, host files hidden, direct network denied." : `Sandbox probe failed: ${result.stderr.trim() || "check runc, cgroups, python3 and Linux permissions"}` });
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