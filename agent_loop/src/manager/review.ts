import path from "node:path";
import { deleteMergedBranches, mergeApprovedBranch, type MergeResult } from "../repo/branches.ts";
import { callHostApi } from "./api.ts";
import { withFileLock } from "./files.ts";
import { appendReportLog, applyReview, type ReportReview } from "./reports.ts";
import type { ManagerStore, StoredReport } from "./store.ts";
import type { DeliverableFacts, HostReplay, ReportAudit } from "./types.ts";

// Tasks that may still start a worker from their base branch, which therefore must not be deleted.
export const ACTIVE_TASK_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "finished", "interrupted"]);

export type DecisionMerge = MergeResult & { readonly decision: string };
export type ReviewOutcome = { readonly saved: StoredReport; readonly audit: ReportAudit | null; readonly merges: readonly DecisionMerge[] };

// The owner's review of a report, from any front end: applies decisions, comments and text edits, marks it reviewed
// and wakes a running manager. With a repository, approving a decision with branches merges them at once (approval is the merge)
// as one commit each, and merged branches are deleted unless an unfinished task builds on them; outcomes go into 处理记录.
// tag is the version of the report the owner read; a report changed since then is refused with ReportConflictError.
export async function saveOwnerReview(
  store: ManagerStore,
  id: string,
  tag: string | undefined,
  review: ReportReview,
  options: { readonly by: string; readonly repository?: string; readonly via?: string; readonly wakeHost?: boolean;
    readonly verifyHostReplay?: (delivery: DeliverableFacts) => Promise<HostReplay | undefined> },
): Promise<ReviewOutcome> {
  const by = options.by;
  let saved = await store.updateReport(id, tag, (text) => applyReview(text, review, new Date().toISOString()));
  await store.appendEvent({ at: new Date().toISOString(), type: "report_reviewed", report: id, by, revision: saved.report.meta.revision,
    ...(options.via ? { via: options.via, decisions: Object.fromEntries(Object.entries(review.decisions ?? {}).map(([key, value]) => [key, value.decision])) } : {}) });
  const audit = (await store.readAudit(id)) ?? null;
  const merges: DecisionMerge[] = [];
  const repository = options.repository;
  if (repository) {
    const lock = path.join(store.paths.run, "merge.lock");
    for (const decision of saved.report.decisions.filter((item) => item.decision === "approve" && review.decisions?.[item.id]?.decision === "approve")) {
      for (const deliverable of audit?.items.find((item) => item.ref === decision.id)?.deliverables ?? []) {
        const result: MergeResult = deliverable.head && deliverable.review
          ? await withFileLock(lock, async () => {
              if (options.verifyHostReplay && !(await options.verifyHostReplay(deliverable))) {
                return { branch: deliverable.name, ok: false, message: "缺少此提交和独立审阅的宿主复验记录" };
              }
              return mergeApprovedBranch(repository, deliverable, { title: decision.title, report: id, decision: decision.id, by });
            })
          : { branch: deliverable.name, ok: false, message: "汇报未锁定已复核的提交，请重新复核并生成汇报" };
        merges.push({ ...result, decision: decision.id });
        await store.appendEvent({ at: new Date().toISOString(), type: result.alreadyMerged ? "merge_confirmed" : (result.ok ? "branch_merged" : "merge_refused"), report: id, decision: decision.id, branch: result.branch, head: deliverable.head, commit: result.commit, by, message: result.message });
      }
    }
    let deleted = new Set<string>();
    if (merges.some((item) => item.ok)) {
      const inUse = new Set((await store.listTasks(["queued", "running", "finished", "interrupted"])).map((task) => task.base));
      // Branches merged earlier but kept for an unfinished task go once that task is done.
      const earlier = (await store.recentEvents(2_000)).filter((event) => event.type === "branch_merged").map((event) => String(event.branch));
      const candidates = [...merges.filter((item) => item.ok).map((item) => item.branch), ...earlier].filter((branch) => !inUse.has(branch));
      deleted = new Set(await withFileLock(lock, () => deleteMergedBranches(repository, candidates)));
      for (const branch of deleted) await store.appendEvent({ at: new Date().toISOString(), type: "branch_deleted", report: id, branch, by });
    }
    if (merges.length) {
      const note = merges.map((item) => `${item.decision} \`${item.branch}\`${item.ok ? "：" : " 未合入："}${item.message}${deleted.has(item.branch) ? "，分支已删除" : ""}`).join("；");
      saved = await store.updateReport(id, undefined, (text) => appendReportLog(text, `批准即合入。${note}`, new Date().toISOString()));
    }
  }
  if (options.wakeHost !== false) {
    await callHostApi(store.paths.socket, "POST", "/wake", { reason: `report ${id} reviewed${options.via ? ` ${options.via}` : ""}` }, 2_000).catch(() => undefined);
  }
  return { saved, audit, merges };
}
