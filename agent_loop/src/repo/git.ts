import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Host-side git never runs repository hooks or fsmonitor commands, and treats paths literally.
export const HOST_GIT_ARGS: readonly string[] = ["--literal-pathspecs", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

export type HostGitOptions = {
  readonly input?: string;
  // The complete environment of the git process; omitted, git inherits the host's.
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
};

function subcommand(args: readonly string[]): string {
  let index = 0;
  while (args[index] === "-c") index += 2;
  return args[index] ?? "";
}

export async function hostGit(cwd: string, args: readonly string[], options: HostGitOptions = {}): Promise<string> {
  const env = options.env as NodeJS.ProcessEnv | undefined;
  const { signal } = options;
  signal?.throwIfAborted();
  if (options.input === undefined && !signal) {
    const { stdout } = await execFileAsync("git", [...HOST_GIT_ARGS, ...args], { cwd, ...(env ? { env } : {}), maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...HOST_GIT_ARGS, ...args], { cwd, ...(env ? { env } : {}), signal, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let processError: Error | undefined;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => { processError = error; });
    child.on("close", (code) => (code === 0 ? resolve(stdout) : reject(processError ?? new Error(`git ${subcommand(args)} failed: ${(stderr || stdout).trim().slice(0, 500)}`))));
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input);
  });
}

export function gitSucceeds(cwd: string, args: readonly string[], options?: HostGitOptions): Promise<boolean> {
  return hostGit(cwd, args, options).then(
    () => true,
    () => false,
  );
}

// Agent results are local branches under this prefix; they and HEAD are the only starting points for developer work.
export const AGENT_BRANCH_PREFIX = "agent/";
export const BASE_REF_PATTERN = /^agent\/[A-Za-z0-9._/-]{1,100}$/;

export function isValidBaseRef(ref: string): boolean {
  return BASE_REF_PATTERN.test(ref) && !ref.includes("..") && !ref.includes("//") && !ref.endsWith("/") && !ref.endsWith(".lock");
}

export async function resolveBaseCommit(projectRoot: string, baseRef: string | undefined): Promise<string> {
  if (baseRef === undefined) return (await hostGit(projectRoot, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!isValidBaseRef(baseRef)) throw new Error(`invalid base branch ${JSON.stringify(baseRef)}`);
  try {
    return (await hostGit(projectRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseRef}^{commit}`])).trim();
  } catch {
    throw new Error(`base branch ${baseRef} does not exist`);
  }
}
