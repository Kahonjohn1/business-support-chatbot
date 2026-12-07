import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getEmployeeSession } from "@/lib/employee/session";
import { getAssistantToolContext } from "@/lib/employee/assistantToolRuntime";
import type { AssistantToolContext } from "@/lib/employee/assistantTools";
import type {
  AssistantConversationSummary,
  AssistantStoredMessage,
} from "@/lib/employee/assistantConversations";
import type {
  AssistantConversationIdentity,
  ConversationDb,
} from "@/lib/employee/assistantConversationStore";

export interface AssistantConversationRequestContext {
  identity: AssistantConversationIdentity;
  toolContext: AssistantToolContext;
  db: ConversationDb;
}

export type AssistantConversationContextResult =
  | { ok: true; value: AssistantConversationRequestContext }
  | { ok: false; response: Response };

export function conversationError(status: number, message: string): Response {
  return NextResponse.json({ error: message }, { status });
}

/**
 * Resolves the authenticated employee and their active company, then returns a
 * request-scoped Supabase client. Ownership identity always comes from the
 * server session, never from the request body or URL.
 */
export async function resolveAssistantConversationContext(): Promise<AssistantConversationContextResult> {
  const session = await getEmployeeSession();
  if (!session) {
    return {
      ok: false,
      response: conversationError(401, "Employee authentication is required."),
    };
  }

  const toolContext = await getAssistantToolContext(session);
  if (!toolContext) {
    return {
      ok: false,
      response: conversationError(403, "Active company membership is required."),
    };
  }

  const supabase = await createClient();
  return {
    ok: true,
    value: {
      identity: {
        userId: toolContext.userId,
        companyId: toolContext.companyId,
      },
      toolContext,
      db: supabase as unknown as ConversationDb,
    },
  };
}

export function conversationSummaryJson(value: AssistantConversationSummary) {
  return {
    id: value.id,
    title: value.title,
    titleSource: value.titleSource,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function storedMessageJson(value: AssistantStoredMessage) {
  return {
    id: value.id,
    conversationId: value.conversationId,
    role: value.role,
    content: value.content,
    clientMessageId: value.clientMessageId,
    metadata: value.metadata,
    createdAt: value.createdAt,
  };
}
