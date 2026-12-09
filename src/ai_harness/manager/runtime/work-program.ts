import type { ManagerDuty, Task } from "../../../../agent_loop/src/manager/types.ts";
import type { CycleRunner, ManagerStore } from "../../../../agent_loop/src/index.ts";
import type { HostConfig } from "./config.ts";

export const WORKER_PYTHON_DIRECTORY = "/opt/wealth-farm-manager-python";

export function workProgramPython(config: HostConfig): string | undefined {
  return config.manager?.workProgram && config.repository?.dependencies.some(({ target }) => target === WORKER_PYTHON_DIRECTORY)
    ? WORKER_PYTHON_DIRECTORY : undefined;
}

const duties: readonly ManagerDuty[] = [
  { id: "code-improvement", instructions: "Turn one reproduced research defect into a Wealth Farm-only patch, focused regression check, and independently reviewed commit. Static inspection alone is not a delivery. Keep the proposal in the isolated repository; do not land, deploy, or edit agent_loop/." },
  { id: "candidate-discovery", instructions: "Complete one bounded comparison. If no current Owner-approved coverage summary is available, use a dated, cited PUBLIC shortlist in one comparable exposure and label it public baseline, not a personal coverage gap or a buy recommendation. Use discover for a screen when its market data is available; on a cold cache or when a screen is blocked, compare a common metric or operating exposure from original public disclosures instead. Label that a source-based comparison, not a screen pass. Report comparable results, strongest counter-case and deep-research / seek evidence / discard disposition. Do not screen private data." },
  { id: "recent-news", instructions: "Run a bounded 48-hour public news review against one decision-relevant thesis. Query the project intel entry point, verify material items at their dated original sources, distinguish event from publication time and fact from inference, test the strongest opposite reading, and state the changed view / no material change / source gap and a recheck trigger. Do not treat source failure as no news." },
];

export function workProgramDuties(existing: readonly ManagerDuty[]): ManagerDuty[] {
  const byId = new Map(existing.map((duty) => [duty.id, duty]));
  for (const duty of duties) {
    const owner = byId.get(duty.id);
    byId.set(duty.id, owner ? { ...owner, instructions: `${owner.instructions}\n${duty.instructions}` } : duty);
  }
  return [...byId.values()];
}

function laneStatus(tasks: readonly Task[], prefix: string, since?: string): string {
  const matches = tasks.filter(({ title }) => title.startsWith(prefix));
  const active = matches.find(({ status }) => ["queued", "running", "finished", "interrupted"].includes(status));
  if (active) return `${active.id} (${active.status}); handle this task before opening another.`;
  const latest = matches.at(-1);
  if (latest && (!since || latest.updatedAt >= since)) return `${latest.id} (${latest.status}); use its evidence or recovery condition, do not repeat unchanged work.`;
  return "No recent task in this lane.";
}

export function withWorkProgram(cycle: CycleRunner, store: Pick<ManagerStore, "listTasks">,
  capabilities: { python: boolean; network: boolean }, now: () => number = Date.now): CycleRunner {
  return async (input) => {
    const cutoff = now();
    const until = new Date(cutoff).toISOString();
    const since = new Date(cutoff - 48 * 60 * 60 * 1000).toISOString();
    const day = until.slice(0, 10);
    const tasks = (await store.listTasks(undefined, 100)).sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const guidance = [
      "## Wealth Farm standing work",
      `News window for a new review: ${since} through ${until} (UTC). Check exact publication times on original sources before selecting items.`,
      `Recent news: ${laneStatus(tasks, `[WF-NEWS ${day}]`)}`,
      `Candidate discovery: ${laneStatus(tasks, "[WF-DISCOVERY]", since)}`,
      `Project code: ${laneStatus(tasks, "[WF-CODE]", since)}`,
      capabilities.python && capabilities.network
        ? "Public news and candidate research run in an isolated Developer snapshot with Python and approved public egress, not the empty workspace Worker. Use a fresh scratch database. Start with 3-5 comparable symbols and dated public sources, using a source-based comparison first if the discovery cache is cold. For news start with a specific public thesis and a bounded query, not a general news digest."
        : "The configured Python mount or public egress is missing. Do not queue fresh public research until the host prerequisite is restored; never invent a screen or a news result.",
      "After Owner follow-up and genuinely urgent approved reviews, advance one actionable lane: review finished work or queue a bounded deliverable. Use task titles prefixed [WF-NEWS YYYY-MM-DD], [WF-DISCOVERY], or [WF-CODE], and cite task IDs and accepted artifacts in duty checks. Do not duplicate the same UTC news date, create overlapping tasks, or automatically retry an unchanged blocker.",
      "A task in flight is not an accepted result. When recording blocked, state exactly which input, capability, or tool failed, who can recover it, and what change or date allows a retry. Do not re-run the same blocked check on a Worker completion wake. Move to another lane rather than re-reading the same static material or using open-source checks as a substitute.",
      "Calendar and private coverage approvals apply only to personal work. They do not block public candidate baselines, dated news or project code work. Keep ordinary outcomes in task artifacts; the Owner reporting threshold is unchanged.",
    ].join("\n");
    return cycle({ ...input, situation: `${input.situation}\n\n${guidance}` });
  };
}