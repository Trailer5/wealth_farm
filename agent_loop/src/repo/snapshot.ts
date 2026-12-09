import { spawn } from "node:child_process";
import { chown, copyFile, lchown, lstat, mkdtemp, open, rm, symlink, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BubblewrapExecutor, type BubblewrapExecutorOptions, type ReadOnlyBind } from "../executors/bubblewrap.ts";
import type { CommandExecutor } from "../executors/executor.ts";
import type { SandboxEgress } from "../network/sandbox-network.ts";
import type { FileOwner, ManagedWorkspace, PersistentWorkspace, Workspace, WorkspaceManager } from "../workspace/workspace.ts";
import { DELIVERY_DELTA_ARGS, HOST_GIT_ARGS, resolveBaseCommit, hostGit } from "./git.ts";

// A developer workspace holds repo/: a copy of one commit of a git repository, with its own baseline commit.
// The agent works and commits there inside the sandbox; the host collects the commits as a patch series.

export const REPO_DIRECTORY = "repo";
export const MAX_PATCH_BYTES = 1024 * 1024;

export type GitIdentity = { readonly name: string; readonly email: string };
export const DEFAULT_AGENT_IDENTITY: GitIdentity = Object.freeze({ name: "Developer agent", email: "developer-agent@agent-loop.local" });

// Build output, dependencies and anything credential-like never enter the copy sent to the model.
export const DEFAULT_SNAPSHOT_EXCLUDES: readonly RegExp[] = [
  /^(node_modules|\.next|dist|build|\.venv|venv|__pycache__|\.vscode|\.idea)\//,
  /(^|\/)node_modules\//,
  /(^|\/)\.env($|\.)/,
  /(^|\/)(ssh_keys|id_rsa|id_ecdsa|id_ed25519)(\/|$|\.)/,
  /\.(pem|key|crt|csr|p12|pfx|jks|keystore)$/i,
];

// A host directory the sandbox sees read-only, such as installed dependencies; link places a symlink to it in repo/.
export type RepoDependency = { readonly source: string; readonly target: string; readonly link?: string };

export type RepoSnapshotOptions = {
  readonly projectRoot: string;
  readonly owner: FileOwner;
  readonly exclude?: readonly RegExp[];
  readonly dependencies?: readonly RepoDependency[];
  readonly identity?: GitIdentity;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
};

export function selectSnapshotFiles(paths: readonly string[], exclude: readonly RegExp[] = DEFAULT_SNAPSHOT_EXCLUDES): string[] {
  return paths.filter((file) => file && !file.startsWith("/") && !file.split("/").includes("..") && !exclude.some((pattern) => pattern.test(file)));
}

// Regular files of a commit with their sizes; symlinks and submodules are not copied.
export async function listCommittedFiles(projectRoot: string, commit: string): Promise<{ path: string; size: number }[]> {
  const output = await hostGit(projectRoot, ["ls-tree", "-r", "-z", "-l", commit]);
  const files: { path: string; size: number }[] = [];
  for (const entry of output.split("\0")) {
    const match = /^(100644|100755) blob [0-9a-f]+\s+(\d+)\t([^]+)$/.exec(entry);
    if (match) files.push({ path: match[3]!, size: Number(match[2]) });
  }
  return files;
}

