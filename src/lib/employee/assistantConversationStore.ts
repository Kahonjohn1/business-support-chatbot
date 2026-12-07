import {
  ASSISTANT_CONVERSATION_LIST_LIMIT,
  ASSISTANT_CONVERSATION_MESSAGE_LIMIT,
  ASSISTANT_CONVERSATION_TABLE,
  ASSISTANT_MESSAGE_TABLE,
  isAssistantConversationId,
  isAssistantConversationRole,
  isAssistantClientMessageId,
  parseAssistantMessageMetadata,
  type AssistantConversationSummary,
  type AssistantConversationTitleSource,
  type AssistantConversationRole,
  type AssistantMessageMetadata,
  type AssistantStoredMessage,
} from "@/lib/employee/assistantConversations";

// Database layer for the employee AI assistant's private transcripts. Every
// query is additionally scoped by the server-derived owner and company, so even
// if a Row Level Security policy were misconfigured, another employee's data
// could not be read or changed by swapping a conversation id.

export interface AssistantConversationIdentity {
  userId: string;
  companyId: string;
}

export interface ConversationDbError {
  code?: string | null;
  message?: string | null;
}

export interface ConversationDbResult<T> {
  data: T | null;
  error: ConversationDbError | null;
}

export interface ConversationQueryBuilder
  extends PromiseLike<ConversationDbResult<unknown>> {
  select(columns?: string): ConversationQueryBuilder;
  insert(values: Record<string, unknown>): ConversationQueryBuilder;
  update(values: Record<string, unknown>): ConversationQueryBuilder;
  delete(): ConversationQueryBuilder;
  eq(column: string, value: unknown): ConversationQueryBuilder;
  order(
    column: string,
    options?: { ascending?: boolean }
  ): ConversationQueryBuilder;
  limit(count: number): ConversationQueryBuilder;
  single(): Promise<ConversationDbResult<unknown>>;
  maybeSingle(): Promise<ConversationDbResult<unknown>>;
}

export interface ConversationDb {
  from(table: string): ConversationQueryBuilder;
}

export class AssistantConversationStoreError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AssistantConversationStoreError";
  }
}

const CONVERSATION_COLUMNS = "id, title, title_source, created_at, updated_at";
const MESSAGE_COLUMNS =
  "id, conversation_id, role, content, client_message_id, metadata, created_at";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUniqueViolation(error: ConversationDbError | null): boolean {
  return error?.code === "23505";
}

