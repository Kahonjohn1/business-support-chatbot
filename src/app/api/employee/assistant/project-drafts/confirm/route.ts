import { NextResponse, type NextRequest } from "next/server";
import { handleAiProjectCreationConfirmation } from "@/lib/employee/aiProjectCreationApi";
import {
  confirmAiProjectDraft,
  getAssistantToolContext,
} from "@/lib/employee/assistantToolRuntime";
import { getEmployeeSession } from "@/lib/employee/session";

export async function POST(request: NextRequest) {
  const result = await handleAiProjectCreationConfirmation(request, {
    getSession: getEmployeeSession,
    getContext: getAssistantToolContext,
    confirm: confirmAiProjectDraft,
  });
  return NextResponse.json(result.body, { status: result.status });
}
