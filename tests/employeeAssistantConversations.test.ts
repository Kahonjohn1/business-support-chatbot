import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assistantReplyClientMessageId,
  generateConversationTitle,
  groupConversationsByDate,
  isAssistantClientMessageId,
  isAssistantConversationId,
  normalizeConversationTitle,
  parseStoredMessage,
} from "../src/lib/employee/assistantConversations.ts";
import {
  AssistantConversationConflictError,
  AssistantConversationNotFoundError,
  AssistantTurnGenerationError,
  runAssistantConversationTurn,
} from "../src/lib/employee/assistantConversationService.ts";
import type {
  ConversationDb,
  ConversationDbResult,
  ConversationQueryBuilder,
} from "../src/lib/employee/assistantConversationStore.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80";
const CONVERSATION_ID = "22222222-2222-4222-8222-222222222222";
const MESSAGE_ID = "33333333-3333-4333-8333-333333333333";
const ASSISTANT_MESSAGE_ID = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-12-05T10:00:00.000Z";

interface RecordedCall {
  table: string;
  op: "select" | "insert" | "update" | "delete";
  values?: Record<string, unknown>;
  filters: Record<string, unknown>;
  limit?: number;
}

class FakeBuilder implements ConversationQueryBuilder {
  private result: ConversationDbResult<unknown>;
  private call: RecordedCall;

  constructor(
    result: ConversationDbResult<unknown>,
    call: RecordedCall
  ) {
    this.result = result;
    this.call = call;
  }

  select(): ConversationQueryBuilder {
    return this;
  }

  insert(values: Record<string, unknown>): ConversationQueryBuilder {
    this.call.op = "insert";
    this.call.values = values;
    return this;
  }

  update(values: Record<string, unknown>): ConversationQueryBuilder {
    this.call.op = "update";
    this.call.values = values;
    return this;
  }

  delete(): ConversationQueryBuilder {
    this.call.op = "delete";
    return this;
  }

  eq(column: string, value: unknown): ConversationQueryBuilder {
    this.call.filters[column] = value;
    return this;
  }

  order(column: string): ConversationQueryBuilder {
    void column;
    return this;
  }

  limit(count: number): ConversationQueryBuilder {
    this.call.limit = count;
    return this;
  }

  then<TResult1 = ConversationDbResult<unknown>, TResult2 = never>(
    onfulfilled?:
      | ((value: ConversationDbResult<unknown>) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.result).then(onfulfilled, onrejected);
  }

  single(): Promise<ConversationDbResult<unknown>> {
    return Promise.resolve(this.result);
  }

  maybeSingle(): Promise<ConversationDbResult<unknown>> {
    return Promise.resolve(this.result);
  }
}

class FakeDb implements ConversationDb {
  readonly calls: RecordedCall[] = [];
  readonly results: ConversationDbResult<unknown>[] = [];

  from(table: string): ConversationQueryBuilder {
    const call: RecordedCall = { table, op: "select", filters: {} };
    this.calls.push(call);
    const result = this.results.shift() ?? { data: null, error: null };
    return new FakeBuilder(result, call);
  }

  messageInserts(): RecordedCall[] {
    return this.calls.filter(
      (call) => call.table === "employee_assistant_messages" && call.op === "insert"
    );
  }
}

function conversationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CONVERSATION_ID,
    title: "Hello there",
    title_source: "auto",
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function messageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: MESSAGE_ID,
    conversation_id: CONVERSATION_ID,
    role: "user",
    content: "Hello",
    client_message_id: "client-1",
    metadata: {},
    created_at: NOW,
    ...overrides,
  };
}

function ok(data: unknown): ConversationDbResult<unknown> {
  return { data, error: null };
}

const identity = { userId: USER_ID, companyId: COMPANY_ID };

test("helpers validate ids, titles and conversation grouping", () => {
  assert.equal(isAssistantConversationId(CONVERSATION_ID), true);
  assert.equal(isAssistantConversationId("not-a-uuid"), false);
  assert.equal(isAssistantClientMessageId("1728-abc123"), true);
  assert.equal(isAssistantClientMessageId("bad id with spaces"), false);
  assert.equal(assistantReplyClientMessageId("1728-abc123"), "1728-abc123:assistant");

  const longTitle = generateConversationTitle(
    "Please prepare a detailed project plan for the new website launch next quarter"
  );
  assert.ok(longTitle.length <= 61);
  assert.ok(longTitle.endsWith("…"));
  assert.equal(normalizeConversationTitle("  Renamed   chat  "), "Renamed chat");
  assert.equal(normalizeConversationTitle(""), null);
  assert.equal(normalizeConversationTitle("x".repeat(161)), null);

  const groups = groupConversationsByDate(
    [
      {
        id: CONVERSATION_ID,
        title: "Today",
        titleSource: "auto",
        createdAt: NOW,
        updatedAt: "2026-12-05T09:00:00.000Z",
      },
      {
        id: "55555555-5555-4555-8555-555555555555",
        title: "Older",
        titleSource: "manual",
        createdAt: NOW,
        updatedAt: "2026-01-01T09:00:00.000Z",
      },
    ],
    new Date("2026-12-05T12:00:00.000Z")
  );
  assert.deepEqual(
    groups.map((group) => group.key),
    ["today", "older"]
  );

  const parsed = parseStoredMessage({
    id: MESSAGE_ID,
    conversationId: CONVERSATION_ID,
    role: "assistant",
    content: "Hi",
    clientMessageId: "client-1:assistant",
    metadata: { usedTools: ["list_tasks"] },
    createdAt: NOW,
  });
  assert.deepEqual(parsed?.metadata.usedTools, ["list_tasks"]);
  assert.equal(parseStoredMessage({ id: "nope" }), null);
});

