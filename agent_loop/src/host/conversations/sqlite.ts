import { closeSync, openSync } from "node:fs";
import {
  ConversationError,
  MAX_CONVERSATION_MESSAGES,
  STALE_CLAIM_MS,
  type ConversationMessage,
  type ConversationRun,
  type ConversationStore,
  type ConversationSummary,
} from "./store.ts";

export type WorkerConversation = {
  id: string;
  userId: string;
  agent: string;
  title: string;
  messages: readonly ConversationMessage[];
  runs: readonly ConversationRun[];
  createdAt: Date;
  updatedAt: Date;
  activeRunId: string | null;
  activeSince: Date | null;
};

type SQLiteConnection = {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...values: string[]): { body: unknown } | undefined;
    all(...values: (string | number)[]): { body: unknown }[];
    run(...values: string[]): unknown;
  };
  close(): void;
};

function readConversation(db: SQLiteConnection, id: string): WorkerConversation | undefined {
  const row = db.prepare("SELECT body FROM worker_conversations WHERE id = ?").get(id);
  return row ? JSON.parse(String(row.body)) as WorkerConversation : undefined;
}

function writeConversation(db: SQLiteConnection, conversation: WorkerConversation): void {
  db.prepare("INSERT INTO worker_conversations (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body")
    .run(conversation.id, JSON.stringify(conversation));
}

function activeAt(conversation: WorkerConversation, now: Date): boolean {
  return Boolean(conversation.activeRunId && conversation.activeSince && now.getTime() - new Date(conversation.activeSince).getTime() <= STALE_CLAIM_MS);
}

function summary(conversation: WorkerConversation, now: Date): ConversationSummary {
  return {
    id: conversation.id, agent: conversation.agent, title: conversation.title,
    messageCount: conversation.messages.length, active: activeAt(conversation, now),
    createdAt: new Date(conversation.createdAt), updatedAt: new Date(conversation.updatedAt),
  };
}

export function createSQLiteConversationStore(file: string, { maxMessages = MAX_CONVERSATION_MESSAGES } = {}): ConversationStore & {
  hasConversation(id: string, userId: string): boolean;
  importConversations(conversations: readonly WorkerConversation[]): void;
} {
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 2 || maxMessages % 2 !== 0) throw new RangeError("maxMessages must be a positive even integer");
  const sqlite = process.getBuiltinModule("node:sqlite") as { DatabaseSync: new (file: string) => SQLiteConnection } | undefined;
  if (!sqlite) throw new Error("Worker conversation storage requires Node.js with node:sqlite enabled");
  closeSync(openSync(file, "a", 0o600));
  const transaction = <Result>(action: (db: SQLiteConnection) => Result): Result => {
    const db = new sqlite.DatabaseSync(file);
    try {
      db.exec("PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE;");
      db.exec("CREATE TABLE IF NOT EXISTS worker_conversations (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
      const result = action(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  };

  return {
    hasConversation(id, userId) {
      return transaction((db) => readConversation(db, id)?.userId === userId);
    },

    async claim({ conversationId, userId, agent, runId, now }) {
      return transaction((db) => {
        const existing = readConversation(db, conversationId);
        if (existing && existing.userId !== userId) throw new ConversationError(404, "conversation not found");
        if (existing && existing.agent !== agent) throw new ConversationError(400, `this conversation belongs to the ${existing.agent} agent`);
        if (existing && existing.messages.length + 2 > maxMessages) throw new ConversationError(409, "conversation is full; start a new one");
        if (existing && activeAt(existing, now)) {
          throw new ConversationError(409, "another run is still adding to this conversation");
        }
        writeConversation(db, {
          ...(existing ?? { id: conversationId, userId, agent, title: "", messages: [], runs: [], createdAt: now }),
          activeRunId: runId,
          activeSince: now,
          updatedAt: now,
        });
        return { messages: (existing?.messages ?? []).map((message) => ({ ...message, at: new Date(message.at) })) };
      });
    },

    async renew({ conversationId, userId, runId, now }) {
      transaction((db) => {
        const existing = readConversation(db, conversationId);
        if (existing?.userId === userId && existing.activeRunId === runId) {
          writeConversation(db, { ...existing, activeSince: now });
        }
      });
    },

    async complete({ conversationId, userId, runId, input, answer, run, title }) {
      transaction((db) => {
        const existing = readConversation(db, conversationId);
        if (existing?.userId !== userId || existing.activeRunId !== runId) return;
        writeConversation(db, {
          ...existing,
          activeRunId: null,
          activeSince: null,
          ...(title ? { title } : {}),
          messages: [
            ...existing.messages,
            { role: "user", content: input, runId, at: run.startedAt },
            { role: "assistant", content: answer, runId, at: run.finishedAt, status: run.status },
          ],
          runs: [...existing.runs, run],
          updatedAt: run.finishedAt,
        });
      });
    },

    async release({ conversationId, userId, runId }) {
      transaction((db) => {
        const existing = readConversation(db, conversationId);
        if (existing?.userId === userId && existing.activeRunId === runId) {
          writeConversation(db, { ...existing, activeRunId: null, activeSince: null, updatedAt: new Date() });
        }
      });
    },

    async list(userId, limit) {
      const now = new Date();
      return transaction((db) => db.prepare(`SELECT body FROM worker_conversations
        WHERE json_extract(body, '$.userId') = ?
        ORDER BY json_extract(body, '$.updatedAt') DESC, id LIMIT ?`).all(userId, limit)
        .map((row) => summary(JSON.parse(String(row.body)) as WorkerConversation, now)));
    },

    async get(userId, conversationId) {
      return transaction((db) => {
        const existing = readConversation(db, conversationId);
        if (!existing || existing.userId !== userId) return null;
        return {
          ...summary(existing, new Date()),
          messages: existing.messages.map((message) => ({ ...message, at: new Date(message.at) })),
          runs: existing.runs.map((run) => ({ ...run, startedAt: new Date(run.startedAt), finishedAt: new Date(run.finishedAt) })),
        };
      });
    },

    async remove(userId, conversationId, now) {
      return transaction((db) => {
        const existing = readConversation(db, conversationId);
        if (!existing || existing.userId !== userId) return false;
        if (activeAt(existing, now)) throw new ConversationError(409, "a run is still adding to this conversation");
        db.prepare("DELETE FROM worker_conversations WHERE id = ?").run(conversationId);
        return true;
      });
    },

    importConversations(conversations) {
      transaction((db) => {
        for (const conversation of conversations) {
          const existing = readConversation(db, conversation.id);
          if (!existing) writeConversation(db, conversation);
          const persisted = readConversation(db, conversation.id);
          if (JSON.stringify(persisted) !== JSON.stringify(conversation)) {
            throw new Error(`Local worker conversation conflicts with source: ${conversation.id}`);
          }
        }
      });
    },
  };
}