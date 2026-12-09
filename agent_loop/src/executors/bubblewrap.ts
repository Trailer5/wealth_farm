import { existsSync, lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import { isOrphanName, ownedName } from "../core/ownership.ts";
import { egressEnv, egressForwarderSource, SANDBOX_EGRESS_FORWARDER, SANDBOX_EGRESS_SOCKET, withEgressForwarder, type SandboxEgress } from "../network/sandbox-network.ts";
import type { FileOwner, Workspace } from "../workspace/workspace.ts";
import {
  ensureWorkspaceHome,
  runProcess,
  runSupervised,
  sandboxWorkdir,
  validateEnv,
  workspaceHomeEnv,
  type CommandExecutor,
  type CommandRequest,
  type CommandResult,
} from "./executor.ts";

export type ReadOnlyBind = { readonly source: string; readonly target?: string };

export type BubblewrapExecutorOptions = {
  readonly bwrapBinary?: string;
  readonly systemdRunBinary?: string;
  readonly systemctlBinary?: string;
  readonly user?: FileOwner;
  readonly memoryMb?: number;
  readonly tasksMax?: number;
  readonly cpuQuotaPercent?: number;
  readonly tmpfsMb?: number;
  // Largest single file a command may write; total workspace usage is not limited here.
  readonly maxFileMb?: number;
  // Host directories the sandbox may read; never bind a tree that contains credentials.
  readonly readOnlyBinds?: readonly ReadOnlyBind[];
  // Network through the host egress proxy; without it the sandbox has no network at all.
  readonly egress?: SandboxEgress;
  // HOME, user-level package installs and caches inside the workspace instead of a throwaway /tmp.
  readonly homeInWorkspace?: boolean;
  // Set for every command, such as where bound tools live.
  readonly env?: Readonly<Record<string, string>>;
};

export const BWRAP_SANDBOX_PREFIX = "agent-loop-bwrap";
export const DEFAULT_SANDBOX_USER: FileOwner = Object.freeze({ uid: 65534, gid: 65534 });

// Minimal /etc subset: alternatives provides symlinked tools such as awk, fonts lets browsers render text, the rest is runtime plumbing.
const ETC_ALLOWLIST = ["/etc/alternatives", "/etc/fonts", "/etc/ld.so.cache", "/etc/localtime", "/etc/ssl/certs"];
const ROOT_LINKS = ["bin", "sbin", "lib", "lib64", "lib32", "libx32"];
const FORBIDDEN_BIND_SOURCES = ["/", "/etc", "/root", "/home", "/proc", "/sys", "/dev", "/var", "/run"];

function rootLayoutArgs(): string[] {
  const args: string[] = [];
  for (const name of ROOT_LINKS) {
    const hostPath = `/${name}`;
    if (!existsSync(hostPath)) continue;
    if (lstatSync(hostPath).isSymbolicLink()) args.push("--symlink", readlinkSync(hostPath), hostPath);
    else args.push("--ro-bind", hostPath, hostPath);
  }
  return args;
}

export class BubblewrapExecutor implements CommandExecutor {
  readonly name = "bubblewrap";
  readonly #options: Required<Omit<BubblewrapExecutorOptions, "egress">> & { egress?: SandboxEgress };
  readonly #layout: string[];

  constructor(options: BubblewrapExecutorOptions = {}) {
    this.#options = {
      bwrapBinary: "bwrap",
      systemdRunBinary: "systemd-run",
      systemctlBinary: "systemctl",
      user: DEFAULT_SANDBOX_USER,
      memoryMb: 4096,
      tasksMax: 1024,
      cpuQuotaPercent: 200,
      tmpfsMb: 1024,
      maxFileMb: 2048,
      readOnlyBinds: [],
      homeInWorkspace: false,
      env: {},
      ...options,
    };
    for (const key of ["memoryMb", "tasksMax", "cpuQuotaPercent", "tmpfsMb", "maxFileMb"] as const) {
      if (!(Number.isInteger(this.#options[key]) && this.#options[key] > 0)) throw new TypeError(`${key} must be a positive integer`);
    }
    const { uid, gid } = this.#options.user;
    if (!(Number.isInteger(uid) && uid > 0 && Number.isInteger(gid) && gid > 0)) throw new TypeError("sandbox user must not be root");
    for (const bind of this.#options.readOnlyBinds) {
      const source = path.resolve(bind.source);
      if (!path.isAbsolute(bind.source) || FORBIDDEN_BIND_SOURCES.includes(source)) {
        throw new TypeError(`read-only bind source is not allowed: ${bind.source}`);
      }
      if (bind.target !== undefined && !path.posix.isAbsolute(bind.target)) throw new TypeError("read-only bind target must be absolute");
    }
    this.#layout = rootLayoutArgs();
  }

  buildArgs(workspace: Workspace, request: CommandRequest, unitName: string): string[] {
    const options = this.#options;
    const maxFileBytes = options.maxFileMb * 1024 * 1024;
    const scope = [
      "--scope",
      "--quiet",
      "--collect",
      `--unit=${unitName}`,
      "-p",
      `MemoryMax=${options.memoryMb}M`,
      "-p",
      "MemorySwapMax=0",
      "-p",
      `TasksMax=${options.tasksMax}`,
      "-p",
      `CPUQuota=${options.cpuQuotaPercent}%`,
      "--",
    ];
    const sandbox = [
      options.bwrapBinary,
      "--unshare-pid",
      "--unshare-net",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-cgroup",
      "--hostname",
      "sandbox",
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/usr",
      "/usr",
      ...this.#layout,
    ];
    // bwrap creates missing parents as 0700 root, which the unprivileged command could not traverse.
    const parents = new Set<string>();
    const egressTargets = options.egress ? [SANDBOX_EGRESS_SOCKET, SANDBOX_EGRESS_FORWARDER] : [];
    const targets = [...ETC_ALLOWLIST, ...options.readOnlyBinds.map((bind) => bind.target ?? bind.source), ...egressTargets, workspace.mountPath];
    for (const target of targets) {
      for (let parent = path.posix.dirname(target); parent !== "/" && !parents.has(parent); parent = path.posix.dirname(parent)) {
        parents.add(parent);
      }
    }
    for (const parent of [...parents].sort((a, b) => a.length - b.length)) sandbox.push("--perms", "0755", "--dir", parent);
    for (const entry of ETC_ALLOWLIST) sandbox.push("--ro-bind-try", entry, entry);
    for (const bind of options.readOnlyBinds) sandbox.push("--ro-bind", bind.source, bind.target ?? bind.source);
    if (options.egress) {
      sandbox.push("--bind", options.egress.socketPath, SANDBOX_EGRESS_SOCKET, "--ro-bind", egressForwarderSource(), SANDBOX_EGRESS_FORWARDER);
      // Names are resolved by the proxy; the sandbox only needs /etc/hosts for localhost.
      sandbox.push("--ro-bind-try", "/etc/hosts", "/etc/hosts");
    }
    const basePath = "/usr/local/bin:/usr/bin:/bin";
    const env: Record<string, string> = {
      PATH: basePath,
      HOME: "/tmp",
      LANG: "C.UTF-8",
      ...(options.homeInWorkspace ? workspaceHomeEnv(workspace, basePath) : {}),
      ...Object.fromEntries(validateEnv(options.env)),
      ...(options.egress ? egressEnv() : {}),
    };
    sandbox.push(
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--perms",
      "1777",
      "--size",
      String(options.tmpfsMb * 1024 * 1024),
      "--tmpfs",
      "/tmp",
      "--bind",
      workspace.root,
      workspace.mountPath,
      "--chdir",
      sandboxWorkdir(workspace, request.cwd),
      "--clearenv",
    );
    for (const [key, value] of Object.entries(env)) sandbox.push("--setenv", key, value);
    for (const [key, value] of validateEnv(request.env)) sandbox.push("--setenv", key, value);
    const argv = options.egress ? withEgressForwarder(request.argv, { python: "/usr/bin/python3", ...options.egress }) : request.argv;
    // Fixed trusted binaries run as root only long enough to cap file size and drop every privilege.
    sandbox.push(
      "--",
      "/usr/bin/prlimit",
      `--fsize=${maxFileBytes}:${maxFileBytes}`,
      "--",
      "/usr/bin/setpriv",
      `--reuid=${options.user.uid}`,
      `--regid=${options.user.gid}`,
      "--clear-groups",
      "--bounding-set=-all",
      "--inh-caps=-all",
      "--no-new-privs",
      "--",
      ...argv,
    );
    return [...scope, ...sandbox];
  }

  async run(workspace: Workspace, request: CommandRequest, signal: AbortSignal): Promise<CommandResult> {
    if (this.#options.homeInWorkspace) await ensureWorkspaceHome(workspace);
    const unitName = ownedName(BWRAP_SANDBOX_PREFIX);
    const { systemdRunBinary, systemctlBinary } = this.#options;
    return runSupervised(
      {
        binary: systemdRunBinary,
        args: this.buildArgs(workspace, request, unitName),
        timeoutMs: request.timeoutMs,
        maxOutputBytes: request.maxOutputBytes,
        stdoutFd: request.stdoutFd,
        stop: () => runProcess(systemctlBinary, ["kill", "--signal=SIGKILL", `${unitName}.scope`]),
        unavailableMessage: "bubblewrap executor unavailable",
      },
      signal,
    );
  }

  async cleanupOrphans(): Promise<string[]> {
    const { systemctlBinary } = this.#options;
    const listed = await runProcess(systemctlBinary, [
      "list-units",
      "--type=scope",
      "--all",
      "--plain",
      "--no-legend",
      `${BWRAP_SANDBOX_PREFIX}-*`,
    ]);
    const orphans = listed.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/)[0] ?? "")
      .filter((unit) => unit.startsWith(`${BWRAP_SANDBOX_PREFIX}-`) && isOrphanName(unit));
    for (const unit of orphans) await runProcess(systemctlBinary, ["kill", "--signal=SIGKILL", unit]);
    return orphans;
  }
}
