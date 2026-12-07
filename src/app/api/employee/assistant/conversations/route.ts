import { NextResponse } from "next/server";
import {
  conversationError,
  conversationSummaryJson,
  resolveAssistantConversationContext,
} from "@/lib/employee/assistantConversationApi";
import { listConversations } from "@/lib/employee/assistantConversationStore";

export async function GET() {
  const auth = await resolveAssistantConversationContext();
  if (!auth.ok) return auth.response;

  try {
    const conversations = await listConversations(
      auth.value.db,
      auth.value.identity
    );
    return NextResponse.json({
      conversations: conversations.map(conversationSummaryJson),
    });
  } catch (error) {
    console.error("[employee_assistant] conversation list failed", error);
    return conversationError(500, "The conversation history could not be loaded.");
  }
}
