import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RunArtifact } from "../host/runs.ts";
import { ManagerRuleError, type DiscoverySource } from "../manager/host.ts";
import type { DeliverableFacts, DeliverableFile } from "../manager/types.ts";
import { AGENT_BRANCH_PREFIX, DELIVERY_DELTA_ARGS, MERGED_ARCHIVE_PREFIX, gitSucceeds, hostGit, isValidBaseRef, type HostGitOptions } from "./git.ts";
import { DEFAULT_AGENT_IDENTITY, type ChangeSet, type CommitSeries, type GitIdentity } from "./snapshot.ts";

// The host side of developer work: agent commits become local agent/* branches, which the manager describes,
// lands (tests only) or merges after the owner's approval. Nothing here pushes, and the owner's HEAD only moves on a merge.

export type ImportedBranch = { readonly branch: string; readonly commits: number };

export async function developerArtifacts(changes: ChangeSet, baseCommit: string, importBranch: (series: CommitSeries) => Promise<ImportedBranch | null>, signal?: AbortSignal): Promise<RunArtifact[]> {
  signal?.throwIfAborted();
  if (!changes.patch.trim() && !changes.truncated && !changes.series) return [];
  let imported: ImportedBranch | null = null;
  let failure: string | undefined;
  if (!changes.series) {
    failure = changes.seriesSkipped ?? "no commits to import";
  } else {
    try {
      imported = await importBranch(changes.series);
      if (!imported) {
        signal?.throwIfAborted();
        failure = "no commits to import";
      }
    } catch (error) {
      signal?.throwIfAborted();
      failure = (error instanceof Error ? error.message : String(error)).slice(0, 300) || "Git import failed";
    }
  }
  const note = imported
    ? `Local branch ${imported.branch} (${imported.commits} commit${imported.commits === 1 ? "" : "s"} on ${baseCommit.slice(0, 10)}); not pushed.`
    : `No branch created: ${failure}`;
  return [{ name: "changes.patch", mediaType: "text/x-diff", summary: `${note}\n${changes.stat}`, content: changes.patch, truncated: changes.truncated, ...(failure ? { exportError: note } : {}) }];
}

