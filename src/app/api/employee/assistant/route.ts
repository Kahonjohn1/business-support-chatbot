import { NextResponse, type NextRequest } from "next/server";
import {
  MAX_MESSAGES,
  MAX_MESSAGE_CHARS,
  MAX_TOTAL_CHARS,
} from "@/lib/chatLimits";
import { isSameOriginRequest } from "@/lib/http/origin";
import { declaredBodyTooLarge, readBodyWithLimit } from "@/lib/requestBody";
import { ToolLoopError, type ToolExecutionResult } from "@/lib/toolCalling";
import { getEmployeeSession } from "@/lib/employee/session";
import {
  AssistantConfigError,
  AssistantProviderError,
  AssistantTimeoutError,
  generateEmployeeAssistantAnswer,
} from "@/lib/employee/assistantModel";
import {
  executeEmployeeAssistantTool,
  getAssistantToolContext,
} from "@/lib/employee/assistantToolRuntime";
import type { AssistantChatMessage } from "@/lib/employee/assistantTools";
import {
  canSubmitAiTaskCreationRequest,
  parsePreparedAiTaskDraft,
  type PreparedAiTaskDraft,
} from "@/lib/employee/taskCreationContracts";
import {
  parsePreparedAiProjectDraft,
  type PreparedAiProjectDraft,
} from "@/lib/employee/aiProjectCreationContracts";
import {
  isAssistantClientMessageId,
  isAssistantConversationId,
  type AssistantMessageMetadata,
} from "@/lib/employee/assistantConversations";
import {
  AssistantConversationConflictError,
  AssistantConversationNotFoundError,
  AssistantTurnGenerationError,
  runAssistantConversationTurn,
  type AssistantGeneratedAnswer,
} from "@/lib/employee/assistantConversationService";
import type { ConversationDb } from "@/lib/employee/assistantConversationStore";
import { createClient } from "@/lib/supabase/server";

const MAX_ASSISTANT_BODY_BYTES = 64 * 1024;

interface MessageParseResult {
  ok: true;
  messages: AssistantChatMessage[];
}

function errorResponse(
  status: number,
  message: string,
  extra?: Record<string, unknown>
): Response {
  return NextResponse.json(
    { error: message, retryable: false, ...extra },
    { status }
  );
}

function retryableErrorResponse(
  status: number,
  message: string,
  extra?: Record<string, unknown>
): Response {
  return NextResponse.json(
    { error: message, retryable: true, ...extra },
    { status }
  );
}

