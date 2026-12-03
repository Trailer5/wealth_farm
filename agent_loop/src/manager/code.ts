import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { jsonResponse } from "../host/web.ts";
import { MERGED_ARCHIVE_PREFIX } from "../repo/branches.ts";
import { hostGit, isValidBaseRef } from "../repo/git.ts";
import { readRepositoryChanges } from "../repo/inspect.ts";
import { selectSnapshotFiles } from "../repo/snapshot.ts";
import type { ManagerStore } from "./store.ts";

type Delivery = { name: string; base?: string; head?: string; files?: readonly { path: string }[] };
const MANAGER_DOCUMENTS = new Set(["objectives.md", "notes.md", "ideas.md", "lessons.md"]);

export type ManagerCodeOptions = {
  readonly projectRoot: string;
  readonly runtimeAlias?: string;
  readonly allowWorkingFile?: (file: string) => boolean;
  readonly filterDeliveryFiles?: (files: readonly string[]) => readonly string[];
};

function decodeText(bytes: Uint8Array): string {
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (content.includes("\0")) throw new Error("file is not text");
  return content;
}

async function readTextPreview(store: ManagerStore, options: ManagerCodeOptions, file: string) {
  const { projectRoot, runtimeAlias, allowWorkingFile } = options;
  const reference = file.replace(/^\.\//, "");
  const name = path.basename(reference);
  const document = path.join(store.root, name);
  if (MANAGER_DOCUMENTS.has(name) && (reference === name || (runtimeAlias && reference === `${runtimeAlias}/${name}`) || path.resolve(projectRoot, reference) === document)) {
    const handle = await open(document, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("file is not available");
      return { path: name, content: decodeText(await handle.readFile()), source: "manager-runtime" };
    } finally {
      await handle.close();
    }
  }
  const root = await realpath(projectRoot);
  const relative = path.relative(root, path.resolve(root, file));
  const runtime = path.relative(root, await realpath(store.root).catch(() => store.root));
  const readable = (name: string) => selectSnapshotFiles([name]).length > 0
    && ![runtime, runtimeAlias].some((directory) => directory !== undefined && (name === directory || name.startsWith(`${directory}/`)))
    && !/(^|\/)\.git(\/|$)/.test(name)
    && (allowWorkingFile?.(name) ?? true);
  if (!readable(relative)) throw new Error("file is not available");
  const resolved = await realpath(path.resolve(root, relative));
  if (!readable(path.relative(root, resolved)) || !(await lstat(resolved)).isFile()) throw new Error("file is not available");
  return { path: relative, content: decodeText(await readFile(resolved)), source: "working-tree" };
}

export async function handleManagerCode(store: ManagerStore, params: URLSearchParams, options: ManagerCodeOptions): Promise<Response> {
  const { projectRoot, filterDeliveryFiles } = options;
  const selectDeliveryFiles = (files: readonly string[]) => selectSnapshotFiles(filterDeliveryFiles?.(files) ?? files);
  const reportId = params.get("report");
  const taskId = params.get("task");
  if ((!reportId && !taskId) || (reportId && taskId)) return jsonResponse(400, { error: "select one report or task" });
  const deliveries = new Map<string, Delivery>();
  if (reportId) {
    const stored = await store.readReport(reportId).catch(() => undefined);
    if (!stored) return jsonResponse(404, { error: "report not found" });
    const audit = await store.readAudit(reportId);
    for (const item of audit?.items ?? []) for (const delivery of item.deliverables ?? []) if (isValidBaseRef(delivery.name)) deliveries.set(delivery.name, delivery);
  } else {
    const task = await store.readTask(taskId!).catch(() => undefined);
    if (!task) return jsonResponse(404, { error: "task not found" });
    for (const run of task.runs) for (const artifact of run.artifacts ?? []) {
      if (artifact.name !== "changes.patch") continue;
      const match = /Local branch (agent\/[^\s(]+) \(\d+ commits? on ([0-9a-f]{7,64})\)/.exec(artifact.summary);
      if (match && isValidBaseRef(match[1]!)) deliveries.set(match[1]!, { name: match[1]!, base: match[2]! });
    }
    if (task.base && isValidBaseRef(task.base) && !deliveries.has(task.base)) deliveries.set(task.base, { name: task.base });
  }
  const deliveryList = [...deliveries.values()];
  const name = params.get("branch");
  const file = params.get("file") ?? undefined;
  const readDelivery = async (delivery: Delivery, selected?: string) => {
    const resolve = async (ref: string) => (await hostGit(projectRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim();
    const pinned = delivery.head && /^[0-9a-f]{7,64}$/.test(delivery.head) ? delivery.head : undefined;
    const head = pinned ? await resolve(pinned) : await resolve(`refs/heads/${delivery.name}`).catch(() => resolve(`${MERGED_ARCHIVE_PREFIX}${delivery.name}`));
    const base = delivery.base && /^[0-9a-f]{7,64}$/.test(delivery.base) ? delivery.base : (await hostGit(projectRoot, ["merge-base", "HEAD", head])).trim();
    const changes = await readRepositoryChanges(projectRoot, { base, head, file: selected });
    const visible = new Set(selectDeliveryFiles(changes.files.map((item) => item.path)));
    return { deliveries: deliveryList, branch: delivery.name, ...changes, files: changes.files.filter((item) => visible.has(item.path)) };
  };
  if (!name && file !== undefined) {
    if (params.get("view") === "reference") {
      const selected = path.relative(projectRoot, path.resolve(projectRoot, file));
      if (selectDeliveryFiles([selected]).length) {
        const listed = deliveryList.filter((delivery) => delivery.files?.some((entry) => entry.path === selected));
        const others = deliveryList.filter((delivery) => !listed.includes(delivery));
        for (const delivery of [...listed, ...others]) {
          const result = await readDelivery(delivery, selected).catch(() => null);
          if (result) return jsonResponse(200, result);
        }
      }
    }
    try {
      return jsonResponse(200, { deliveries: deliveryList, preview: await readTextPreview(store, options, file) });
    } catch {
      return jsonResponse(404, { error: "the requested text file is unavailable, outside this project, or protected" });
    }
  }
  if (!name) return jsonResponse(200, { deliveries: deliveryList });
  const delivery = deliveries.get(name);
  if (!delivery) return jsonResponse(404, { error: "branch is not associated with this report or task" });
  if (file !== undefined && !selectDeliveryFiles([file]).length) return jsonResponse(404, { error: "file is not available" });
  try {
    return jsonResponse(200, await readDelivery(delivery, file));
  } catch {
    return jsonResponse(404, { error: "the requested committed file or revision is unavailable" });
  }
}