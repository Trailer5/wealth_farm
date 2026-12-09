import type { RunLimits } from "./loop.ts";

export function parseRunLimits(value: unknown, label: string): Partial<RunLimits> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!["maxTurns", "maxToolCalls", "maxMinutes"].includes(key)) throw new TypeError(`unknown config field ${label}.${key}`);
    if (!Number.isSafeInteger(raw[key]) || (raw[key] as number) < 1) throw new TypeError(`${label}.${key} must be a positive integer`);
  }
  const { maxTurns, maxToolCalls, maxMinutes } = raw as { maxTurns?: number; maxToolCalls?: number; maxMinutes?: number };
  if (maxMinutes !== undefined && maxMinutes * 60_000 > 2 ** 31 - 1) throw new TypeError(`${label}.maxMinutes exceeds the Node.js timer range`);
  return {
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
    ...(maxMinutes === undefined ? {} : { maxDurationMs: maxMinutes * 60_000 }),
  };
}