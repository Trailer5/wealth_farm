import { jsonResponse } from "../web.ts";
import { CONVERSATION_ID_PATTERN, ConversationError, type ConversationStore } from "./store.ts";

const LIST_LIMIT = 100;

export async function handleListConversations(userId: string, store: ConversationStore): Promise<Response> {
  return jsonResponse(200, { conversations: await store.list(userId, LIST_LIMIT) });
}

export async function handleGetConversation(userId: string, conversationId: string, store: ConversationStore): Promise<Response> {
  const conversation = CONVERSATION_ID_PATTERN.test(conversationId) ? await store.get(userId, conversationId) : null;
  if (!conversation) return jsonResponse(404, { error: "conversation not found" });
  return jsonResponse(200, { conversation });
}

export async function handleDeleteConversation(
  userId: string,
  conversationId: string,
  store: ConversationStore,
  // Removes what else belongs to the conversation, such as its workspaces.
  onDeleted?: (conversationId: string) => Promise<void>,
): Promise<Response> {
  if (!CONVERSATION_ID_PATTERN.test(conversationId)) return jsonResponse(404, { error: "conversation not found" });
  try {
    if (!(await store.remove(userId, conversationId, new Date()))) return jsonResponse(404, { error: "conversation not found" });
  } catch (error) {
    if (error instanceof ConversationError) return jsonResponse(error.status, { error: error.message });
    throw error;
  }
  await onDeleted?.(conversationId);
  return jsonResponse(200, { deleted: true });
}
