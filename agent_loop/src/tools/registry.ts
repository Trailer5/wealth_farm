import { assertSupportedSchema } from "./schema.ts";
import type { ToolDefinition } from "./tool.ts";

export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const EFFECTS = new Set(["read", "write", "external"]);

function assertOptionalPositiveInteger(value: unknown, label: string): void {
  if (value !== undefined && !(Number.isInteger(value) && (value as number) > 0)) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

export class ToolRegistry<TContext = unknown> {
  readonly #tools = new Map<string, ToolDefinition<TContext>>();

  register(tool: ToolDefinition<TContext>): this {
    if (!TOOL_NAME_PATTERN.test(tool.name)) {
      throw new TypeError(`Tool name must match ${TOOL_NAME_PATTERN}: ${JSON.stringify(tool.name)}`);
    }
    if (this.#tools.has(tool.name)) throw new TypeError(`Tool "${tool.name}" is already registered`);
    if (typeof tool.description !== "string" || tool.description.trim() === "") {
      throw new TypeError(`Tool "${tool.name}" needs a description`);
    }
    if (!EFFECTS.has(tool.effect)) throw new TypeError(`Tool "${tool.name}" has an invalid effect`);
    if (typeof tool.execute !== "function") throw new TypeError(`Tool "${tool.name}" needs an execute function`);
    if (tool.authorize !== undefined && typeof tool.authorize !== "function") {
      throw new TypeError(`Tool "${tool.name}" authorize must be a function`);
    }
    assertOptionalPositiveInteger(tool.timeoutMs, `Tool "${tool.name}" timeoutMs`);
    assertOptionalPositiveInteger(tool.maxResultChars, `Tool "${tool.name}" maxResultChars`);
    assertSupportedSchema(tool.inputSchema, `${tool.name}.inputSchema`);
    if (tool.inputSchema.type !== "object") throw new TypeError(`Tool "${tool.name}" input schema must be an object`);

    this.#tools.set(tool.name, tool);
    return this;
  }

  get(name: string): ToolDefinition<TContext> | undefined {
    return this.#tools.get(name);
  }

  has(name: string): boolean {
    return this.#tools.has(name);
  }

  names(): string[] {
    return [...this.#tools.keys()];
  }
}
