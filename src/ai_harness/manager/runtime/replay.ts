import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic, type ManagerStore } from "../../../../agent_loop/src/index.ts";
import type { DeliverableFacts } from "../../../../agent_loop/src/manager/types.ts";
import { isValidBaseRef, resolveBaseCommit } from "../../../../agent_loop/src/repo/git.ts";

export type HostReplay = { readonly by: string; readonly at: string; readonly check: string; readonly logSha256: string };

const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

async function protectedDirectory(directory: string): Promise<void> {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) || await realpath(directory) !== directory) {
    throw new Error("host replay needs a private, host-owned Linux state directory");
  }
}

async function protectedFile(file: string, limit: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022) || info.size === 0 || info.size > limit) {
      throw new Error("invalid host replay evidence file");
    }
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw new Error("host replay evidence changed during read");
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

export function hostReplayRegistry(store: ManagerStore, repository: string) {
  const directory = path.join(store.root, "host-replay");
  async function key(delivery: DeliverableFacts): Promise<string | undefined> {
    if (!delivery.head || !COMMIT.test(delivery.head) || !isValidBaseRef(delivery.name) || !delivery.review) return;
    for (const task of await store.acceptedReviews(delivery.name)) {
      const run = task.runs.at(-1);
      if (task.id === delivery.review.taskId && run?.runId === delivery.review.runId && run.inputCommit === delivery.head &&
          run.revision === task.revision && run.attempt === task.attempt && run.outcome === "completed") {
        return digest(JSON.stringify([await realpath(repository), delivery.name, delivery.head, task.id, run.runId]));
      }
    }
  }
  async function verify(delivery: DeliverableFacts): Promise<HostReplay | undefined> {
    try {
      if (process.platform !== "linux") return;
      await protectedDirectory(store.root);
      await protectedDirectory(directory);
      const id = await key(delivery);
      if (!id) return;
      const receipt = JSON.parse((await protectedFile(path.join(directory, `${id}.json`), 8_192)).toString("utf8"));
      if (receipt.id === id && typeof receipt.by === "string" && typeof receipt.at === "string" && typeof receipt.check === "string" &&
          /^[a-f0-9]{64}$/.test(receipt.logSha256)) {
        return { by: receipt.by, at: receipt.at, check: receipt.check, logSha256: receipt.logSha256 };
      }
    } catch { return; }
  }
  return {
    verify,
    async verifyHead(branch: string, head: string): Promise<HostReplay | undefined> {
      for (const task of await store.acceptedReviews(branch)) {
        const run = task.runs.at(-1);
        if (run?.inputCommit !== head || run.revision !== task.revision || run.attempt !== task.attempt || run.outcome !== "completed") continue;
        return verify({ name: branch, head, files: [], review: { taskId: task.id, runId: run.runId } });
      }
    },
    async record(branch: string, head: string, check: string, log: string, by: string): Promise<HostReplay> {
      if (process.platform !== "linux" || !isValidBaseRef(branch) || !COMMIT.test(head) || !check.trim() || check.length > 500 || !path.isAbsolute(log)) {
        throw new Error("record-replay needs Linux, an agent branch, exact commit, check description and absolute host log path");
      }
      await protectedDirectory(store.root);
      if (await resolveBaseCommit(repository, branch) !== head) throw new Error("branch no longer points at the verified commit");
      for (const task of await store.acceptedReviews(branch)) {
        const run = task.runs.at(-1);
        if (!run) continue;
        const delivery = { name: branch, head, files: [], review: { taskId: task.id, runId: run.runId } };
        const id = await key(delivery);
        if (!id) continue;
        const replay = { by, at: new Date().toISOString(), check: check.trim(), logSha256: digest(await protectedFile(log, 1_048_576)) };
        await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
        await protectedDirectory(directory);
        await writeFileAtomic(path.join(directory, `${id}.json`), JSON.stringify({ id, ...replay }));
        await store.appendEvent({ type: "host_replay_recorded", branch, head, review: delivery.review, ...replay });
        return replay;
      }
      throw new Error("no current accepted independent review for that commit");
    },
  };
}