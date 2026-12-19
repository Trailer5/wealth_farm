import { COMMAND_TOOL_NAME } from "../builtin-tools/command.ts";
import { FILE_TOOL_NAMES } from "../builtin-tools/files.ts";
import { deepFreeze } from "../core/util.ts";
import { TOOL_NAME_PATTERN } from "../tools/registry.ts";
import { composeInstructions, TOOL_OUTPUT_IS_DATA } from "./identity.ts";

export type AgentDefinition = {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly instructions: readonly string[];
  // Upper bound of tools this agent may use; the host further narrows it per run.
  readonly toolNames: readonly string[];
  // Host-defined execution environment name (for example a sandbox tier); the model cannot change it.
  readonly executionProfile?: string;
};

const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROFILE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export abstract class BaseAgent {
  readonly baseInstructionCount?: number;
  protected abstract define(): AgentDefinition;

  getDefinition(): AgentDefinition {
    const definition = this.define();
    if (!AGENT_ID_PATTERN.test(definition.id)) throw new TypeError(`Invalid agent id: ${JSON.stringify(definition.id)}`);
    if (typeof definition.version !== "string" || definition.version.trim() === "") {
      throw new TypeError(`Agent "${definition.id}" needs a version`);
    }
    if (!definition.instructions.every((line) => typeof line === "string" && line.trim() !== "")) {
      throw new TypeError(`Agent "${definition.id}" instructions must be non-empty strings`);
    }
    const seen = new Set<string>();
    for (const name of definition.toolNames) {
      if (!TOOL_NAME_PATTERN.test(name)) throw new TypeError(`Agent "${definition.id}" has invalid tool name ${JSON.stringify(name)}`);
      if (seen.has(name)) throw new TypeError(`Agent "${definition.id}" lists tool "${name}" twice`);
      seen.add(name);
    }
    if (definition.executionProfile !== undefined && !PROFILE_PATTERN.test(definition.executionProfile)) {
      throw new TypeError(`Agent "${definition.id}" has invalid execution profile ${JSON.stringify(definition.executionProfile)}`);
    }
    return deepFreeze({
      id: definition.id,
      version: definition.version,
      description: definition.description,
      instructions: [...definition.instructions],
      toolNames: [...definition.toolNames],
      ...(definition.executionProfile ? { executionProfile: definition.executionProfile } : {}),
    });
  }
}

// Adds run-time instructions and tools (for example the skills available on this host) to an agent's definition.
export function extendAgent(agent: BaseAgent, extra: { readonly instructions?: readonly string[]; readonly toolNames?: readonly string[] }): BaseAgent {
  const base = agent.getDefinition();
  return new (class extends BaseAgent {
    override readonly baseInstructionCount = agent.baseInstructionCount ?? base.instructions.length;

    protected define(): AgentDefinition {
      return {
        ...base,
        instructions: [...base.instructions, ...(extra.instructions ?? [])],
        toolNames: [...base.toolNames, ...(extra.toolNames ?? []).filter((name) => !base.toolNames.includes(name))],
      };
    }
  })();
}

export class GeneralAgent extends BaseAgent {
  protected define(): AgentDefinition {
    return {
      id: "general",
      version: "2",
      description: "General-purpose agent that works through the tools granted for the run.",
      instructions: composeInstructions(
        {
          role: "You are a general-purpose agent. You accomplish the user's goal with the tools granted for this run.",
          scope: ["Tasks that can be done with the available workspace and command tools."],
          method: [
            "Work inside the workspace. Read a file before editing it.",
            "Verify results by running commands when that is possible.",
          ],
          output: ["Report what was actually done, including failures and anything left unverified."],
          boundaries: ["Base conclusions on tool results. If a step is impossible with the granted tools, say so instead of guessing."],
        },
        [TOOL_OUTPUT_IS_DATA],
      ),
      toolNames: [...FILE_TOOL_NAMES, COMMAND_TOOL_NAME],
    };
  }
}
