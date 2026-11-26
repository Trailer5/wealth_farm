import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "../core/types.ts";
import { readJsonFile, writeFileAtomic } from "./files.ts";

export type HealthResult = "healthy" | "unhealthy";

export type HealthObservation = {
  readonly result: HealthResult | "unknown";
  readonly evidence?: JsonObject;
  readonly cursor?: JsonObject;
};

export type HealthSource = {
  readonly id: string;
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly staleAfterMs: number;
  readonly mode?: "shadow";
  check(signal: AbortSignal, previous?: { readonly cursor?: JsonObject; readonly evidence?: JsonObject }): Promise<HealthResult | HealthObservation>;
};

type Incident = {
  readonly id: string;
  readonly openedAt: string;
  readonly lastSeenAt: string;
  readonly recoveredAt?: string;
};

type MonitorState = {
  readonly lastAttempt?: { readonly at: string; readonly result: HealthObservation["result"] };
  readonly lastObservation?: { readonly at: string; readonly result: HealthResult };
  readonly lastEvidence?: { readonly at: string; readonly data: JsonObject };
  readonly incident?: Incident;
};

type StoredMonitorState = MonitorState & { readonly cursor?: JsonObject };

export type MonitorStatus = MonitorState & {
  readonly id: string;
  readonly mode?: "shadow";
  readonly status: HealthResult | "unknown";
  readonly stale: boolean;
};

type SampleResult = MonitorStatus & { readonly transition?: "opened" | "recovered" };

export function validateHealthSource(source: Omit<HealthSource, "check">): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(source.id)) throw new Error("invalid monitor id");
  for (const key of ["intervalMs", "timeoutMs", "staleAfterMs"] as const) {
    const value = source[key];
    if (!Number.isSafeInteger(value) || value <= 0 || (key !== "staleAfterMs" && value > 2_147_483_647)) {
      throw new Error(`invalid ${key} for monitor ${source.id}`);
    }
  }
}

export class HealthMonitor {
  readonly #source: HealthSource;
  readonly #file: string;
  readonly #now: () => Date;
  #sample: Promise<SampleResult | undefined> | undefined;
  #probe: Promise<HealthResult | HealthObservation> | undefined;

  constructor(root: string, source: HealthSource, now: () => Date = () => new Date()) {
    validateHealthSource(source);
    this.#source = source;
    this.#file = path.join(root, "monitors", `${source.id}.json`);
    this.#now = now;
  }

  async status(): Promise<MonitorStatus> {
    return this.#status(await readJsonFile<StoredMonitorState>(this.#file, {}));
  }

  #status({ cursor: _cursor, ...state }: StoredMonitorState): MonitorStatus {
    const stale = !state.lastObservation || this.#now().getTime() - Date.parse(state.lastObservation.at) >= this.#source.staleAfterMs;
    return { ...state, id: this.#source.id, ...(this.#source.mode ? { mode: this.#source.mode } : {}), status: stale ? "unknown" : (state.lastAttempt?.result ?? "unknown"), stale };
  }

  sample(signal: AbortSignal): Promise<SampleResult | undefined> {
    this.#sample ??= this.#collect(signal).finally(() => { this.#sample = undefined; });
    return this.#sample;
  }

  async #collect(signal: AbortSignal): Promise<SampleResult | undefined> {
    if (signal.aborted) return undefined;
    const previous = await readJsonFile<StoredMonitorState>(this.#file, {});
    if (signal.aborted) return undefined;
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(this.#source.timeoutMs)]);
    let result: HealthResult | "unknown" = "unknown";
    let evidence: JsonObject | undefined;
    let cursor = previous.cursor;
    if (!this.#probe) {
      const probe = Promise.resolve().then(() => this.#source.check(attemptSignal, { cursor, evidence: previous.lastEvidence?.data })).finally(() => { this.#probe = undefined; });
      this.#probe = probe;
      let abort!: () => void;
      try {
        const observed = await Promise.race([probe, new Promise<undefined>((resolve) => {
          abort = () => resolve(undefined);
          attemptSignal.addEventListener("abort", abort, { once: true });
        })]);
        if (!attemptSignal.aborted) {
          const value = typeof observed === "string" ? observed : observed?.result;
          if (value === "healthy" || value === "unhealthy" || value === "unknown") {
            result = value;
            if (typeof observed === "object") {
              evidence = observed.evidence;
              cursor = observed.cursor ?? cursor;
            }
          }
        }
      } catch {
        result = "unknown";
      } finally {
        attemptSignal.removeEventListener("abort", abort);
      }
    }
    if (signal.aborted) return undefined;
    const at = this.#now().toISOString();
    let incident = previous.incident;
    let transition: SampleResult["transition"];
    if (result === "unhealthy") {
      if (incident && !incident.recoveredAt) {
        incident = { ...incident, lastSeenAt: at };
      } else {
        incident = { id: randomUUID(), openedAt: at, lastSeenAt: at };
        transition = "opened";
      }
    } else if (result === "healthy" && incident && !incident.recoveredAt) {
      incident = { ...incident, recoveredAt: at };
      transition = "recovered";
    }
    const lastEvidence = evidence ? { at, data: evidence } : previous.lastEvidence;
    const state: StoredMonitorState = {
      lastAttempt: { at, result },
      lastObservation: result === "unknown" ? previous.lastObservation : { at, result },
      ...(lastEvidence ? { lastEvidence } : {}),
      ...(cursor ? { cursor } : {}),
      incident,
    };
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.#file, `${JSON.stringify(state, null, 2)}\n`);
    return { ...this.#status(state), transition };
  }
}