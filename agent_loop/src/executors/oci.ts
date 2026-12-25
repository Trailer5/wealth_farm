import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, chown, lstat, mkdir, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { isOrphanName, ownedName, ownerPidFromName } from "../core/ownership.ts";
import { egressEnv, egressForwarderSource, EGRESS_PORT, SANDBOX_EGRESS_FORWARDER, SANDBOX_EGRESS_SOCKET, withEgressForwarder, type SandboxEgress } from "../network/sandbox-network.ts";
import type { FileOwner, Workspace } from "../workspace/workspace.ts";
import { mountWorkspaceVolume } from "../workspace/volume.ts";
import { mountImage } from "./image.ts";
import { ensureWorkspaceHome, runProcess, runSupervised, sandboxWorkdir, validateEnv, workspaceHomeEnv, type CommandExecutor, type CommandRequest, type CommandResult } from "./executor.ts";

export const DEFAULT_SANDBOX_USER: FileOwner = Object.freeze({ uid: 65534, gid: 65534 });
export type ReadOnlyBind = { readonly source: string; readonly target?: string };
export type OciExecutorOptions = {
  readonly runcBinary?: string;
  readonly profile?: "light" | "full";
  readonly memoryMb?: number;
  readonly tasksMax?: number;
  readonly cpuQuotaPercent?: number;
  readonly tmpfsMb?: number;
  readonly maxFileMb?: number;
  readonly user?: FileOwner;
  readonly rootfsTemplate?: string;
  readonly image?: string;
  readonly rootfsMb?: number;
  readonly readOnlyBinds?: readonly ReadOnlyBind[];
  readonly env?: Readonly<Record<string, string>>;
  readonly egress?: SandboxEgress;
};

const RUNTIME = "/var/lib/agent-loop-oci";
const DEFAULT_ROOTFS_MB = 2048;
const STATE = "/run/agent-loop-oci/state";
const PREFIX = "agent-loop-oci";
const copyTree = promisify(execFile);
const RUNC = ["--root", STATE];
const HOST_PATHS = ["/usr", "/bin", "/lib", "/lib64", "/sbin", "/etc/alternatives", "/etc/fonts", "/etc/ld.so.cache", "/etc/localtime", "/etc/ssl/certs"];
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const INIT = "import signal\nsignal.signal(signal.SIGCHLD, signal.SIG_IGN)\nsignal.pause()";

function bind(source: string, destination: string, writable = false) {
  return { type: "bind", destination, source, options: ["bind", "nosuid", "nodev", writable ? "rw" : "ro"] };
}

function validateSource(source: string): void {
  if (!path.isAbsolute(source) || ["/", "/etc", "/root", "/home", "/proc", "/sys", "/dev", "/var", "/run"].includes(path.resolve(source))) {
    throw new TypeError(`Invalid OCI dependency: ${source}`);
  }
}

function dependencySource(source: string): string {
  validateSource(source);
  const resolved = realpathSync(source);
  validateSource(resolved);
  return resolved;
}

async function control(binary: string, args: string[], waitForProxy = false): Promise<void> {
  const child = spawn(binary, [...RUNC, ...args], { stdio: ["ignore", "ignore", "pipe", waitForProxy ? "pipe" : "ignore"] });
  const launched = new Promise<void>((resolve, reject) => {
    let error = "";
    child.stderr!.on("data", chunk => { error += chunk; });
    child.once("error", reject);
    child.once("exit", code => {
      child.stderr!.destroy();
      if (code === 0) resolve();
      else reject(new Error(`runc ${args[0]}: ${error.trim()}`));
    });
  });
  const ready = child.stdio[3];
  if (!ready) return launched;
  const listening = new Promise<void>((resolve, reject) => {
    ready.once("data", () => resolve());
    ready.once("error", reject);
    ready.once("close", () => reject(new Error("OCI proxy exited before listening")));
  });
  await Promise.all([launched, listening]);
}

