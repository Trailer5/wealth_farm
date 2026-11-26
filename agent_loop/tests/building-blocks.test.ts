import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GeneralAgent, type AgentDefinition } from "../src/agents/base-agent.ts";
import { composeInstructions, TOOL_OUTPUT_IS_DATA } from "../src/agents/identity.ts";
import { allow, classifierPolicy, deny, effectPolicy, requireAll, type PermissionRequest, type ToolPolicy } from "../src/policy/policy.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { assertSupportedSchema, validateJson, type JsonSchema } from "../src/tools/schema.ts";
import type { ToolDefinition } from "../src/tools/tool.ts";

const schema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "count"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 3 },
    count: { type: "integer", minimum: 1, maximum: 5 },
    mode: { type: "string", enum: ["fast", "slow"] },
    tags: { type: "array", items: { type: "string" }, maxItems: 2 },
  },
};

describe("schema", () => {
  it("validates the supported subset", () => {
    assert.deepEqual(validateJson(schema, { name: "abc", count: 2, mode: "fast", tags: ["a"] }), []);
    assert.deepEqual(validateJson(schema, { name: "", count: 2.5, mode: "other", tags: ["a", "b", 3] }), [
      "$.name: must be at least 1 characters",
      "$.count: expected integer",
      '$.mode: must be one of "fast", "slow"',
      "$.tags: must contain at most 2 items",
      "$.tags[2]: expected string",
    ]);
    assert.deepEqual(validateJson(schema, { count: 9, extra: 1 }), ["$.name: is required", "$.count: must be <= 5", "$.extra: is not allowed"]);
    assert.deepEqual(validateJson(schema, []), ["$: expected object"]);
  });

  it("rejects keywords it would not enforce and implicit open objects", () => {
    assert.throws(() => assertSupportedSchema({ type: "string", pattern: "^a" }), /keyword "pattern" is not supported/);
    assert.throws(() => assertSupportedSchema({ type: "object", properties: {} }), /additionalProperties must be declared/);
    assert.throws(
      () => assertSupportedSchema({ type: "object", additionalProperties: false, required: ["x"], properties: {} }),
      /undefined property "x"/,
    );
    assert.throws(() => assertSupportedSchema({ type: "array" }), /items is required/);
  });
});

describe("ToolRegistry", () => {
  const tool: ToolDefinition = {
    name: "read_file",
    description: "Read",
    effect: "read",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    execute: () => ({ content: "" }),
  };

  it("registers valid tools and rejects invalid or duplicate ones", () => {
    const registry = new ToolRegistry().register(tool);
    assert.deepEqual(registry.names(), ["read_file"]);
    assert.throws(() => registry.register(tool), /already registered/);
    assert.throws(() => new ToolRegistry().register({ ...tool, name: "bad name" }), /Tool name must match/);
    assert.throws(() => new ToolRegistry().register({ ...tool, inputSchema: { type: "string" } }), /must be an object/);
    assert.throws(() => new ToolRegistry().register({ ...tool, timeoutMs: 0 }), /timeoutMs/);
  });
});

describe("agents", () => {
  it("composes an identity into ordered instruction sections", () => {
    const sections = composeInstructions(
      { role: "You help.", scope: ["A"], outOfScope: ["B"], method: ["C"], output: ["D"], boundaries: ["E"] },
      [TOOL_OUTPUT_IS_DATA],
    );
    assert.deepEqual(
      sections.map((text) => text.split("\n")[0]),
      ["## Role", "## Scope", "## Out of scope", "## Method", "## Output", "## Boundaries", "## Tool output"],
    );
    assert.equal(sections[1], "## Scope\n- A");
    assert.match(sections[4]!, /^## Output\n- Say what was done or found[\s\S]*Do not add disclaimers[\s\S]*\n- D$/, "base output rules come before the agent's own");
    assert.equal(composeInstructions({ role: "R", scope: ["A"], method: ["C"], output: ["D"], boundaries: ["E"] }).length, 5);
    assert.throws(() => composeInstructions({ role: "R", scope: [], method: ["C"], output: ["D"], boundaries: ["E"] }), /Scope/);
    assert.throws(() => composeInstructions({ role: " ", scope: ["A"], method: ["C"], output: ["D"], boundaries: ["E"] }), /role/);
  });
  class ExtendedAgent extends GeneralAgent {
    protected define(): AgentDefinition {
      const base = super.define();
      return { ...base, id: "extended", instructions: [...base.instructions, "Extra rule."], toolNames: ["read_file"] };
    }
  }

  it("lets subclasses extend the general definition and returns a frozen copy", () => {
    const definition = new ExtendedAgent().getDefinition();
    assert.equal(definition.id, "extended");
    assert.equal(definition.instructions.at(-1), "Extra rule.");
    assert.ok(Object.isFrozen(definition) && Object.isFrozen(definition.toolNames));
    assert.ok(new GeneralAgent().getDefinition().instructions.length > 0);
  });

  it("rejects invalid definitions", () => {
    class BadAgent extends GeneralAgent {
      protected define(): AgentDefinition {
        return { ...super.define(), toolNames: ["dup", "dup"] };
      }
    }
    assert.throws(() => new BadAgent().getDefinition(), /twice/);
    class BadProfile extends GeneralAgent {
      protected define(): AgentDefinition {
        return { ...super.define(), executionProfile: "Bad Profile" };
      }
    }
    assert.throws(() => new BadProfile().getDefinition(), /execution profile/);
  });

  it("carries an optional execution profile", () => {
    class Dedicated extends GeneralAgent {
      protected define(): AgentDefinition {
        return { ...super.define(), id: "dedicated", executionProfile: "container" };
      }
    }
    assert.equal(new Dedicated().getDefinition().executionProfile, "container");
    assert.equal("executionProfile" in new GeneralAgent().getDefinition(), false);
  });
});

describe("policies", () => {
  const request = (effect: "read" | "write", signal = new AbortController().signal) =>
    ({
      tool: { name: "t", description: "t", effect, inputSchema: { type: "object", additionalProperties: false }, execute: () => ({ content: "" }) },
      input: {},
      execution: { runId: "r", toolCallId: "c", signal, context: undefined },
    }) as PermissionRequest<undefined>;

  it("requires every policy to allow and fails closed on errors", async () => {
    const throwing: ToolPolicy<undefined> = { name: "throwing", decide: () => Promise.reject(new Error("x")) };
    assert.deepEqual(await requireAll<undefined>(effectPolicy(["read"])).decide(request("read")), allow());
    assert.match(JSON.stringify(await requireAll<undefined>(effectPolicy(["read"])).decide(request("write"))), /effect \\"write\\"/);
    assert.equal((await requireAll<undefined>(throwing).decide(request("read"))).behavior, "deny");
  });

  it("uses a classifier only where it applies and denies on timeout or malformed output", async () => {
    const classify = (decision: unknown, delayMs = 0) =>
      classifierPolicy<undefined>({
        name: "flash",
        timeoutMs: 20,
        appliesTo: ({ tool }) => tool.effect === "write",
        classify: () => new Promise((resolve) => setTimeout(() => resolve(decision as ReturnType<typeof allow>), delayMs)),
      });

    assert.deepEqual(await classify(deny("no")).decide(request("read")), allow());
    assert.deepEqual(await classify(allow()).decide(request("write")), allow());
    assert.deepEqual(await classify(deny("risky command")).decide(request("write")), deny("risky command"));
    assert.equal((await classify({ behavior: "ask" }).decide(request("write"))).behavior, "deny");
    assert.equal((await classify(allow(), 200).decide(request("write"))).behavior, "deny");
  });
});