// Applies the agent's patch series on top of the commit the sandbox copy came from and records it as a local branch.
// The work happens in a temporary worktree: the owner's working tree and HEAD are never touched,
// repository hooks are disabled, and every commit is re-authored as the agent.
// With a session, later runs move that session's branch to the new result instead of adding branches.
export async function importAgentBranch(options: {
  readonly projectRoot: string;
  readonly baseCommit: string;
  readonly series: CommitSeries;
  readonly runId: string;
  readonly sessionId?: string;
  // Trailer naming the session in each commit; it identifies the session's branch on later runs.
  readonly sessionTrailer?: string;
  readonly identity?: GitIdentity;
  // The host's environment, so git can be told the agent's identity through it as well.
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: Date;
  readonly signal?: AbortSignal;
}): Promise<ImportedBranch | null> {
  const { projectRoot, baseCommit, runId, sessionId, signal } = options;
  signal?.throwIfAborted();
  const { series } = options;
  if (typeof series === "string" ? !series.trim() : series.bytes === 0) return null;
  const git = (cwd: string, args: readonly string[], gitOptions?: HostGitOptions) => hostGit(cwd, args, { ...gitOptions, signal });
  const identity = options.identity ?? DEFAULT_AGENT_IDENTITY;
  const day = (options.now ?? new Date()).toISOString().slice(0, 10).replace(/-/g, "");
  const owner = sessionId ? `${options.sessionTrailer ?? "Agent-Session"}: ${sessionId}` : undefined;
  let branch: string | undefined;
  if (owner) {
    // A session keeps its branch, whatever day it was created on.
    const existing = (await git(projectRoot, ["for-each-ref", "--format=%(refname:short)", `refs/heads/${AGENT_BRANCH_PREFIX}*-${sessionId!.slice(0, 8)}*`])).split("\n").filter(Boolean);
    for (const candidate of existing) {
      const message = await git(projectRoot, ["log", "-1", "--format=%B", `refs/heads/${candidate}`]).catch(() => "");
      if (message.trimEnd().endsWith(owner)) branch = candidate;
    }
  }
  if (!branch) {
    const stem = `${AGENT_BRANCH_PREFIX}${day}-${(sessionId ?? runId).replace(/[^A-Za-z0-9-]/g, "").slice(0, 8) || "run"}`;
    branch = stem;
    for (let suffix = 2; await gitSucceeds(projectRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { signal }); suffix += 1) branch = `${stem}-${suffix}`;
  }
  await git(projectRoot, ["check-ref-format", "--branch", branch]);

  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-loop-import-"));
  const worktree = path.join(directory, "worktree");
  const as = ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`];
  const env = options.env
    ? { ...options.env, GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email }
    : undefined;
  try {
    await git(projectRoot, ["worktree", "add", "--quiet", "--detach", worktree, baseCommit]);
    try {
      await git(worktree, [...as, "am", "--quiet", "--whitespace=nowarn"], {
        ...(typeof series === "string" ? { input: series } : { inputFd: series.inputFd }), ...(env ? { env } : {}),
      });
    } catch (error) {
      await hostGit(worktree, ["am", "--abort"]).catch(() => undefined);
      throw error;
    }
    const applied = (await git(worktree, ["rev-list", "--reverse", `${baseCommit}..HEAD`])).split("\n").filter(Boolean);
    signal?.throwIfAborted();
    if (typeof series !== "string") {
      const digest = await git(worktree, ["--no-replace-objects", "-c", "core.quotePath=true", ...DELIVERY_DELTA_ARGS, baseCommit, "HEAD"], { hashStdout: true });
      if (digest !== series.deltaSha256) throw new Error("imported changes do not match the developer workspace; branch not published");
    }
    if (applied.length === 0) return null;
    // The patch headers are written by the agent, so authorship is replaced rather than trusted.
    let parent = baseCommit;
    for (const commit of applied) {
      const tree = (await git(worktree, ["rev-parse", `${commit}^{tree}`])).trim();
      const message = `${(await git(worktree, ["log", "-1", "--format=%B", commit])).trimEnd()}\n\nAgent-Run: ${runId}${owner ? `\n${owner}` : ""}\n`;
      parent = (await git(worktree, [...as, "commit-tree", tree, "-p", parent, "-F", "-"], { input: message, ...(env ? { env } : {}) })).trim();
    }
    // -f only ever moves a branch this session created (checked above through its final trailer).
    await git(projectRoot, ["branch", ...(owner ? ["-f"] : []), branch, parent]);
    return { branch, commits: applied.length };
  } finally {
    await hostGit(projectRoot, ["worktree", "remove", "--force", worktree]).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
    await hostGit(projectRoot, ["worktree", "prune"]).catch(() => undefined);
  }
}

function numstat(output: string): DeliverableFile[] {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [added = "0", deleted = "0", ...rest] = line.split("\t");
      return { path: rest.join("\t"), added: Number(added) || 0, deleted: Number(deleted) || 0 };
    });
}

// A local agent/* branch: its changes since it left HEAD; undefined when missing.
export async function describeBranch(projectRoot: string, name: string): Promise<DeliverableFacts | undefined> {
  if (!isValidBaseRef(name)) return undefined;
  let head: string;
  try {
    head = (await hostGit(projectRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`])).trim();
  } catch {
    return undefined;
  }
  const base = (await hostGit(projectRoot, ["merge-base", "HEAD", head]).catch(() => "")).trim();
  if (!base) return { name, head, files: [] };
  return { name, base, head, files: numstat(await hostGit(projectRoot, ["diff", "--numstat", base, head])) };
}

