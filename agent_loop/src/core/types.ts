export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type ToolCall = {
  readonly id: string;
  readonly name: string;
  // Raw JSON text exactly as produced by the model.
  readonly arguments: string;
};

export type SystemMessage = { readonly role: "system"; readonly content: string };
export type UserMessage = { readonly role: "user"; readonly content: string };
export type AssistantMessage = {
  readonly role: "assistant";
  readonly content: string;
  readonly toolCalls: readonly ToolCall[];
  // Opaque items the provider needs back on the next request, such as encrypted reasoning.
  readonly providerItems?: readonly JsonObject[];
};
export type ToolMessage = { readonly role: "tool"; readonly toolCallId: string; readonly content: string };
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

// cost: provider-reported price, when the provider reports one; summed like tokens.
export type Usage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cost?: number;
  readonly cachedInputTokens?: number;
  readonly cacheReportedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly reasoningTokens?: number;
};
