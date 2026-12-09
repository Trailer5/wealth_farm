import path from "node:path";
import {
  appendReportLog, applyReview, callHostApi, deleteMergedBranches, ManagerRuleError, ManagerStore, mergeApprovedBranch, parseReport, renderReport, withFileLock,
  type DraftDecision, type DraftFinding, type ReportReview,
} from "../../../../agent_loop/src/index.ts";
import type { DeliverableFacts } from "../../../../agent_loop/src/manager/types.ts";
import { hostReplayRegistry, type HostReplay } from "./replay.ts";
import { workProgramDuties } from "./work-program.ts";

export type ReplayedDeliverable = DeliverableFacts & { readonly hostReplay?: HostReplay };
type NewReport = Parameters<ManagerStore["createReport"]>[0];
const HANDOFF_HEADER = "---\nowner-handoff: true\n";
const OWNER_CONSOLE = "vscode-owner-review";

export class DeliveryStore extends ManagerStore {
  readonly #repository: string | undefined;
  readonly #workProgram: boolean;

  constructor(root: string, repository?: string, workProgram = false) {
    super(root);
    this.#repository = repository;
    this.#workProgram = workProgram;
  }

  override async readDuties() {
    const duties = await super.readDuties();
    return this.#workProgram ? workProgramDuties(duties) : duties;
  }

  override async updateReport(id: string, expectedTag: string | undefined, transform: (source: string) => string) {
    return super.updateReport(id, expectedTag, (source) => {
      const next = transform(source);
      if (!source.startsWith(HANDOFF_HEADER)) return next;
      const { meta, body } = parseReport(next);
      if (meta.status === "awaiting-review") return renderReport({ ...meta, status: "acknowledged" }, body);
      if (meta.status === "reviewed" && !next.startsWith(HANDOFF_HEADER)) return next.replace(/^---\n/, HANDOFF_HEADER);
      return next;
    });
  }

  override async createReport(input: NewReport) {
    const replay = this.#repository && hostReplayRegistry(this, this.#repository);
    const bind = async <Item extends DraftDecision | DraftFinding>(item: Item): Promise<Item> => {
      if (!item.audit?.deliverables?.length) return item;
      const deliverables: ReplayedDeliverable[] = await Promise.all(item.audit.deliverables.map(async (delivery) => {
        const hostReplay = replay && await replay.verify(delivery);
        if (!hostReplay) throw new ManagerRuleError(`${delivery.name} requires trusted host replay for the exact commit and independent review`);
        return { ...delivery, hostReplay };
      }));
      return { ...item, audit: { ...item.audit, deliverables } };
    };
    return super.createReport({ ...input, draft: { ...input.draft,
      decisions: input.draft.decisions && await Promise.all(input.draft.decisions.map(bind)),
      findings: input.draft.findings && await Promise.all(input.draft.findings.map(bind)),
    } });
  }
}

export async function recordOwnerReview(store: ManagerStore, id: string, tag: string | undefined, review: ReportReview, by: string, via: string) {
  const saved = await store.updateReport(id, tag, (text) => {
    const updated = applyReview(text, review, new Date().toISOString());
    return via === OWNER_CONSOLE ? updated.replace(/^---\n/, HANDOFF_HEADER) : updated;
  });
  await store.appendEvent({ at: new Date().toISOString(), type: "report_reviewed", report: id, by, via, revision: saved.report.meta.revision,
    decisions: Object.fromEntries(Object.entries(review.decisions ?? {}).map(([key, value]) => [key, value.decision])) });
  return { saved, audit: await store.readAudit(id) ?? null };
}

export async function reviewDelivery(store: ManagerStore, id: string, review: ReportReview, by: string, repository?: string) {
  const via = "from the command line";
  const { audit, saved: reviewed } = await recordOwnerReview(store, id, undefined, review, by, via);
  let saved = reviewed;
  const merges: (Awaited<ReturnType<typeof mergeApprovedBranch>> & { decision: string })[] = [];
  if (repository && audit) {
    const replay = hostReplayRegistry(store, repository);
    const lock = path.join(store.paths.run, "merge.lock");
    for (const decision of reviewed.report.decisions.filter(({ id, decision }) => decision === "approve" && review.decisions?.[id]?.decision === "approve")) {
      for (const delivery of audit.items.find(({ ref }) => ref === decision.id)?.deliverables ?? []) {
        const outcome = await withFileLock(lock, async (): ReturnType<typeof mergeApprovedBranch> => {
          if (!delivery.head || !delivery.review) return { branch: delivery.name, ok: false, message: "Report has no pinned independent review" };
          if (!await replay.verify(delivery)) return { branch: delivery.name, ok: false, message: "Trusted host replay missing for this commit and review" };
          return mergeApprovedBranch(repository, delivery, { title: decision.title, report: id, decision: decision.id, by });
        });
        merges.push({ ...outcome, decision: decision.id });
        await store.appendEvent({ at: new Date().toISOString(), type: outcome.alreadyMerged ? "merge_confirmed" : outcome.ok ? "branch_merged" : "merge_refused",
          report: id, decision: decision.id, branch: delivery.name, head: delivery.head, commit: outcome.commit, by, message: outcome.message });
      }
    }
    let deleted = new Set<string>();
    if (merges.some(({ ok }) => ok)) {
      const inUse = new Set((await store.listTasks(["queued", "running", "finished", "interrupted"])).map(({ base }) => base));
      const earlier = (await store.recentEvents(2_000)).filter(({ type }) => type === "branch_merged").map(({ branch }) => String(branch));
      const candidates = [...merges.filter(({ ok }) => ok).map(({ branch }) => branch), ...earlier].filter((branch) => !inUse.has(branch));
      deleted = new Set(await withFileLock(lock, () => deleteMergedBranches(repository, candidates)));
      for (const branch of deleted) await store.appendEvent({ at: new Date().toISOString(), type: "branch_deleted", report: id, branch, by });
    }
    if (merges.length) {
      const note = merges.map(({ decision, branch, ok, message }) => `${decision} \`${branch}\`${ok ? ": " : " (not merged): "}${message}${deleted.has(branch) ? "; branch deleted" : ""}`).join("; ");
      saved = await store.updateReport(id, undefined, (text) => appendReportLog(text, note, new Date().toISOString()));
    }
  }
  await callHostApi(store.paths.socket, "POST", "/wake", { reason: `report ${id} reviewed ${via}` }, 2_000).catch(() => undefined);
  return { saved, merges };
}