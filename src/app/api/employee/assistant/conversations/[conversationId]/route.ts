import { NextResponse, type NextRequest } from "next/server";
import { canSubmitAiTaskCreationRequest } from "@/lib/employee/taskCreationContracts";
import {
  conversationError,
  conversationSummaryJson,
  resolveAssistantConversationContext,
  storedMessageJson,
} from "@/lib/employee/assistantConversationApi";
import {
  deleteConversation,
  getConversationWithMessages,
  renameConversation,
} from "@/lib/employee/assistantConversationStore";
import {
  isAssistantConversationId,
  normalizeConversationTitle,
} from "@/lib/employee/assistantConversations";
import { isSameOriginRequest } from "@/lib/http/origin";
import { declaredBodyTooLarge, readBodyWithLimit } from "@/lib/requestBody";

const MAX_TITLE_BODY_BYTES = 8 * 1024;

interface ConversationRouteContext {
  params: Promise<{ conversationId: string }>;
}

async function readConversationId(
  context: ConversationRouteContext
): Promise<string | null> {
  const { conversationId } = await context.params;
  return isAssistantConversationId(conversationId) ? conversationId : null;
}

export async function GET(
  _request: NextRequest,
  context: ConversationRouteContext
) {
  const conversationId = await readConversationId(context);
  if (!conversationId) return conversationError(404, "Conversation not found.");

  const auth = await resolveAssistantConversationContext();
  if (!auth.ok) return auth.response;

  try {
    const loaded = await getConversationWithMessages(
      auth.value.db,
      auth.value.identity,
      conversationId
    );
    if (!loaded) return conversationError(404, "Conversation not found.");

    return NextResponse.json({
      conversation: conversationSummaryJson(loaded.conversation),
      messages: loaded.messages.map(storedMessageJson),
      canSubmitTaskDraft: canSubmitAiTaskCreationRequest(
        auth.value.toolContext.role
      ),
    });
  } catch (error) {
    console.error("[employee_assistant] conversation read failed", error);
    return conversationError(500, "The conversation could not be loaded.");
  }
}

export async function PATCH(
  request: NextRequest,
  context: ConversationRouteContext
) {
  if (!isSameOriginRequest(request)) {
    return conversationError(403, "Invalid request origin");
  }

  const conversationId = await readConversationId(context);
  if (!conversationId) return conversationError(404, "Conversation not found.");

  const auth = await resolveAssistantConversationContext();
  if (!auth.ok) return auth.response;

  if (!request.headers.get("content-type")?.includes("application/json")) {
    return conversationError(415, "JSON is required.");
  }
  if (
    declaredBodyTooLarge(
      request.headers.get("content-length"),
      MAX_TITLE_BODY_BYTES
    )
  ) {
    return conversationError(413, "The request is too large.");
  }

  const body = await readBodyWithLimit(request.body, MAX_TITLE_BODY_BYTES);
  if (!body.ok) {
    return conversationError(
      body.reason === "too-large" ? 413 : 400,
      "The request could not be read."
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body.bytes));
  } catch {
    return conversationError(400, "Invalid JSON request body.");
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload) ||
    Object.keys(payload).some((key) => key !== "title") ||
    !("title" in payload)
  ) {
    return conversationError(400, "Invalid conversation title.");
  }

  const title = normalizeConversationTitle((payload as { title: unknown }).title);
  if (!title) return conversationError(400, "Invalid conversation title.");

  try {
    const renamed = await renameConversation(
      auth.value.db,
      auth.value.identity,
      conversationId,
      title
    );
    if (!renamed) return conversationError(404, "Conversation not found.");
    return NextResponse.json({
      conversation: conversationSummaryJson(renamed),
    });
  } catch (error) {
    console.error("[employee_assistant] conversation rename failed", error);
    return conversationError(500, "The conversation could not be renamed.");
  }
}

export async function DELETE(
  request: NextRequest,
  context: ConversationRouteContext
) {
  if (!isSameOriginRequest(request)) {
    return conversationError(403, "Invalid request origin");
  }

  const conversationId = await readConversationId(context);
  if (!conversationId) return conversationError(404, "Conversation not found.");

  const auth = await resolveAssistantConversationContext();
  if (!auth.ok) return auth.response;

  try {
    const deleted = await deleteConversation(
      auth.value.db,
      auth.value.identity,
      conversationId
    );
    if (!deleted) return conversationError(404, "Conversation not found.");
    return NextResponse.json({ deleted: true });
  } catch (error) {
    console.error("[employee_assistant] conversation delete failed", error);
    return conversationError(500, "The conversation could not be deleted.");
  }
}