// Writes the selected files of a commit into an empty directory; the working tree, with its uncommitted changes, is not read.
export async function exportCommittedFiles(projectRoot: string, commit: string, files: readonly string[], destination: string): Promise<void> {
  if (files.length === 0) return;
  await new Promise<void>((resolve, reject) => {
    const archive = spawn("git", [...HOST_GIT_ARGS, "archive", "--format=tar", commit, "--", ...files], { cwd: projectRoot, stdio: ["ignore", "pipe", "pipe"] });
    const tar = spawn("tar", ["-x", "-f", "-", "-C", destination, "--no-same-owner", "--no-same-permissions"], { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    archive.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    tar.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    archive.stdout.pipe(tar.stdin);
    let pending = 2;
    let failed = false;
    const done = (code: number | null) => {
      if (code !== 0) failed = true;
      if (--pending === 0) (failed ? reject(new Error(`exporting ${commit} failed: ${stderr.trim().slice(0, 500)}`)) : resolve());
    };
    archive.on("close", done);
    tar.on("close", done);
    archive.on("error", reject);
    tar.on("error", reject);
  });
}

// Bubblewrap for developer work: larger limits, the dependencies read-only, and the Node distribution behind nodePath.
export function createDeveloperExecutor(options: {
  readonly owner: FileOwner;
  readonly dependencies?: readonly RepoDependency[];
  // A Node distribution outside /usr that sandbox commands need at the same path, such as the host's own.
  readonly nodeDistribution?: string;
  readonly egress?: SandboxEgress;
  readonly bubblewrap?: Partial<BubblewrapExecutorOptions>;
}): CommandExecutor {
  const binds: ReadOnlyBind[] = (options.dependencies ?? []).map(({ source, target }) => ({ source, target }));
  if (options.nodeDistribution && !options.nodeDistribution.startsWith("/usr/")) binds.push({ source: options.nodeDistribution, target: options.nodeDistribution });
  return new BubblewrapExecutor({
    user: options.owner,
    memoryMb: 8192,
    tasksMax: 1024,
    cpuQuotaPercent: 400,
    tmpfsMb: 2048,
    homeInWorkspace: true,
    ...options.bubblewrap,
    readOnlyBinds: [...(options.bubblewrap?.readOnlyBinds ?? []), ...binds],
    ...(options.egress ? { egress: options.egress } : {}),
  });
}

export type SnapshotReport = { readonly files: number; readonly bytes: number; readonly skipped: number };

async function copySnapshot(workspace: Workspace, source: string, files: readonly string[], options: RepoSnapshotOptions): Promise<SnapshotReport> {
  const repo = path.join(workspace.root, REPO_DIRECTORY);
  const maxFile = options.maxFileBytes ?? 2 * 1024 * 1024;
  const maxTotal = options.maxTotalBytes ?? 200 * 1024 * 1024;
  let bytes = 0;
  let copied = 0;
  let skipped = 0;
  for (const file of files) {
    const from = path.join(source, file);
    const info = await lstat(from).catch(() => null);
    if (!info?.isFile() || info.size > maxFile || bytes + info.size > maxTotal) {
      skipped += 1;
      continue;
    }
    const destination = path.join(repo, file);
    await workspace.ensureDirectory(path.dirname(destination));
    await copyFile(from, destination);
    await chown(destination, options.owner.uid, options.owner.gid);
    bytes += info.size;
    copied += 1;
  }
  await workspace.ensureDirectory(repo);
  for (const dependency of options.dependencies ?? []) {
    if (!dependency.link) continue;
    const link = path.join(repo, dependency.link);
    await symlink(dependency.target, link);
    await lchown(link, options.owner.uid, options.owner.gid);
  }
  return { files: copied, bytes, skipped };
}

// Sandbox-side git ignores settings the agent may have put into repo/.git/config that would change or pollute our output.
function sandboxGit(identity: GitIdentity): string {
  return [
    "git",
    "--no-replace-objects",
    "-c core.hooksPath=/dev/null",
    "-c core.fsmonitor=false",
    "-c core.quotePath=true",
    "-c diff.noprefix=false",
    "-c diff.mnemonicPrefix=false",
    "-c diff.relative=false",
    `-c user.name='${identity.name.replace(/'/g, "")}'`,
    `-c user.email='${identity.email.replace(/'/g, "")}'`,
  ].join(" ");
}

function baselineScript(options: RepoSnapshotOptions, objectFormat: "sha1" | "sha256"): string {
  const identity = options.identity ?? DEFAULT_AGENT_IDENTITY;
  const git = sandboxGit(identity);
  return [
    "set -e",
    `cd /workspace/${REPO_DIRECTORY}`,
    `git init -q --object-format=${objectFormat}`,
    ...(options.dependencies ?? []).filter((item) => item.link).map((item) => `printf '/%s\\n' '${item.link!.replace(/'/g, "")}' >> .git/info/exclude`),
    `git config user.name '${identity.name.replace(/'/g, "")}'`,
    `git config user.email '${identity.email.replace(/'/g, "")}'`,
    `${git} add -A`,
    `${git} commit -q --no-verify --allow-empty -m baseline`,
    "git rev-parse HEAD",
  ].join("\n");
}

export type DeveloperRepo = {
  readonly snapshot: SnapshotReport;
  // Commit of the host repository the copy was taken from.
  readonly baseCommit: string;
  // The local branch the copy was taken from, when not HEAD.
  readonly baseRef?: string;
  // The copy's own first commit inside the sandbox; the agent's work is everything after it.
  readonly baselineCommit: string;
};

export type DeveloperWorkspace = ManagedWorkspace & DeveloperRepo & { readonly inputCommit?: string };

// Copies the committed source (HEAD, or a local agent/* branch) into repo/ of a workspace and records the sandbox baseline commit.
export async function prepareDeveloperRepo(
  workspace: Workspace,
  options: RepoSnapshotOptions & { readonly executor: CommandExecutor; readonly signal: AbortSignal; readonly baseRef?: string },
): Promise<DeveloperRepo> {
  const baseCommit = await resolveBaseCommit(options.projectRoot, options.baseRef);
  const maxFile = options.maxFileBytes ?? 2 * 1024 * 1024;
  const committed = await listCommittedFiles(options.projectRoot, baseCommit);
  const files = selectSnapshotFiles(
    committed.filter((file) => file.size <= maxFile).map((file) => file.path),
    options.exclude ?? DEFAULT_SNAPSHOT_EXCLUDES,
  );
  const staging = await mkdtemp(path.join(os.tmpdir(), "agent-loop-dev-snapshot-"));
  try {
    await rm(path.join(workspace.root, REPO_DIRECTORY), { recursive: true, force: true });
    await exportCommittedFiles(options.projectRoot, baseCommit, files, staging);
    const snapshot = await copySnapshot(workspace, staging, files, options);
    // git runs inside the sandbox so nothing in the agent-writable repository is ever interpreted on the host.
    const result = await options.executor.run(
      workspace,
      { argv: ["sh", "-c", baselineScript(options, baseCommit.length === 64 ? "sha256" : "sha1")], cwd: workspace.root, timeoutMs: 120_000, maxOutputBytes: 16 * 1024 },
      options.signal,
    );
    const baselineCommit = result.stdout.trim().split("\n").at(-1) ?? "";
    if (result.exitCode !== 0 || baselineCommit.length !== baseCommit.length || !/^[0-9a-f]+$/.test(baselineCommit)) {
      throw new Error(`baseline commit failed: ${(result.stderr || result.stdout).slice(0, 500)}`);
    }
    return { snapshot, baseCommit, ...(options.baseRef ? { baseRef: options.baseRef } : {}), baselineCommit };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function prepareDeveloperWorkspace(
  options: RepoSnapshotOptions & { readonly manager: WorkspaceManager; readonly executor: CommandExecutor; readonly signal: AbortSignal; readonly baseRef?: string },
): Promise<DeveloperWorkspace> {
  const managed = await options.manager.create("dev");
  try {
    const repo = await prepareDeveloperRepo(managed.workspace, options);
    return { ...managed, ...repo, inputCommit: repo.baseCommit };
  } catch (error) {
    await managed.dispose();
    throw error;
  }
}

export async function resolveDeveloperSession(
  workspace: Workspace,
  options: Parameters<typeof prepareDeveloperRepo>[1] & {
    readonly persistent?: PersistentWorkspace;
    baseMismatch?(previous: string | undefined, requested: string): Error;
  },
): Promise<{ repo: DeveloperRepo; inputCommit?: string }> {
  const existing = options.persistent?.created ? undefined : options.persistent?.data.developer as DeveloperRepo | undefined;
  if (existing) {
    if (options.baseRef !== undefined && existing.baseRef !== options.baseRef) {
      throw options.baseMismatch?.(existing.baseRef, options.baseRef) ?? new TypeError(
        `this session's workspace started from ${existing.baseRef ?? "HEAD"}, not ${options.baseRef}; use a new session for another base`,
      );
    }
    return { repo: existing };
  }
  const repo = await prepareDeveloperRepo(workspace, options);
  await options.persistent?.setData({ developer: repo });
  return { repo, inputCommit: repo.baseCommit };
}

export type PatchResult = { readonly stat: string; readonly patch: string; readonly truncated: boolean };

export type CommitSeries = string | { readonly inputFd: number; readonly bytes: number; readonly deltaSha256: string; dispose(): Promise<void> };

export type ChangeSet = PatchResult & {
  // git format-patch series of the agent's commits, for importing as a branch; absent when it cannot be imported.
  readonly series?: CommitSeries;
  readonly commits: number;
  readonly seriesSkipped?: string;
};

// Uncommitted work is committed first, so the diff and the series describe the same final state.
function changesScript(baseline: string, git: string): string {
  return [
    "set -e",
    `cd /workspace/${REPO_DIRECTORY}`,
    `${git} add -A >/dev/null 2>&1`,
    `${git} diff --cached --quiet || ${git} commit -q --no-verify -m 'Uncommitted changes at the end of the run' >/dev/null`,
    `${git} diff --no-color --no-ext-diff --no-textconv --stat ${baseline} HEAD`,
    "printf '\\n=====PATCH=====\\n'",
    `${git} diff --no-color --no-ext-diff --no-textconv ${baseline} HEAD`,
  ].join("\n");
}

function seriesScript(baseline: string, git: string): string {
  return [
    "set -e",
    `cd /workspace/${REPO_DIRECTORY}`,
    `tip=$(${git} rev-parse --verify HEAD)`,
    `merges=$(${git} rev-list --max-count=1 --merges ${baseline}.."$tip")`,
    `if test -n "$merges" || ! ${git} merge-base --is-ancestor ${baseline} "$tip"; then`,
    `  tip=$(${git} commit-tree "$tip^{tree}" -p ${baseline} -m 'Developer workspace changes')`,
    "fi",
    "delta=$(mktemp)",
    "trap 'rm -f \"$delta\"' EXIT",
    `${git} ${DELIVERY_DELTA_ARGS.join(" ")} ${baseline} "$tip" > "$delta"`,
    "digest=$(sha256sum < \"$delta\")",
    "printf 'Agent-Delta: %s\\n' \"${digest%% *}\" >&2",
    `${git} rev-list --count ${baseline}.."$tip" >&2`,
    `${git} format-patch --stdout --no-cover-letter --no-signature --binary --no-color --no-ext-diff --no-textconv ${baseline}.."$tip"`,
  ].join("\n");
}

export async function collectChanges(
  workspace: DeveloperWorkspace,
  executor: CommandExecutor,
  signal: AbortSignal,
  identity: GitIdentity = DEFAULT_AGENT_IDENTITY,
): Promise<ChangeSet> {
  signal.throwIfAborted();
  const git = sandboxGit(identity);
  const diff = await executor.run(
    workspace.workspace,
    { argv: ["sh", "-c", changesScript(workspace.baselineCommit, git)], cwd: workspace.workspace.root, timeoutMs: 60_000, maxOutputBytes: MAX_PATCH_BYTES },
    signal,
  );
  signal.throwIfAborted();
  if (diff.exitCode !== 0) throw new Error(`git diff failed: ${diff.stderr.slice(0, 500)}`);
  const separator = "\n=====PATCH=====\n";
  const split = diff.stdout.indexOf(separator);
  const result = { stat: (split < 0 ? diff.stdout : diff.stdout.slice(0, split)).trim(), patch: split < 0 ? "" : diff.stdout.slice(split + separator.length), truncated: diff.outputTruncated };
  if (!result.patch.trim() && !result.truncated) return { ...result, commits: 0 };

  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-series-"));
  const file = path.join(directory, "commits.mbox");
  let writer: FileHandle | undefined;
  let reader: FileHandle | undefined;
  let keep = false;
  try {
    try {
      writer = await open(file, "wx", 0o600);
      reader = await open(file, "r");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    const exported = await executor.run(
      workspace.workspace,
      { argv: ["sh", "-c", seriesScript(workspace.baselineCommit, git)], cwd: workspace.workspace.root, timeoutMs: 60_000, maxOutputBytes: MAX_PATCH_BYTES, stdoutFd: writer.fd },
      signal,
    );
    signal.throwIfAborted();
    const commits = Number(/^(\d+)\r?$/m.exec(exported.stderr)?.[1]);
    const deltaSha256 = /^Agent-Delta: ([0-9a-f]{64})\r?$/m.exec(exported.stderr)?.[1];
    if (exported.exitCode !== 0 || !Number.isSafeInteger(commits) || commits === 0 || !deltaSha256) {
      return { ...result, commits: Number.isSafeInteger(commits) ? commits : 0, seriesSkipped: `could not export commits (exit ${exported.exitCode}): ${exported.stderr.trim().slice(0, 300)}` };
    }
    let { size: bytes } = await writer.stat();
    if (bytes === 0) {
      if (exported.outputTruncated || !exported.stdout.trim()) return { ...result, commits, seriesSkipped: "the executor did not capture the complete commit series" };
      await writer.writeFile(exported.stdout);
      ({ size: bytes } = await writer.stat());
    }
    await writer.close();
    writer = undefined;
    const input = reader;
    keep = true;
    return { ...result, commits, series: { inputFd: input.fd, bytes, deltaSha256, dispose: () => input.close() } };
  } finally {
    await Promise.all([writer?.close(), keep ? undefined : reader?.close()]);
  }
}
