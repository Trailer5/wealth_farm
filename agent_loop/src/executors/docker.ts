import { isOrphanName, ownedName } from "../core/ownership.ts";
import { egressEnv, egressForwarderSource, SANDBOX_EGRESS_FORWARDER, SANDBOX_EGRESS_SOCKET, withEgressForwarder, type SandboxEgress } from "../network/sandbox-network.ts";
import { WorkspacePathError, type FileOwner, type Workspace } from "../workspace/workspace.ts";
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

export type DockerExecutorOptions = {
  readonly image: string;
  readonly dockerBinary?: string;
  // "none" disables networking; any other value is passed to --network as is. Prefer egress for controlled access.
  readonly network?: string;
  readonly user?: FileOwner;
  readonly memoryMb?: number;
  readonly cpus?: number;
  readonly pidsLimit?: number;
  readonly tmpfsMb?: number;
  // Largest single file a command may write; total workspace usage is not limited here.
  readonly maxFileMb?: number;
  // Network through the host egress proxy; the container itself keeps --network none.
  readonly egress?: SandboxEgress;
  readonly homeInWorkspace?: boolean;
};

export const DOCKER_SANDBOX_PREFIX = "agent-loop-docker";
const SANDBOX_LABEL = "agent-loop.sandbox";

export class DockerExecutor implements CommandExecutor {
  readonly name = "docker";
  readonly #options: Required<Omit<DockerExecutorOptions, "egress">> & { egress?: SandboxEgress };

  constructor(options: DockerExecutorOptions) {
    if (!options.image || /\s/.test(options.image)) throw new TypeError("docker image is required");
    this.#options = {
      dockerBinary: "docker",
      network: "none",
      user: { uid: 65534, gid: 65534 },
      memoryMb: 4096,
      cpus: 2,
      pidsLimit: 1024,
      tmpfsMb: 1024,
      maxFileMb: 2048,
      homeInWorkspace: false,
      ...options,
    };
    if (this.#options.egress && this.#options.network !== "none") throw new TypeError("egress requires network none");
    for (const key of ["memoryMb", "pidsLimit", "tmpfsMb", "maxFileMb"] as const) {
      if (!(Number.isInteger(this.#options[key]) && this.#options[key] > 0)) throw new TypeError(`${key} must be a positive integer`);
    }
    if (!(this.#options.cpus > 0)) throw new TypeError("cpus must be positive");
  }

  buildArgs(workspace: Workspace, request: CommandRequest, containerName: string): string[] {
    const { root, mountPath } = workspace;
    if (/[,"\n]/.test(root)) throw new WorkspacePathError("workspace root contains characters unsupported by docker --mount");
    const workdir = sandboxWorkdir(workspace, request.cwd);
    const options = this.#options;
    const maxFileBytes = options.maxFileMb * 1024 * 1024;
    const args = [
      "run",
      "--rm",
      "--name",
      containerName,
      "--label",
      `${SANDBOX_LABEL}=1`,
      "--network",
      options.network,
      "--read-only",
      "--tmpfs",
      `/tmp:rw,nosuid,nodev,size=${options.tmpfsMb}m`,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--init",
      "--pids-limit",
      String(options.pidsLimit),
      "--memory",
      `${options.memoryMb}m`,
      "--memory-swap",
      `${options.memoryMb}m`,
      "--cpus",
      String(options.cpus),
      "--ulimit",
      `fsize=${maxFileBytes}:${maxFileBytes}`,
      "--user",
      `${options.user.uid}:${options.user.gid}`,
      "--mount",
      `type=bind,source=${root},target=${mountPath}`,
      "--workdir",
      workdir,
    ];
    if (options.egress) {
      if (/[,"\n]/.test(options.egress.socketPath)) throw new TypeError("egress socket path contains characters unsupported by docker --mount");
      args.push(
        "--mount",
        `type=bind,source=${options.egress.socketPath},target=${SANDBOX_EGRESS_SOCKET}`,
        "--mount",
        `type=bind,source=${egressForwarderSource()},target=${SANDBOX_EGRESS_FORWARDER},readonly`,
      );
    }
    const env: Record<string, string> = {
      HOME: "/tmp",
      ...(options.homeInWorkspace ? workspaceHomeEnv(workspace, "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin") : {}),
      ...(options.egress ? egressEnv() : {}),
    };
    for (const [key, value] of Object.entries(env)) args.push("--env", `${key}=${value}`);
    for (const [key, value] of validateEnv(request.env)) args.push("--env", `${key}=${value}`);
    args.push(options.image, ...(options.egress ? withEgressForwarder(request.argv, options.egress) : request.argv));
    return args;
  }

  async run(workspace: Workspace, request: CommandRequest, signal: AbortSignal): Promise<CommandResult> {
    if (this.#options.homeInWorkspace) await ensureWorkspaceHome(workspace);
    const containerName = ownedName(DOCKER_SANDBOX_PREFIX);
    const binary = this.#options.dockerBinary;
    return runSupervised(
      {
        binary,
        args: this.buildArgs(workspace, request, containerName),
        timeoutMs: request.timeoutMs,
        maxOutputBytes: request.maxOutputBytes,
        stdoutFd: request.stdoutFd,
        stop: () => runProcess(binary, ["rm", "-f", containerName]),
        unavailableMessage: "docker executor unavailable",
      },
      signal,
    );
  }

  async cleanupOrphans(): Promise<string[]> {
    const binary = this.#options.dockerBinary;
    const listed = await runProcess(binary, ["ps", "-a", "--filter", `label=${SANDBOX_LABEL}`, "--format", "{{.Names}}"]);
    const orphans = listed.stdout
      .split("\n")
      .map((name) => name.trim())
      .filter((name) => name.startsWith(`${DOCKER_SANDBOX_PREFIX}-`) && isOrphanName(name));
    if (orphans.length > 0) await runProcess(binary, ["rm", "-f", ...orphans]);
    return orphans;
  }
}