export type MergeResult = { readonly branch: string; readonly ok: boolean; readonly commit?: string; readonly alreadyMerged?: boolean; readonly message: string };
export type Approval = { readonly title: string; readonly report: string; readonly decision: string; readonly by: string };

export { MERGED_ARCHIVE_PREFIX } from "./git.ts";

function gitOutput(error: unknown): string {
  return String((error as { stdout?: unknown }).stdout ?? "");
}

async function refCommit(projectRoot: string, ref: string): Promise<string> {
  return (await hostGit(projectRoot, ["rev-parse", "--verify", "--quiet", ref]).catch(() => "")).trim();
}

async function findApprovalCommit(projectRoot: string, branch: string, head: string, approval: Approval): Promise<string | undefined> {
  const records = (await hostGit(projectRoot, ["log", "--first-parent", "--fixed-strings", `--grep=Reviewed-commit: ${head}`, "-z", "--format=%H%x00%B", "HEAD"])).split("\0");
  for (let index = 0; index + 1 < records.length; index += 2) {
    const [approved, agentBranch, reviewed] = records[index + 1]!.trimEnd().split("\n").slice(-3);
    if (approved?.startsWith(`Approved-in: ${approval.report} ${approval.decision} by `) && agentBranch === `Agent-branch: ${branch}` && reviewed === `Reviewed-commit: ${head}`) {
      return records[index];
    }
  }
  return undefined;
}

