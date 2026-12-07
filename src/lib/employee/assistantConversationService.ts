import { MAX_MESSAGE_CHARS, MAX_TOTAL_CHARS } from "@/lib/chatLimits";
import type { AssistantChatMessage } from "@/lib/employee/assistantTools";
import {
  ASSISTANT_CONTEXT_MESSAGE_LIMIT,
  assistantReplyClientMessageId,
  generateConversationTitle,
  isAssistantClientMessageId,
  type AssistantConversationSummary,
  type AssistantMessageMetadata,
  type AssistantStoredMessage,
} from "@/lib/employee/assistantConversations";
import {
  appendMessage,
  createConversation,
  findMessageByClientId,
  getConversationWithMessages,
  touchConversation,
  type AssistantConversationIdentity,
  type ConversationDb,
} from "@/lib/employee/assistantConversationStore";

export class AssistantConversationNotFoundError extends Error {
  constructor() {
    super("Conversation not found.");
    this.name = "AssistantConversationNotFoundError";
  }
}

export class AssistantConversationConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantConversationConflictError";
  }
}

export class AssistantTurnGenerationError extends Error {
  readonly conversationId: string;

  constructor(conversationId: string, cause: unknown) {
    super("The assistant could not answer right now.", { cause });
    this.name = "AssistantTurnGenerationError";
    this.conversationId = conversationId;
  }
}

export interface AssistantGeneratedAnswer {
  content: string;
  usedToolNames: string[];
  metadata: AssistantMessageMetadata;
}

export interface AssistantTurnRequest {
  conversationId: string | null;
  clientMessageId: string;
  newUserContent: string;
  readOnlyRetry: boolean;
}

export interface AssistantTurnResult {
  conversation: AssistantConversationSummary;
  userMessage: AssistantStoredMessage;
  assistantMessage: AssistantStoredMessage;
  replayed: boolean;
}

export interface RunAssistantTurnOptions {
  db: ConversationDb;
  identity: AssistantConversationIdentity;
  request: AssistantTurnRequest;
  generate(
    history: AssistantChatMessage[],
    options: { readOnlyRetry: boolean }
  ): Promise<AssistantGeneratedAnswer>;
}

function toHistory(messages: AssistantStoredMessage[]): AssistantChatMessage[] {
  const recent = messages.slice(-ASSISTANT_CONTEXT_MESSAGE_LIMIT);
  let totalChars = recent.reduce(
    (total, message) => total + message.content.length,
    0
  );
  let start = 0;
  // Keep the newest turns within the model's total-char budget while always
  // retaining the current user turn at the end of the transcript.
  while (start < recent.length - 1 && totalChars > MAX_TOTAL_CHARS) {
    totalChars -= recent[start].content.length;
    start += 1;
  }
  return recent.slice(start).map((message) => ({
    role: message.role,
    content: message.content,
  }));
}

/**
 * Runs one assistant turn against persisted history. The server, not the
 * client, decides which messages form the conversation. The request's message
 * list is only used to validate the new user turn; previously saved transcript
 * content is never treated as proof that an action succeeded, because every
 * tool still runs through the existing authorization and approval checks.
 */
export async function runAssistantConversationTurn(
  options: RunAssistantTurnOptions
): Promise<AssistantTurnResult> {
  const { db, identity, request } = options;

  const content = request.newUserContent.trim();
  if (!content || content.length > MAX_MESSAGE_CHARS) {
    throw new AssistantConversationConflictError(
      "The assistant message was invalid."
    );
  }
  if (!isAssistantClientMessageId(request.clientMessageId)) {
    throw new AssistantConversationConflictError(
      "The assistant message could not be verified."
    );
  }

  let conversationId = request.conversationId;
  let existingUserMessage: AssistantStoredMessage | null = null;

  if (!conversationId) {
    // A retried first turn may have already been saved before its response was
    // lost. Resolve the conversation from the idempotency key so the retry
    // does not fork into a second transcript.
    const existing = await findMessageByClientId(
      db,
      identity,
      request.clientMessageId
    );
    if (existing) {
      if (existing.role !== "user") {
        throw new AssistantConversationConflictError(
          "The assistant message could not be verified."
        );
      }
      existingUserMessage = existing;
      conversationId = existing.conversationId;
    }
  }

  let conversation: AssistantConversationSummary | null = null;
  if (conversationId) {
    const loaded = await getConversationWithMessages(
      db,
      identity,
      conversationId
    );
    if (!loaded) throw new AssistantConversationNotFoundError();
    conversation = loaded.conversation;
  }

  if (!conversation) {
    conversation = await createConversation(
      db,
      identity,
      generateConversationTitle(content)
    );
  }

  const assistantClientMessageId = assistantReplyClientMessageId(
    request.clientMessageId
  );

  // If this turn's reply was already persisted, return it rather than calling
  // the model again. This keeps retries from producing duplicate messages.
  const existingAssistant = await findMessageByClientId(
    db,
    identity,
    assistantClientMessageId
  );
  if (existingAssistant) {
    if (existingAssistant.conversationId !== conversation.id) {
      throw new AssistantConversationConflictError(
        "The assistant message could not be verified."
      );
    }
    const userMessage =
      existingUserMessage ??
      (await findMessageByClientId(db, identity, request.clientMessageId));
    if (!userMessage || userMessage.conversationId !== conversation.id) {
      throw new AssistantConversationConflictError(
        "The assistant message could not be verified."
      );
    }
    return {
      conversation,
      userMessage,
      assistantMessage: existingAssistant,
      replayed: true,
    };
  }

  if (!existingUserMessage) {
    existingUserMessage = await findMessageByClientId(
      db,
      identity,
      request.clientMessageId
    );
  }
  if (existingUserMessage) {
    if (
      existingUserMessage.conversationId !== conversation.id ||
      existingUserMessage.role !== "user" ||
      existingUserMessage.content !== content
    ) {
      throw new AssistantConversationConflictError(
        "The assistant message could not be verified."
      );
    }
  } else {
    existingUserMessage = await appendMessage(db, identity, {
      conversationId: conversation.id,
      role: "user",
      content,
      clientMessageId: request.clientMessageId,
    });
  }

  // Reload the canonical transcript after saving the user turn so the model
  // always receives the ordering and content stored on the server.
  const canonical = await getConversationWithMessages(
    db,
    identity,
    conversation.id
  );
  if (!canonical) throw new AssistantConversationNotFoundError();
  conversation = canonical.conversation;

  const history = toHistory(canonical.messages);
  if (history.length === 0 || history[history.length - 1]?.role !== "user") {
    throw new AssistantConversationConflictError(
      "The assistant message could not be verified."
    );
  }

  let answer: AssistantGeneratedAnswer;
  try {
    answer = await options.generate(history, {
      readOnlyRetry: request.readOnlyRetry,
    });
  } catch (error) {
    throw new AssistantTurnGenerationError(conversation.id, error);
  }

  const assistantMessage = await appendMessage(db, identity, {
    conversationId: conversation.id,
    role: "assistant",
    content: answer.content,
    clientMessageId: assistantClientMessageId,
    metadata: answer.metadata,
  });

  await touchConversation(db, identity, conversation.id);

  return {
    conversation,
    userMessage: existingUserMessage,
    assistantMessage,
    replayed: false,
  };
}