function retryableProviderFailure(status: number | undefined): boolean {
  return (
    status === undefined ||
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMessages(value: unknown): MessageParseResult | null {
  if (!isRecord(value) || !Array.isArray(value.messages)) return null;
  if (value.messages.length === 0 || value.messages.length > MAX_MESSAGES) return null;

  const messages: AssistantChatMessage[] = [];
  let totalChars = 0;

  for (const entry of value.messages) {
    if (!isRecord(entry)) return null;
    if (Object.keys(entry).some((key) => key !== "role" && key !== "content")) return null;
    if (entry.role !== "user" && entry.role !== "assistant") return null;
    if (typeof entry.content !== "string") return null;

    const content = entry.content.trim();
    if (!content || content.length > MAX_MESSAGE_CHARS) return null;
    totalChars += content.length;
    if (totalChars > MAX_TOTAL_CHARS) return null;

    messages.push({ role: entry.role, content });
  }

  if (messages[messages.length - 1]?.role !== "user") return null;
  return { ok: true, messages };
}

/** Returns undefined when the field is present but invalid. */
function parseOptionalConversationId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return isAssistantConversationId(value) ? value : undefined;
}

/** Returns undefined when the field is present but invalid. */
function parseOptionalClientMessageId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return isAssistantClientMessageId(value) ? value : undefined;
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return errorResponse(403, "Invalid request origin");
  }

  const session = await getEmployeeSession();
  if (!session) {
    return errorResponse(401, "Employee authentication is required.");
  }

  const context = await getAssistantToolContext(session);
  if (!context) {
    return errorResponse(403, "Active company membership is required.");
  }

  if (!request.headers.get("content-type")?.includes("application/json")) {
    return errorResponse(415, "JSON is required.");
  }
  if (declaredBodyTooLarge(request.headers.get("content-length"), MAX_ASSISTANT_BODY_BYTES)) {
    return errorResponse(413, "The request is too large.");
  }

  const body = await readBodyWithLimit(request.body, MAX_ASSISTANT_BODY_BYTES);
  if (!body.ok) {
    return errorResponse(body.reason === "too-large" ? 413 : 400, "The request could not be read.");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body.bytes));
  } catch {
    return errorResponse(400, "Invalid JSON request body.");
  }

  const parsed = parseMessages(payload);
  if (!parsed) {
    return errorResponse(400, "Invalid assistant conversation.");
  }
  if (
    isRecord(payload) &&
    payload.retryMode !== undefined &&
    typeof payload.retryMode !== "boolean"
  ) {
    return errorResponse(400, "Invalid assistant retry mode.");
  }
  const readOnlyRetry = isRecord(payload) && payload.retryMode === true;

  const conversationId = isRecord(payload)
    ? parseOptionalConversationId(payload.conversationId)
    : null;
  if (conversationId === undefined) {
    return errorResponse(400, "Invalid assistant conversation.");
  }
  const clientMessageId = isRecord(payload)
    ? parseOptionalClientMessageId(payload.clientMessageId)
    : null;
  if (clientMessageId === undefined) {
    return errorResponse(400, "Invalid assistant message.");
  }

  let preparedTaskDraft: PreparedAiTaskDraft | null = null;
  let preparedProjectDraft: PreparedAiProjectDraft | null = null;

  const executeTool = async (
    toolName: string,
    rawArguments: string
  ): Promise<ToolExecutionResult> => {
    const result = await executeEmployeeAssistantTool(context, toolName, rawArguments);
    if (result.ok && toolName === "prepare_task_draft") {
      let draftValue: unknown;
      try {
        draftValue = JSON.parse(result.content);
      } catch {
        console.error("[employee_assistant] prepared task draft response was invalid JSON");
        return { ok: false, error: "The saved task draft could not be verified." };
      }
      const prepared = parsePreparedAiTaskDraft(draftValue);
      if (!prepared.ok) {
        console.error("[employee_assistant] prepared task draft response failed validation");
        return { ok: false, error: "The saved task draft could not be verified." };
      }
      preparedTaskDraft = prepared.value;
    }
    if (result.ok && toolName === "prepare_project_draft") {
      let draftValue: unknown;
      try {
        draftValue = JSON.parse(result.content);
      } catch {
        console.error("[employee_assistant] prepared project draft response was invalid JSON");
        return { ok: false, error: "The saved project draft could not be verified." };
      }
      const prepared = parsePreparedAiProjectDraft(draftValue);
      if (!prepared) {
        console.error("[employee_assistant] prepared project draft response failed validation");
        return { ok: false, error: "The saved project draft could not be verified." };
      }
      preparedProjectDraft = prepared;
    }
    return result;
  };

  const generate = async (
    history: AssistantChatMessage[],
    options: { readOnlyRetry: boolean }
  ): Promise<AssistantGeneratedAnswer> => {
    const answer = await generateEmployeeAssistantAnswer(
      history,
      executeTool,
      request.signal,
      options
    );

    let metadata: AssistantMessageMetadata = {
      usedTools: answer.usedToolNames,
      canSubmitTaskDraft: canSubmitAiTaskCreationRequest(context.role),
    };
    if (preparedTaskDraft) metadata = { ...metadata, preparedTaskDraft };
    if (preparedProjectDraft) metadata = { ...metadata, preparedProjectDraft };

    return {
      content: answer.content,
      usedToolNames: answer.usedToolNames,
      metadata,
    };
  };

  try {
    // Requests without an idempotency key keep the original stateless behavior
    // so older clients continue to work. The workspace always sends a key, which
    // enables private, persisted conversation history.
    if (!clientMessageId) {
      const answer = await generate(parsed.messages, { readOnlyRetry });
      return NextResponse.json({
        message: answer.content,
        usedTools: answer.usedToolNames,
        preparedTaskDraft,
        preparedProjectDraft,
        canSubmitTaskDraft: canSubmitAiTaskCreationRequest(context.role),
      });
    }

    const supabase = await createClient();
    const result = await runAssistantConversationTurn({
      db: supabase as unknown as ConversationDb,
      identity: { userId: context.userId, companyId: context.companyId },
      request: {
        conversationId: conversationId ?? null,
        clientMessageId,
        newUserContent: parsed.messages[parsed.messages.length - 1].content,
        readOnlyRetry,
      },
      generate,
    });

    const metadata = result.assistantMessage.metadata;
    let replayTaskDraft: PreparedAiTaskDraft | null = null;
    if (metadata.preparedTaskDraft !== undefined) {
      const prepared = parsePreparedAiTaskDraft(metadata.preparedTaskDraft);
      if (prepared.ok) replayTaskDraft = prepared.value;
    }
    const replayProjectDraft =
      metadata.preparedProjectDraft !== undefined
        ? parsePreparedAiProjectDraft(metadata.preparedProjectDraft)
        : null;

    return NextResponse.json({
      message: result.assistantMessage.content,
      usedTools: metadata.usedTools ?? [],
      preparedTaskDraft: replayTaskDraft,
      preparedProjectDraft: replayProjectDraft,
      canSubmitTaskDraft: canSubmitAiTaskCreationRequest(context.role),
      conversationId: result.conversation.id,
      messageId: result.assistantMessage.id,
      clientMessageId,
    });
  } catch (error) {
    const extra =
      error instanceof AssistantTurnGenerationError
        ? { conversationId: error.conversationId }
        : undefined;
    const cause =
      error instanceof AssistantTurnGenerationError ? error.cause : error;

    if (error instanceof AssistantConversationNotFoundError) {
      return errorResponse(404, error.message);
    }
    if (error instanceof AssistantConversationConflictError) {
      return errorResponse(400, error.message);
    }
    if (cause instanceof AssistantConfigError) {
      return errorResponse(500, cause.message, extra);
    }
    if (cause instanceof AssistantTimeoutError) {
      return retryableErrorResponse(
        504,
        "The assistant request timed out.",
        extra
      );
    }
    if (cause instanceof AssistantProviderError) {
      const response = retryableProviderFailure(cause.status)
        ? retryableErrorResponse
        : errorResponse;
      return response(
        cause.status === 429 ? 429 : 502,
        "The assistant service request failed.",
        extra
      );
    }
    if (cause instanceof ToolLoopError) {
      return retryableErrorResponse(
        502,
        "The assistant could not complete a grounded answer.",
        extra
      );
    }
    return retryableErrorResponse(500, "The assistant request failed.", extra);
  }
}
