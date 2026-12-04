import { NextResponse, type NextRequest } from "next/server";
import { getAssistantToolContext } from "@/lib/employee/assistantToolRuntime";
import {
  canSubmitAiTaskCreationRequest,
  parseAiTaskCreationSubmissionConfirmation,
} from "@/lib/employee/taskCreationContracts";
import { getEmployeeSession } from "@/lib/employee/session";
import { isSameOriginRequest } from "@/lib/http/origin";
import { declaredBodyTooLarge, readBodyWithLimit } from "@/lib/requestBody";
import { createClient } from "@/lib/supabase/server";

const MAX_SUBMISSION_BODY_BYTES = 4 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface SubmissionRpcResult {
  status: string;
  approvalId: string;
  approvalRef: string;
  expiresAt: string;
  snapshotVersion: number;
  auditEventId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(status: number, error: string): Response {
  return NextResponse.json({ error }, { status });
}

function parseSubmissionResult(value: unknown): SubmissionRpcResult | null {
  if (!isRecord(value)) return null;
  if (
    (value.status !== "submitted" && value.status !== "already_submitted") ||
    typeof value.approvalId !== "string" ||
    !UUID_PATTERN.test(value.approvalId) ||
    typeof value.approvalRef !== "string" ||
    !/^appr_[A-Za-z0-9_-]+$/.test(value.approvalRef) ||
    typeof value.expiresAt !== "string" ||
    !Number.isSafeInteger(value.snapshotVersion) ||
    typeof value.snapshotVersion !== "number" ||
    (value.auditEventId !== null &&
      (typeof value.auditEventId !== "string" || !UUID_PATTERN.test(value.auditEventId)))
  ) {
    return null;
  }

  return {
    status: value.status,
    approvalId: value.approvalId,
    approvalRef: value.approvalRef,
    expiresAt: value.expiresAt,
    snapshotVersion: value.snapshotVersion,
    auditEventId: value.auditEventId,
  };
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
  if (!canSubmitAiTaskCreationRequest(context.role)) {
    return errorResponse(403, "Staff, Manager or Admin access is required to submit task drafts.");
  }

  if (!request.headers.get("content-type")?.includes("application/json")) {
    return errorResponse(415, "JSON is required.");
  }
  if (declaredBodyTooLarge(request.headers.get("content-length"), MAX_SUBMISSION_BODY_BYTES)) {
    return errorResponse(413, "The request is too large.");
  }

  const body = await readBodyWithLimit(request.body, MAX_SUBMISSION_BODY_BYTES);
  if (!body.ok) {
    return errorResponse(body.reason === "too-large" ? 413 : 400, "The request could not be read.");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body.bytes));
  } catch {
    return errorResponse(400, "Invalid JSON request body.");
  }

  const confirmation = parseAiTaskCreationSubmissionConfirmation(payload);
  if (!confirmation.ok) {
    return errorResponse(400, confirmation.error);
  }

  const supabase = await createClient();
  const submission = await supabase.rpc("submit_ai_task_creation_request", {
    p_workflow_id: confirmation.value.workflowId,
    p_draft_id: confirmation.value.draftId,
    p_expected_snapshot_hash: confirmation.value.snapshotHash,
    p_expected_snapshot_version: confirmation.value.snapshotVersion,
  });

  if (submission.error) {
    const message = submission.error.message.toLowerCase();
    if (message.includes("authentication")) {
      return errorResponse(401, "Employee authentication is required.");
    }
    if (message.includes("permission") || message.includes("role") || message.includes("staff")) {
      return errorResponse(403, "Staff, Manager or Admin access is required to submit task drafts.");
    }
    if (message.includes("not found")) {
      return errorResponse(404, "The task draft could not be found.");
    }
    if (
      message.includes("expired") ||
      message.includes("no longer") ||
      message.includes("snapshot") ||
      message.includes("conflict")
    ) {
      return errorResponse(409, "The task draft changed or is no longer available for submission.");
    }
    console.error("[employee_assistant] task draft submission RPC failed", {
      code: submission.error.code ?? null,
    });
    return errorResponse(502, "The task draft could not be submitted for approval.");
  }

  const result = parseSubmissionResult(submission.data);
  if (!result) {
    return errorResponse(502, "The task draft submission could not be verified.");
  }

  return NextResponse.json({
    ok: true,
    replayed: result.status === "already_submitted",
    approvalId: result.approvalId,
    approvalRef: result.approvalRef,
    expiresAt: result.expiresAt,
    snapshotVersion: result.snapshotVersion,
    auditEventId: result.auditEventId,
  });
}
