export type UsageObservationOptions = { readonly since?: string; readonly until?: string };

type UsageTotals = {
  calls: number;
  usageCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReportedCalls: number;
  cacheReportedInputTokens: number;
  cachedInputTokens: number;
  cacheWriteReportedCalls: number;
  cacheWriteInputTokens: number;
  reasoningReportedCalls: number;
  reasoningTokens: number;
  costReportedCalls: number;
  reportedCost: number;
};

function emptyTotals(): UsageTotals {
  return { calls: 0, usageCalls: 0, inputTokens: 0, outputTokens: 0, cacheReportedCalls: 0, cacheReportedInputTokens: 0, cachedInputTokens: 0, cacheWriteReportedCalls: 0, cacheWriteInputTokens: 0, reasoningReportedCalls: 0, reasoningTokens: 0, costReportedCalls: 0, reportedCost: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function addCall(totals: UsageTotals, value: unknown): void {
  totals.calls += 1;
  if (!isRecord(value) || !isCount(value.inputTokens) || !isCount(value.outputTokens)) return;
  totals.usageCalls += 1;
  totals.inputTokens += value.inputTokens;
  totals.outputTokens += value.outputTokens;
  if (isCount(value.cachedInputTokens) && value.cachedInputTokens <= value.inputTokens) {
    const reported = value.cacheReportedInputTokens ?? value.inputTokens;
    if (isCount(reported) && reported >= value.cachedInputTokens && reported <= value.inputTokens) {
      totals.cacheReportedCalls += 1;
      totals.cacheReportedInputTokens += reported;
      totals.cachedInputTokens += value.cachedInputTokens;
    }
  }
  if (isCount(value.cacheWriteInputTokens) && value.cacheWriteInputTokens <= value.inputTokens) {
    totals.cacheWriteReportedCalls += 1;
    totals.cacheWriteInputTokens += value.cacheWriteInputTokens;
  }
  if (isCount(value.reasoningTokens) && value.reasoningTokens <= value.outputTokens) {
    totals.reasoningReportedCalls += 1;
    totals.reasoningTokens += value.reasoningTokens;
  }
  if (typeof value.cost === "number" && Number.isFinite(value.cost) && value.cost >= 0) {
    totals.costReportedCalls += 1;
    totals.reportedCost += value.cost;
  }
}

function metrics(totals: UsageTotals) {
  return {
    ...totals,
    cachedInputTokens: totals.cacheReportedCalls ? totals.cachedInputTokens : null,
    cacheWriteInputTokens: totals.cacheWriteReportedCalls ? totals.cacheWriteInputTokens : null,
    reasoningTokens: totals.reasoningReportedCalls ? totals.reasoningTokens : null,
    reportedCost: totals.costReportedCalls ? Number(totals.reportedCost.toFixed(8)) : null,
    missingUsageCalls: totals.calls - totals.usageCalls,
    missingCacheMetricCalls: totals.usageCalls - totals.cacheReportedCalls,
    tokenCoverage: totals.inputTokens > 0 ? totals.cacheReportedInputTokens / totals.inputTokens : null,
    callCoverage: totals.calls > 0 ? totals.cacheReportedCalls / totals.calls : null,
    reportedCacheHitRate: totals.cacheReportedInputTokens > 0 ? totals.cachedInputTokens / totals.cacheReportedInputTokens : null,
    overallCacheHitRate: totals.usageCalls === totals.calls && totals.cacheReportedCalls === totals.calls && totals.inputTokens > 0 ? totals.cachedInputTokens / totals.inputTokens : null,
  };
}

export type UsageMetrics = ReturnType<typeof metrics>;

export function summarizeInputCache(samples: Iterable<unknown>) {
  const totals = emptyTotals();
  for (const sample of samples) addCall(totals, sample);
  const { inputTokens, cachedInputTokens, cacheReportedInputTokens } = metrics(totals);
  return { inputTokens, cachedInputTokens, cacheReportedInputTokens, samples: totals.calls, missingUsageSamples: totals.calls - totals.usageCalls };
}

export type InputCacheSummary = ReturnType<typeof summarizeInputCache>;

export type UsageObservation = {
  readonly since: string | null;
  readonly until: string | null;
  readonly undatedCalls: number;
  readonly total: UsageMetrics;
  readonly groups: readonly (UsageMetrics & { readonly agent: string; readonly model: string; readonly purpose: string })[];
};

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid date: ${value}`);
  return parsed;
}

export class UsageObserver {
  readonly #since: number;
  readonly #until: number;
  readonly #total = emptyTotals();
  readonly #agents = new Map<string, string>();
  readonly #groups = new Map<string, { agent: string; model: string; purpose: string; totals: UsageTotals }>();
  #undatedCalls = 0;

  constructor(options: UsageObservationOptions = {}) {
    this.#since = options.since === undefined ? -Infinity : timestamp(options.since);
    this.#until = options.until === undefined ? Infinity : timestamp(options.until);
    if (this.#since >= this.#until) throw new Error("since must be earlier than until");
  }

  observe(record: unknown): void {
    if (!isRecord(record)) return;
    if (record.type === "run_started" && typeof record.runId === "string" && typeof record.agentId === "string") this.#agents.set(record.runId, record.agentId);
    if (record.type !== "model_call") return;
    const at = typeof record.at === "string" ? Date.parse(record.at) : NaN;
    if (!Number.isFinite(at)) {
      this.#undatedCalls += 1;
      return;
    }
    if (at < this.#since || at >= this.#until) return;
    const agent = typeof record.runId === "string" ? this.#agents.get(record.runId) ?? "unknown" : "unknown";
    const model = typeof record.model === "string" && record.model ? record.model : "unknown";
    const purpose = typeof record.purpose === "string" ? record.purpose : "unknown";
    const key = JSON.stringify([agent, model, purpose]);
    const group = this.#groups.get(key) ?? { agent, model, purpose, totals: emptyTotals() };
    addCall(group.totals, record.usage);
    this.#groups.set(key, group);
    addCall(this.#total, record.usage);
  }

  snapshot(): UsageObservation {
    return {
      since: Number.isFinite(this.#since) ? new Date(this.#since).toISOString() : null,
      until: Number.isFinite(this.#until) ? new Date(this.#until).toISOString() : null,
      undatedCalls: this.#undatedCalls,
      total: metrics(this.#total),
      groups: [...this.#groups.values()].map(({ agent, model, purpose, totals }) => ({ agent, model, purpose, ...metrics(totals) })),
    };
  }
}