async function destroy(binary: string, name: string, unmount?: () => Promise<void>): Promise<void> {
  const result = await runProcess(binary, [...RUNC, "delete", "--force", name]);
  if (result.code !== 0 && existsSync(`${STATE}/${name}`)) throw new Error(`Failed to remove OCI container ${name}`);
  await unmount?.();
  await rm(path.join(RUNTIME, name), { recursive: true, force: true });
}

async function containerGroup(binary: string, bundle: string, name: string): Promise<string | undefined> {
  const pid = (await readFile(`${bundle}/init.pid`, "utf8")).trim();
  if (!/^\d+$/.test(pid)) return;
  const membership = await readFile(`/proc/${pid}/cgroup`, "utf8");
  const relative = membership.match(/^0::(\/[^\n]*)$/m)?.[1];
  if (!relative || path.basename(relative) !== name || relative.includes("..")) return;
  const group = path.join("/sys/fs/cgroup", relative);
  if (existsSync(`${group}/cgroup.kill`) && (await runProcess(binary, ["exec", "--help"])).stdout.includes("--cgroup")) return group;
}

async function stopCommandGroup(group: string): Promise<boolean> {
  const population = async () => (await readFile(`${group}/cgroup.events`, "utf8")).match(/^populated ([01])$/m)?.[1];
  if (await population() !== "1") return false;
  await writeFile(`${group}/cgroup.kill`, "1");
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await population() === "0") return true;
    await delay(10);
  }
  return false;
}

type Instance = { name: string; bundle: string; group?: string; unmount?: () => Promise<void>; processSpec: Record<string, unknown>; env: Record<string, string> };

export class OciExecutor implements CommandExecutor {
  readonly name = "oci";
  readonly environmentNotes: readonly string[];
  readonly #options: OciExecutorOptions;
  readonly #binary: string;
  readonly #user: FileOwner;
  readonly #instances = new Map<string, Instance>();
  readonly #queues = new Map<string, Promise<void>>();