test("a new turn creates a conversation and persists both messages with the server identity", async () => {
  const db = new FakeDb();
  db.results.push(
    ok(null),
    ok(conversationRow()),
    ok(null),
    ok(null),
    ok(messageRow()),
    ok(conversationRow()),
    ok([messageRow()]),
    ok(
      messageRow({
        id: ASSISTANT_MESSAGE_ID,
        role: "assistant",
        client_message_id: "client-1:assistant",
        content: "Hi there",
        metadata: { usedTools: ["list_tasks"] },
      })
    ),
    ok({ id: CONVERSATION_ID })
  );

  const histories: Array<Array<{ role: string; content: string }>> = [];
  const result = await runAssistantConversationTurn({
    db,
    identity,
    request: {
      conversationId: null,
      clientMessageId: "client-1",
      newUserContent: "Hello",
      readOnlyRetry: false,
    },
    async generate(history) {
      histories.push(history);
      return {
        content: "Hi there",
        usedToolNames: ["list_tasks"],
        metadata: { usedTools: ["list_tasks"] },
      };
    },
  });

  assert.equal(result.replayed, false);
  assert.equal(result.conversation.id, CONVERSATION_ID);
  assert.equal(result.assistantMessage.content, "Hi there");
  assert.deepEqual(histories[0]?.at(-1), { role: "user", content: "Hello" });

  const inserts = db.messageInserts();
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0]?.values?.role, "user");
  assert.equal(inserts[0]?.values?.company_id, COMPANY_ID);
  assert.equal(inserts[0]?.values?.user_id, USER_ID);
  assert.equal(inserts[1]?.values?.role, "assistant");
  assert.equal(inserts[1]?.values?.client_message_id, "client-1:assistant");
});

test("a replayed turn returns the saved assistant message without calling the model", async () => {
  const db = new FakeDb();
  db.results.push(
    ok(conversationRow()),
    ok([messageRow()]),
    ok(
      messageRow({
        id: ASSISTANT_MESSAGE_ID,
        role: "assistant",
        client_message_id: "client-1:assistant",
        content: "Saved answer",
      })
    ),
    ok(messageRow())
  );

  let generated = 0;
  const result = await runAssistantConversationTurn({
    db,
    identity,
    request: {
      conversationId: CONVERSATION_ID,
      clientMessageId: "client-1",
      newUserContent: "Hello",
      readOnlyRetry: true,
    },
    async generate() {
      generated += 1;
      throw new Error("should not be called");
    },
  });

  assert.equal(generated, 0);
  assert.equal(result.replayed, true);
  assert.equal(result.assistantMessage.content, "Saved answer");
  assert.equal(db.messageInserts().length, 0);
});

test("a retry after model failure reuses the saved user message instead of duplicating it", async () => {
  const db = new FakeDb();
  db.results.push(
    ok(conversationRow()),
    ok([messageRow()]),
    ok(null),
    ok(messageRow()),
    ok(conversationRow()),
    ok([messageRow()]),
    ok(
      messageRow({
        id: ASSISTANT_MESSAGE_ID,
        role: "assistant",
        client_message_id: "client-1:assistant",
        content: "Recovered",
      })
    ),
    ok({ id: CONVERSATION_ID })
  );

  const result = await runAssistantConversationTurn({
    db,
    identity,
    request: {
      conversationId: CONVERSATION_ID,
      clientMessageId: "client-1",
      newUserContent: "Hello",
      readOnlyRetry: true,
    },
    async generate() {
      return { content: "Recovered", usedToolNames: [], metadata: {} };
    },
  });

  assert.equal(result.replayed, false);
  const inserts = db.messageInserts();
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]?.values?.role, "assistant");
});

test("reusing an idempotency key with different content is rejected", async () => {
  const db = new FakeDb();
  db.results.push(
    ok(conversationRow()),
    ok([messageRow()]),
    ok(null),
    ok(messageRow({ content: "Different question" }))
  );

  await assert.rejects(
    runAssistantConversationTurn({
      db,
      identity,
      request: {
        conversationId: CONVERSATION_ID,
        clientMessageId: "client-1",
        newUserContent: "Hello",
        readOnlyRetry: false,
      },
      async generate() {
        throw new Error("should not be called");
      },
    }),
    AssistantConversationConflictError
  );
});

