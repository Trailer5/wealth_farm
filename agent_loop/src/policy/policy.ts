import type { JsonObject } from "../core/types.ts";
import { raceAbort } from "../core/abort.ts";
import { errorMessage } from "../core/util.ts";
import type { ToolDefinition, ToolEffect, ToolExecution } from "../tools/tool.ts";

export type PermissionDecision =
  | { readonly behavior: "allow" }
  | { readonly behavior: "deny"; readonly reason: string };

export type PermissionRequest<TContext> = {
  readonly tool: ToolDefinition<TContext>;
  readonly input: JsonObject;
  readonly execution: ToolExecution<TContext>;
};

// Decisions are automatic: there is no "ask" outcome and no human approval step.
export type ToolPolicy<TContext> = {
  readonly name: string;
  decide(request: PermissionRequest<TContext>): PermissionDecision | Promise<PermissionDecision>;
};

export function allow(): PermissionDecision {
  return { behavior: "allow" };
}

export function deny(reason: string): PermissionDecision {
  return { behavior: "deny", reason };
}

function normalizeDecision(value: unknown, source: string): PermissionDecision {
  if (typeof value === "object" && value !== null) {
    const decision = value as { behavior?: unknown; reason?: unknown };
    if (decision.behavior === "allow") return allow();
    if (decision.behavior === "deny") {
      return deny(typeof decision.reason === "string" && decision.reason ? decision.reason : `denied by ${source}`);
    }
  }
  return deny(`${source} returned an invalid decision`);
}

// Fails closed: errors, malformed decisions, and aborts all deny.
export async function evaluateDecision(
  source: string,
  decide: () => PermissionDecision | Promise<PermissionDecision>,
  signal: AbortSignal,
): Promise<PermissionDecision> {
  try {
    return normalizeDecision(await raceAbort(Promise.resolve().then(decide), signal), source);
  } catch (error) {
    if (signal.aborted) throw error;
    return deny(`${source} failed: ${errorMessage(error, 200)}`);
  }
}

export function requireAll<TContext>(...policies: readonly ToolPolicy<TContext>[]): ToolPolicy<TContext> {
  return {
    name: `all(${policies.map((policy) => policy.name).join(",")})`,
    async decide(request) {
      for (const policy of policies) {
        const decision = await evaluateDecision(`policy ${policy.name}`, () => policy.decide(request), request.execution.signal);
        if (decision.behavior === "deny") return decision;
      }
      return allow();
    },
  };
}

export function effectPolicy<TContext>(allowedEffects: readonly ToolEffect[]): ToolPolicy<TContext> {
  const allowed = new Set(allowedEffects);
  return {
    name: "effect",
    decide({ tool }) {
      return allowed.has(tool.effect) ? allow() : deny(`tools with effect "${tool.effect}" are not permitted in this run`);
    },
  };
}

export type ClassifierPolicyOptions<TContext> = {
  readonly name: string;
  readonly timeoutMs: number;
  appliesTo(request: PermissionRequest<TContext>): boolean;
  classify(request: PermissionRequest<TContext>, signal: AbortSignal): Promise<PermissionDecision>;
};

// For risky requests judged by a fast secondary model; anything but an explicit allow denies.
export function classifierPolicy<TContext>(options: ClassifierPolicyOptions<TContext>): ToolPolicy<TContext> {
  if (!(Number.isInteger(options.timeoutMs) && options.timeoutMs > 0)) {
    throw new TypeError("classifier timeoutMs must be a positive integer");
  }
  return {
    name: options.name,
    async decide(request) {
      if (!options.appliesTo(request)) return allow();
      const signal = AbortSignal.any([request.execution.signal, AbortSignal.timeout(options.timeoutMs)]);
      try {
        return normalizeDecision(await raceAbort(options.classify(request, signal), signal), `classifier ${options.name}`);
      } catch (error) {
        if (request.execution.signal.aborted) throw error;
        return deny(`classifier ${options.name} did not allow the request`);
      }
    },
  };
}