function mapConversationRow(row: unknown): AssistantConversationSummary {
  if (!isRecord(row)) {
    throw new AssistantConversationStoreError(
      "A stored conversation could not be verified."
    );
  }
  if (!isAssistantConversationId(row.id)) {
    throw new AssistantConversationStoreError(
      "A stored conversation id was invalid."
    );
  }
  const title = typeof row.title === "string" ? row.title.trim() : "";
  if (title.length === 0) {
    throw new AssistantConversationStoreError(
      "A stored conversation title was invalid."
    );
  }
  const titleSource: AssistantConversationTitleSource =
    row.title_source === "manual" ? "manual" : "auto";
  if (
    typeof row.created_at !== "string" ||
    Number.isNaN(Date.parse(row.created_at)) ||
    typeof row.updated_at !== "string" ||
    Number.isNaN(Date.parse(row.updated_at))
  ) {
    throw new AssistantConversationStoreError(
      "A stored conversation timestamp was invalid."
    );
  }
  return {
    id: row.id,
    title,
    titleSource,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessageRow(row: unknown): AssistantStoredMessage {
  if (!isRecord(row)) {
    throw new AssistantConversationStoreError(
      "A stored assistant message could not be verified."
    );
  }
  if (
    !isAssistantConversationId(row.id) ||
    !isAssistantConversationId(row.conversation_id) ||
    !isAssistantConversationRole(row.role) ||
    typeof row.content !== "string" ||
    row.content.length === 0 ||
    !isAssistantClientMessageId(row.client_message_id) ||
    typeof row.created_at !== "string" ||
    Number.isNaN(Date.parse(row.created_at))
  ) {
    throw new AssistantConversationStoreError(
      "A stored assistant message was invalid."
    );
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role as AssistantConversationRole,
    content: row.content,
    clientMessageId: row.client_message_id,
    metadata: parseAssistantMessageMetadata(row.metadata),
    createdAt: row.created_at,
  };
}

function mapRows<T>(data: unknown, mapper: (row: unknown) => T): T[] {
  if (!Array.isArray(data)) {
    throw new AssistantConversationStoreError(
      "A stored conversation response was invalid."
    );
  }
  return data.map(mapper);
}

function fail(operation: string, error: ConversationDbError | null): never {
  throw new AssistantConversationStoreError(
    `Assistant conversation ${operation} failed.`,
    error
  );
}

export async function createConversation(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  title: string
): Promise<AssistantConversationSummary> {
  const result = await db
    .from(ASSISTANT_CONVERSATION_TABLE)
    .insert({
      company_id: identity.companyId,
      user_id: identity.userId,
      title,
      title_source: "auto",
    })
    .select(CONVERSATION_COLUMNS)
    .single();

  if (result.error || !result.data) fail("create", result.error);
  return mapConversationRow(result.data);
}

export async function findConversation(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  conversationId: string
): Promise<AssistantConversationSummary | null> {
  if (!isAssistantConversationId(conversationId)) return null;

  const result = await db
    .from(ASSISTANT_CONVERSATION_TABLE)
    .select(CONVERSATION_COLUMNS)
    .eq("id", conversationId)
    .eq("company_id", identity.companyId)
    .eq("user_id", identity.userId)
    .maybeSingle();

  if (result.error) fail("read", result.error);
  if (!result.data) return null;
  return mapConversationRow(result.data);
}

export async function listConversations(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  limit: number = ASSISTANT_CONVERSATION_LIST_LIMIT
): Promise<AssistantConversationSummary[]> {
  const result = await db
    .from(ASSISTANT_CONVERSATION_TABLE)
    .select(CONVERSATION_COLUMNS)
    .eq("company_id", identity.companyId)
    .eq("user_id", identity.userId)
    .order("updated_at", { ascending: false })
    .limit(limit);

  if (result.error) fail("list", result.error);
  return mapRows(result.data, mapConversationRow);
}

export async function findMessageByClientId(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  clientMessageId: string
): Promise<AssistantStoredMessage | null> {
  if (!isAssistantClientMessageId(clientMessageId)) return null;

  const result = await db
    .from(ASSISTANT_MESSAGE_TABLE)
    .select(MESSAGE_COLUMNS)
    .eq("company_id", identity.companyId)
    .eq("user_id", identity.userId)
    .eq("client_message_id", clientMessageId)
    .maybeSingle();

  if (result.error) fail("read message", result.error);
  if (!result.data) return null;
  return mapMessageRow(result.data);
}

export interface AppendMessageInput {
  conversationId: string;
  role: AssistantConversationRole;
  content: string;
  clientMessageId: string;
  metadata?: AssistantMessageMetadata;
}

/**
 * Appends a message idempotently. The unique (company, owner, client message)
 * key means a retried request returns the already-saved message instead of
 * creating a duplicate.
 */
export async function appendMessage(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  input: AppendMessageInput
): Promise<AssistantStoredMessage> {
  const result = await db
    .from(ASSISTANT_MESSAGE_TABLE)
    .insert({
      conversation_id: input.conversationId,
      company_id: identity.companyId,
      user_id: identity.userId,
      role: input.role,
      content: input.content,
      client_message_id: input.clientMessageId,
      metadata: input.metadata ?? {},
    })
    .select(MESSAGE_COLUMNS)
    .single();

  if (!result.error && result.data) {
    return mapMessageRow(result.data);
  }
  if (isUniqueViolation(result.error)) {
    const existing = await findMessageByClientId(
      db,
      identity,
      input.clientMessageId
    );
    if (existing && existing.conversationId === input.conversationId) {
      return existing;
    }
  }
  fail("message save", result.error);
}

export interface ConversationWithMessages {
  conversation: AssistantConversationSummary;
  messages: AssistantStoredMessage[];
}

export async function getConversationWithMessages(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  conversationId: string,
  messageLimit: number = ASSISTANT_CONVERSATION_MESSAGE_LIMIT
): Promise<ConversationWithMessages | null> {
  const conversation = await findConversation(db, identity, conversationId);
  if (!conversation) return null;

  // Fetch the newest messages (bounded) and then present them oldest-first so
  // very long conversations keep the most recent context.
  const result = await db
    .from(ASSISTANT_MESSAGE_TABLE)
    .select(MESSAGE_COLUMNS)
    .eq("conversation_id", conversationId)
    .eq("company_id", identity.companyId)
    .eq("user_id", identity.userId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(messageLimit);

  if (result.error) fail("messages read", result.error);
  return {
    conversation,
    messages: mapRows(result.data, mapMessageRow).reverse(),
  };
}

export async function renameConversation(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  conversationId: string,
  title: string
): Promise<AssistantConversationSummary | null> {
  if (!isAssistantConversationId(conversationId)) return null;

  const result = await db
    .from(ASSISTANT_CONVERSATION_TABLE)
    .update({ title, title_source: "manual" })
    .eq("id", conversationId)
    .eq("company_id", identity.companyId)
    .eq("user_id", identity.userId)
    .select(CONVERSATION_COLUMNS)
    .maybeSingle();

  if (result.error) fail("rename", result.error);
  if (!result.data) return null;
  return mapConversationRow(result.data);
}

export async function touchConversation(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  conversationId: string
): Promise<void> {
  const result = await db
    .from(ASSISTANT_CONVERSATION_TABLE)
    .update({ updated_at: new Date().toISOString() })
    .eq("id", conversationId)
    .eq("company_id", identity.companyId)
    .eq("user_id", identity.userId)
    .select("id")
    .maybeSingle();

  if (result.error) fail("update", result.error);
}

export async function deleteConversation(
  db: ConversationDb,
  identity: AssistantConversationIdentity,
  conversationId: string
): Promise<boolean> {
  if (!isAssistantConversationId(conversationId)) return false;

  const result = await db
    .from(ASSISTANT_CONVERSATION_TABLE)
    .delete()
    .eq("id", conversationId)
    .eq("company_id", identity.companyId)
    .eq("user_id", identity.userId)
    .select("id")
    .maybeSingle();

  if (result.error) fail("delete", result.error);
  return result.data !== null;
}