// Adds an approved agent branch to the checked-out branch as one commit, without pushing. It refuses before touching
// anything when the change would conflict, or when the owner has staged changes or uncommitted changes in a file it changes.
// head pins the commit that was reviewed and approved; a branch that moved later still adds that commit.
export async function mergeApprovedBranch(projectRoot: string, deliverable: { name: string; head?: string }, approval: Approval): Promise<MergeResult> {
  const branch = deliverable.name;
  const refused = (reason: string): MergeResult => ({ branch, ok: false, message: reason });
  if (!isValidBaseRef(branch)) return refused("不是本地 agent/* 分支");
  if (!deliverable.head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(deliverable.head)) return refused("汇报未锁定有效的提交 SHA");
  const commit = await refCommit(projectRoot, `${deliverable.head}^{commit}`);
  if (!commit) return refused(`提交 ${deliverable.head.slice(0, 10)} 已不存在`);
  const current = (await hostGit(projectRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
  if (!current) return refused("工作目录不在任何分支上");
  if (await refCommit(projectRoot, "MERGE_HEAD")) return refused("已有一个合并未完成");
  const archive = `${MERGED_ARCHIVE_PREFIX}${branch}`;
  const applied = await findApprovalCommit(projectRoot, branch, commit, approval);
  if (applied) {
    if (!(await refCommit(projectRoot, archive))) await hostGit(projectRoot, ["update-ref", archive, commit]);
    return { branch, ok: true, commit: applied, alreadyMerged: true, message: `已合入 ${current}（提交 ${applied.slice(0, 10)}）` };
  }
  if (await gitSucceeds(projectRoot, ["merge-base", "--is-ancestor", commit, "HEAD"])) return { branch, ok: true, commit, alreadyMerged: true, message: `已在 ${current} 中` };

  let tree: string;
  try {
    tree = (await hostGit(projectRoot, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", commit])).split("\n")[0]!.trim();
  } catch (error) {
    const conflicted = gitOutput(error).split("\n").slice(1).filter(Boolean);
    return refused(`与 ${current} 冲突${conflicted.length ? `（${conflicted.join("、")}）` : ""}，需要先更新分支`);
  }
  if (tree === (await hostGit(projectRoot, ["rev-parse", "HEAD^{tree}"])).trim()) return { branch, ok: true, commit, alreadyMerged: true, message: `改动已在 ${current} 中` };
  // The commit takes the whole index, so anything the owner staged would go into it.
  if (!(await gitSucceeds(projectRoot, ["diff", "--cached", "--quiet"]))) return refused("暂存区里有尚未提交的文件，请先提交或取消暂存");
  const base = (await hostGit(projectRoot, ["merge-base", "HEAD", commit])).trim();
  const changed = (await hostGit(projectRoot, ["diff", "--name-only", "-z", base, commit])).split("\0").filter(Boolean);
  if (changed.length) {
    const dirty = (await hostGit(projectRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...changed])).split("\0").filter(Boolean);
    if (dirty.length) return refused(`工作目录里 ${dirty.map((line) => line.slice(3)).join("、")} 有未提交的改动，请先提交或暂存`);
  }
  const steps = (await hostGit(projectRoot, ["log", "--reverse", "--format=- %s", `${base}..${commit}`])).trim();
  const message = [
    approval.title,
    "",
    ...(steps ? [steps, ""] : []),
    `Approved-in: ${approval.report} ${approval.decision} by ${approval.by}`,
    `Agent-branch: ${branch}`,
    `Reviewed-commit: ${commit}`,
    "",
  ].join("\n");
  try {
    await hostGit(projectRoot, ["merge", "--squash", commit]);
    await hostGit(projectRoot, ["commit", "--quiet", "--no-verify", "-F", "-"], { input: message });
  } catch (error) {
    await hostGit(projectRoot, ["reset", "--merge"]).catch(() => undefined);
    return refused(`git 合入失败：${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
  }
  const added = (await hostGit(projectRoot, ["rev-parse", "HEAD"])).trim();
  await hostGit(projectRoot, ["update-ref", archive, commit]);
  return { branch, ok: true, commit: added, message: `已合入 ${current}（提交 ${added.slice(0, 10)}）` };
}

// A branch goes when its tip is in HEAD (merged earlier) or is the commit squashed in; one with later commits stays.
export async function deleteMergedBranches(projectRoot: string, branches: Iterable<string>): Promise<string[]> {
  const deleted: string[] = [];
  for (const branch of new Set(branches)) {
    if (!isValidBaseRef(branch)) continue;
    const tip = await refCommit(projectRoot, `refs/heads/${branch}`);
    if (!tip) continue;
    const merged = tip === (await refCommit(projectRoot, `${MERGED_ARCHIVE_PREFIX}${branch}`)) || (await gitSucceeds(projectRoot, ["merge-base", "--is-ancestor", tip, "HEAD"]));
    // The old value makes the delete fail if the branch moved since the check.
    if (merged && (await gitSucceeds(projectRoot, ["update-ref", "-d", `refs/heads/${branch}`, tip]))) deleted.push(branch);
  }
  return deleted;
}

// Local agent/* branches waiting for the owner to merge or drop them.
export function agentBranchesSource(projectRoot: string): DiscoverySource {
  return {
    name: "Local agent/* branches (not merged by the owner yet)",
    async collect() {
      const lines = (await hostGit(projectRoot, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short) %(committerdate:short) %(subject)", `refs/heads/${AGENT_BRANCH_PREFIX}`])).trim().split("\n").filter(Boolean);
      if (lines.length === 0) return "No agent/* branches.";
      return [`${lines.length} branch(es); newest first:`, ...lines.slice(0, 15).map((line) => `- ${line.slice(0, 200)}`)].join("\n");
    },
  };
}

// merged: in HEAD or squashed in; gone: deleted without a record here.
export async function branchState(projectRoot: string, branch: string): Promise<"merged" | "open" | "gone"> {
  const tip = await refCommit(projectRoot, `refs/heads/${branch}^{commit}`);
  if (!tip) return "gone";
  if (await gitSucceeds(projectRoot, ["merge-base", "--is-ancestor", tip, "HEAD"])) return "merged";
  return (await refCommit(projectRoot, `${MERGED_ARCHIVE_PREFIX}${branch}`)) === tip ? "merged" : "open";
}

export type BranchState = Awaited<ReturnType<typeof branchState>>;

export async function readBranchStates(projectRoot: string, names: readonly string[]): Promise<Map<string, BranchState>> {
  if (!names.length) return new Map();
  const heads = "refs/heads/";
  const prefix = `${heads}agent/`;
  const [refs, ancestors] = await Promise.all([
    hostGit(projectRoot, ["for-each-ref", "--format=%(refname)%09%(objectname)", prefix, MERGED_ARCHIVE_PREFIX]),
    hostGit(projectRoot, ["for-each-ref", "--merged=HEAD", "--format=%(refname)", prefix]),
  ]);
  const tips = new Map(refs.trim().split("\n").filter(Boolean).map((line) => line.split("\t") as [string, string]));
  const merged = new Set(ancestors.trim().split("\n"));
  return new Map(names.map((name): [string, BranchState] => {
    const ref = `${heads}${name}`;
    const tip = tips.get(ref);
    return [name, !tip ? "gone" : merged.has(ref) || tips.get(`${MERGED_ARCHIVE_PREFIX}${name}`) === tip ? "merged" : "open"];
  }));
}

const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

function refuse(message: string): never {
  throw new ManagerRuleError(message);
}

// Test-only changes the manager may write straight into the owner's working copy (never committed).
// Only added or modified regular files under the given directories land; anything else needs a merge decision.
export async function landTestBranch(projectRoot: string, branch: string, directories: readonly string[], reviewedHead?: string): Promise<{ files: DeliverableFile[]; patch: string }> {
  if (!isValidBaseRef(branch)) refuse(`${branch} is not a local agent/* branch`);
  if (directories.length === 0) refuse("this deployment has no directories where tests may land");
  const head = await refCommit(projectRoot, `refs/heads/${branch}^{commit}`);
  if (!head) refuse(`branch ${branch} does not exist`);
  if (reviewedHead !== undefined && head !== reviewedHead) refuse(`branch ${branch} moved since review; review its new commit first`);
  const base = (await hostGit(projectRoot, ["merge-base", "HEAD", head])).trim();

  const tokens = (await hostGit(projectRoot, ["diff", "--name-status", "--no-renames", "-z", base, head])).split("\0").filter(Boolean);
  const entries: { status: string; path: string }[] = [];
  for (let index = 0; index + 1 < tokens.length; index += 2) entries.push({ status: tokens[index]!, path: tokens[index + 1]! });
  if (entries.length === 0) refuse(`${branch} changes nothing`);
  const notAddedOrModified = entries.filter((entry) => entry.status !== "A" && entry.status !== "M");
  if (notAddedOrModified.length) refuse(`only added or modified files can land; ${notAddedOrModified.map((entry) => entry.path).join(", ")} must go through a merge decision`);
  const outside = entries.filter((entry) => !directories.some((directory) => entry.path.startsWith(directory)) || entry.path.split("/").includes(".."));
  if (outside.length) refuse(`only files under ${directories.join(", ")} can land; ${outside.map((entry) => entry.path).join(", ")} must go through a merge decision`);
  const paths = entries.map((entry) => entry.path);
  for (const file of paths) {
    const mode = (await hostGit(projectRoot, ["ls-tree", head, "--", file])).split(" ")[0] ?? "";
    if (!REGULAR_FILE_MODES.has(mode)) refuse(`${file} is not a regular file in ${branch}`);
  }
  const dirty = (await hostGit(projectRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...paths])).split("\0").filter(Boolean);
  if (dirty.length) refuse(`the owner's working copy already has uncommitted changes in ${dirty.map((line) => line.slice(3)).join(", ")}; wait until they are committed`);

  const patch = await hostGit(projectRoot, ["diff", "--binary", "--no-renames", base, head, "--", ...paths]);
  try {
    await hostGit(projectRoot, ["apply", "--check", "-"], { input: patch });
    await hostGit(projectRoot, ["apply", "-"], { input: patch });
  } catch (error) {
    refuse(`${branch} does not apply to the working copy: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { files: numstat(await hostGit(projectRoot, ["diff", "--numstat", "--no-renames", base, head, "--", ...paths])), patch };
}