test("a conversation owned by someone else is treated as not found", async () => {
  const db = new FakeDb();
  db.results.push(ok(null));

  await assert.rejects(
    runAssistantConversationTurn({
      db,
      identity,
      request: {
        conversationId: CONVERSATION_ID,
        clientMessageId: "client-1",
        newUserContent: "Hello",
        readOnlyRetry: false,
      },
      async generate() {
        throw new Error("should not be called");
      },
    }),
    AssistantConversationNotFoundError
  );

  const filtered = db.calls[0];
  assert.equal(filtered?.filters.company_id, COMPANY_ID);
  assert.equal(filtered?.filters.user_id, USER_ID);
});

test("model failures carry the conversation id so the client can retry in place", async () => {
  const db = new FakeDb();
  db.results.push(
    ok(conversationRow()),
    ok([messageRow()]),
    ok(null),
    ok(messageRow()),
    ok(conversationRow()),
    ok([messageRow()])
  );

  await assert.rejects(
    runAssistantConversationTurn({
      db,
      identity,
      request: {
        conversationId: CONVERSATION_ID,
        clientMessageId: "client-1",
        newUserContent: "Hello",
        readOnlyRetry: false,
      },
      async generate() {
        throw new Error("provider down");
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof AssistantTurnGenerationError);
      assert.equal(error.conversationId, CONVERSATION_ID);
      assert.match(String(error.cause), /provider down/);
      return true;
    }
  );
});

test("the migration isolates transcripts per employee and keeps messages append-only", async () => {
  const migration = await readFile(
    new URL(
      "../supabase/migrations/20261205000000_employee_assistant_conversations.sql",
      import.meta.url
    ),
    "utf8"
  );

  assert.match(migration, /create table public\.employee_assistant_conversations/i);
  assert.match(migration, /create table public\.employee_assistant_messages/i);
  assert.match(migration, /company_id uuid not null references public\.companies/i);
  assert.match(migration, /user_id uuid not null references auth\.users/i);
  assert.match(
    migration,
    /unique \(company_id, user_id, client_message_id\)/i
  );
  assert.match(
    migration,
    /foreign key \(conversation_id, company_id, user_id\)[\s\S]*?references public\.employee_assistant_conversations \(id, company_id, user_id\)/i
  );
  assert.match(
    migration,
    /alter table public\.employee_assistant_conversations enable row level security/i
  );
  assert.match(
    migration,
    /alter table public\.employee_assistant_messages enable row level security/i
  );
  assert.match(
    migration,
    /user_id = \(select auth\.uid\(\)\)[\s\S]*?has_active_company_membership\(company_id\)/i
  );
  assert.match(
    migration,
    /revoke all on table public\.employee_assistant_conversations\s+from public, anon, authenticated, service_role/i
  );
  assert.match(
    migration,
    /grant select, insert on table public\.employee_assistant_messages\s+to authenticated/i
  );
  assert.doesNotMatch(
    migration,
    /grant (update|delete|all).*employee_assistant_messages/i
  );
  assert.match(migration, /assistant messages are append-only/i);
  assert.match(
    migration,
    /before update of company_id, user_id[\s\S]*?employee_assistant_conversations/i
  );
  assert.doesNotMatch(
    migration,
    /create table public\.conversations|references public\.conversations/i
  );
  assert.doesNotMatch(
    migration,
    /create table public\.messages|references public\.messages/i
  );
});

test("the workspace exposes icon-only history and new-chat controls and sends idempotency keys", async () => {
  const source = await readFile(
    new URL("../src/components/employee/AssistantWorkspace.tsx", import.meta.url),
    "utf8"
  );

  assert.match(source, /aria-label="Chat history"/);
  assert.match(source, /aria-label="New chat"/);
  assert.match(source, /<Clock className="h-4 w-4"/);
  assert.match(source, /<SquarePen className="h-4 w-4"/);
  assert.match(source, /conversationId/);
  assert.match(source, /clientMessageId/);
  assert.match(source, /\/api\/employee\/assistant\/conversations/);
  assert.match(source, /method: "PATCH"/);
  assert.match(source, /method: "DELETE"/);

  const headerStart = source.indexOf('aria-label="Chat history"');
  const headerEnd = source.indexOf("</div>", source.indexOf("SquarePen", headerStart));
  const header = source.slice(headerStart, headerEnd);
  assert.doesNotMatch(header, />\s*Chat history\s*</);
  assert.doesNotMatch(header, />\s*New chat\s*</);
});

test("the assistant route persists turns using the server-derived identity", async () => {
  const route = await readFile(
    new URL("../src/app/api/employee/assistant/route.ts", import.meta.url),
    "utf8"
  );

  assert.match(route, /runAssistantConversationTurn/);
  assert.match(
    route,
    /identity: \{ userId: context\.userId, companyId: context\.companyId \}/
  );
  assert.match(route, /clientMessageId/);
  assert.match(route, /conversationId/);
  assert.match(route, /readOnlyRetry/);
  assert.doesNotMatch(route, /body\.companyId|payload\.companyId/);
  assert.doesNotMatch(route, /body\.userId|payload\.userId/);
});