  constructor(options: OciExecutorOptions = {}) {
    this.#binary = options.runcBinary ?? "/usr/bin/runc";
    if (!path.isAbsolute(this.#binary)) throw new TypeError("runcBinary must be absolute");
    if (options.image !== undefined) {
      validateSource(options.image);
      if (options.rootfsTemplate !== undefined) throw new TypeError("image and rootfsTemplate are mutually exclusive");
    }
    if (options.profile === "light" && (options.rootfsTemplate || options.image)) throw new TypeError("Light requires a read-only system");
    if (options.rootfsTemplate !== undefined) validateSource(options.rootfsTemplate);
    if (options.rootfsMb !== undefined && (!(options.rootfsTemplate || options.image) || !Number.isSafeInteger(options.rootfsMb * 1024 ** 2) || !Number.isInteger(options.rootfsMb) || options.rootfsMb < 16)) {
      throw new TypeError("rootfsMb requires a template or image and a whole number of at least 16 MiB");
    }
    for (const key of ["memoryMb", "tasksMax", "cpuQuotaPercent", "tmpfsMb", "maxFileMb"] as const) {
      const value = options[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new TypeError(`${key} must be a positive integer`);
    }
    this.environmentNotes = options.profile === "light" ? [
      "Commands run without privileges. The system is read-only. Workspace files and HOME persist, but /tmp and background processes last for one command only.",
    ] : [
      "You are root only inside this worker. Use pip or npm in the workspace HOME for persistent installs.",
      options.image ? `The image has a private ${options.rootfsMb ?? DEFAULT_ROOTFS_MB} MiB writable layer discarded on reset or release. Mounted dependencies remain read-only.` :
      options.rootfsTemplate ? `The private Linux system is writable (${options.rootfsMb ?? DEFAULT_ROOTFS_MB} MiB including the base system). System installs are lost on reset or release. Mounted dependencies remain read-only.` : "System tools and mounted dependencies are read-only; system package installation is unavailable.",
      "Commands share /tmp, loopback ports and background services during this run. A timeout or cancellation stops the command and its descendants; if separate cleanup is unavailable the worker environment resets. Check service health before reusing it. Redirect background output to a file and close stdin. Only workspace files persist across runs.",
    ];
    this.#options = options;
    this.#user = options.user ?? DEFAULT_SANDBOX_USER;
    for (const value of [this.#user.uid, this.#user.gid]) {
      if (!Number.isSafeInteger(value) || value <= 0 || value >= 0xffffffff) throw new TypeError("OCI requires a non-root host identity");
    }
    for (const entry of options.readOnlyBinds ?? []) {
      validateSource(entry.source);
      if (!path.isAbsolute(entry.target ?? entry.source)) {
        throw new TypeError(`Invalid OCI dependency: ${entry.source}`);
      }
    }
  }

  async #prepare(workspace: Workspace, command?: { cwd: string; argv: CommandRequest["argv"]; overrides: Record<string, string> }): Promise<Instance> {
    const options = this.#options;
    const light = options.profile === "light";
    const { uid, gid } = this.#user;
    const owner = await lstat(workspace.root);
    if (!owner.isDirectory() || owner.uid !== uid || owner.gid !== gid) throw new Error("OCI workspace owner mismatch");
    await ensureWorkspaceHome(workspace);
    await mkdir(RUNTIME, { recursive: true, mode: 0o711 });
    const runtime = await lstat(RUNTIME);
    if (!runtime.isDirectory() || runtime.uid !== 0 || (runtime.mode & 0o022)) throw new Error("Untrusted OCI runtime directory");
    const name = ownedName(PREFIX);
    const bundle = path.join(RUNTIME, name);
    await mkdir(bundle, { mode: 0o711 });
    let system: { root: string; unmount(): Promise<void> } | undefined;
    let imageEnv: Record<string, string> = {};
    try {
      if (options.image) {
        const mounted = await mountImage(options.image, bundle, (options.rootfsMb ?? DEFAULT_ROOTFS_MB) * 1024 ** 2, this.#user);
        system = mounted;
        imageEnv = mounted.env;
      } else if (options.rootfsTemplate) {
        const template = dependencySource(options.rootfsTemplate);
        if (template !== path.resolve(options.rootfsTemplate) || template === RUNTIME || template.startsWith(`${RUNTIME}/`) || RUNTIME.startsWith(`${template}/`)) {
          throw new Error("OCI rootfs template must be a canonical path separate from runtime storage");
        }
        const info = await lstat(template);
        if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw new Error("Untrusted OCI rootfs template");
        system = await mountWorkspaceVolume(bundle, (options.rootfsMb ?? DEFAULT_ROOTFS_MB) * 1024 ** 2, true, this.#user);
        await copyTree("/usr/bin/cp", ["-a", "--no-preserve=ownership", "--one-file-system", `${template}/.`, system.root], { uid, gid });
      } else {
        await mkdir(`${bundle}/rootfs`);
        if (!light) await chown(`${bundle}/rootfs`, uid, gid);
      }
      await control(this.#binary, ["spec", "--bundle", bundle]);
      const file = `${bundle}/config.json`;
      const spec = JSON.parse(await readFile(file, "utf8"));
      if (!light) {
        spec.linux.namespaces.push({ type: "user" });
        spec.linux.uidMappings = [{ containerID: 0, hostID: uid, size: 1 }];
        spec.linux.gidMappings = [{ containerID: 0, hostID: gid, size: 1 }];
      }
      const memory = (options.memoryMb ?? 4096) * 1024 ** 2;
      const fileBytes = (options.maxFileMb ?? 2048) * 1024 ** 2;
      spec.linux.resources = {
        ...spec.linux.resources, memory: { limit: memory, swap: memory },
        cpu: { quota: (options.cpuQuotaPercent ?? 200) * 1000, period: 100000 }, pids: { limit: options.tasksMax ?? 1024 },
      };
      if (system) spec.root.path = system.root;
      spec.root.readonly = !system;
      spec.mounts = spec.mounts.filter((item: { destination: string }) => ["/proc", "/dev", "/dev/pts", "/dev/shm"].includes(item.destination));
      for (const mount of spec.mounts) {
        if (!light && mount.type === "devpts") mount.options = mount.options.map((option: string) => option.startsWith("gid=") ? "gid=0" : option);
      }
      if (!system) {
        for (const target of HOST_PATHS) if (existsSync(target)) spec.mounts.push(bind(realpathSync(target), target));
      }
      spec.mounts.push({ destination: "/tmp", type: "tmpfs", source: "tmpfs", options: ["nosuid", "nodev", "mode=1777", `size=${options.tmpfsMb ?? 1024}m`] });
      for (const entry of options.readOnlyBinds ?? []) spec.mounts.push(bind(dependencySource(entry.source), entry.target ?? entry.source));
      if (options.egress) spec.mounts.push(bind(options.egress.socketPath, SANDBOX_EGRESS_SOCKET), bind(egressForwarderSource(), SANDBOX_EGRESS_FORWARDER), bind("/etc/hosts", "/etc/hosts"));
      spec.mounts.push(bind(workspace.root, workspace.mountPath, true));
      const env = { LANG: "C.UTF-8", ...imageEnv, ...workspaceHomeEnv(workspace, imageEnv.PATH || PATH), ...Object.fromEntries(validateEnv(options.env)), ...(options.egress ? egressEnv() : {}) };
      const caps = light ? [] : options.rootfsTemplate ? ["CAP_DAC_OVERRIDE", "CAP_CHOWN", "CAP_FOWNER"] : ["CAP_DAC_OVERRIDE"];
      const init = ["python3", "-I", "-c", INIT];
      const processSpec = {
        terminal: false, user: light ? { uid, gid } : { uid: 0, gid: 0 }, cwd: "/", noNewPrivileges: true,
        args: options.egress ? [options.egress.python ?? "python3", "-I", SANDBOX_EGRESS_FORWARDER, SANDBOX_EGRESS_SOCKET, String(EGRESS_PORT), "--init"] : init,
        env: ["PATH=" + (imageEnv.PATH || PATH), "HOME=/tmp", "LANG=C.UTF-8"],
        capabilities: { bounding: caps, effective: caps, permitted: caps, inheritable: [], ambient: [] },
        rlimits: [{ type: "RLIMIT_FSIZE", hard: fileBytes, soft: fileBytes }],
      };
      spec.process = command ? {
        ...processSpec, cwd: command.cwd,
        args: options.egress ? withEgressForwarder(command.argv, options.egress) : command.argv,
        env: Object.entries({ ...env, ...command.overrides }).map(([key, value]) => `${key}=${value}`),
      } : processSpec;
      await chmod(file, 0o600);
      await writeFile(file, JSON.stringify(spec));
      if (!light) {
        const proxyFds = options.egress ? ["--preserve-fds", "1"] : [];
        await control(this.#binary, ["run", "--detach", "--pid-file", `${bundle}/init.pid`, ...proxyFds, "--bundle", bundle, name], !!options.egress);
        const group = await containerGroup(this.#binary, bundle, name).catch(() => undefined);
        return { name, bundle, processSpec, env, ...(group ? { group } : {}), ...(system ? { unmount: system.unmount } : {}) };
      }
      return { name, bundle, processSpec, env };
    } catch (error) {
      await destroy(this.#binary, name, system?.unmount);
      throw error;
    }
  }

  async #exclusive<Result>(root: string, operation: () => Promise<Result>): Promise<Result> {
    const prior = this.#queues.get(root) ?? Promise.resolve();
    const result = prior.then(operation);
    const done = result.then(() => undefined, () => undefined);
    this.#queues.set(root, done);
    try {
      return await result;
    } finally {
      if (this.#queues.get(root) === done) this.#queues.delete(root);
    }
  }

  withWorkspaceFiles<Result>(workspace: Workspace, access: () => Promise<Result>): Promise<Result> {
    return this.#exclusive(workspace.root, async () => {
      const instance = this.#instances.get(workspace.root);
      if (!instance) return access();
      await control(this.#binary, ["pause", instance.name]);
      try {
        return await access();
      } finally {
        await control(this.#binary, ["resume", instance.name]);
      }
    });
  }

  async run(workspace: Workspace, request: CommandRequest, signal: AbortSignal): Promise<CommandResult> {
    signal.throwIfAborted();
    const cwd = sandboxWorkdir(workspace, request.cwd);
    const overrides = Object.fromEntries(validateEnv(request.env));
    if (this.#options.profile === "light") {
      return this.#exclusive(workspace.root, async () => {
        signal.throwIfAborted();
        const { name, bundle } = await this.#prepare(workspace, { cwd, argv: request.argv, overrides });
        try {
          signal.throwIfAborted();
          return await runSupervised({
            binary: this.#binary, args: [...RUNC, "run", "--bundle", bundle, name],
            timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes, stdoutFd: request.stdoutFd,
            stop: () => control(this.#binary, ["kill", "--all", name, "KILL"]), unavailableMessage: "OCI executor unavailable",
          }, signal);
        } finally {
          await destroy(this.#binary, name);
        }
      });
    }
    const instance = await this.#exclusive(workspace.root, async () => {
      signal.throwIfAborted();
      const current = this.#instances.get(workspace.root) ?? await this.#prepare(workspace);
      this.#instances.set(workspace.root, current);
      return current;
    });
    const env = { ...instance.env, ...overrides };
    const id = ownedName("exec");
    const file = path.join(instance.bundle, id + ".json");
    const directory = instance.group && path.join(instance.group, id);
    const group = directory && await mkdir(directory).then(() => directory, () => undefined);
    let cleanup: Promise<void> | undefined;
    const stop = () => cleanup ??= (async () => {
      if (group && await stopCommandGroup(group).catch(() => false)) return;
      await this.#stop(workspace.root, instance);
    })();
    try {
      await writeFile(file, JSON.stringify({ ...instance.processSpec, cwd, args: request.argv, env: Object.entries(env).map(([key, value]) => `${key}=${value}`) }), { flag: "wx", mode: 0o600 });
      return await runSupervised({
        binary: this.#binary, args: [...RUNC, "exec", ...(group ? ["--cgroup", id] : []), "--process", file, instance.name],
        timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes, stdoutFd: request.stdoutFd,
        stop, unavailableMessage: "OCI executor unavailable",
      }, signal);
    } finally {
      if (group) await rmdir(group).catch(() => undefined);
      await rm(file, { force: true });
      await cleanup;
    }
  }

  #stop(root: string, expected?: Instance): Promise<void> {
    return this.#exclusive(root, async () => {
      const current = this.#instances.get(root);
      if (!current || (expected && current !== expected)) return;
      await destroy(this.#binary, current.name, current.unmount);
      this.#instances.delete(root);
    });
  }

  release(workspace: Workspace): Promise<void> {
    return this.#stop(workspace.root);
  }

  async cleanupOrphans(ownerPid?: number): Promise<string[]> {
    if (!existsSync(RUNTIME)) return [];
    const names = (await readdir(RUNTIME, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && /^agent-loop-oci-p[1-9]\d*-[a-f0-9]{8}$/.test(entry.name))
      .map(entry => entry.name)
      .filter(name => (ownerPid === undefined || ownerPidFromName(name) === ownerPid) && isOrphanName(name));
    for (const name of names) await destroy(this.#binary, name);
    return names;
  }
}