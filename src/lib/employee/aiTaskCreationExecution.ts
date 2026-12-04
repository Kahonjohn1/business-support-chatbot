import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApprovalStatus } from "@/lib/employee/operationalTypes";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK_CODE_PATTERN = /^TASK-[A-Z0-9]{8}$/;
const APPROVAL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "approved",
  "rejected",
  "executing",
  "executed",
  "expired",
  "failed",
]);

export interface AiTaskCreationExecutionOutcome {
  ok: boolean;
  executed: boolean;
  skipped: boolean;
  message: string;
  approvalStatus: ApprovalStatus;
  taskId?: string;
  taskCode?: string;
  errorCode?: string;
  auditEventId?: string;
}

export type PersistedAiTaskCreationOutcome =
  | {
      verified: true;
      taskId: string;
      taskCode: string;
      auditEventId: string;
    }
  | {
      verified: false;
      taskCreated: false;
      errorCode: string;
      auditEventId: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApprovalStatus(value: unknown): value is ApprovalStatus {
  return typeof value === "string" && APPROVAL_STATUSES.has(value);
}

export function resolveAiTaskCreationApprovalStatus(
  status: ApprovalStatus,
  expiresAt: string | null | undefined,
  taskId: string | null,
  now: number = Date.now()
): ApprovalStatus {
  if (status !== "approved" || taskId !== null || !expiresAt) return status;
  const expiry = Date.parse(expiresAt);
  return Number.isFinite(expiry) && expiry <= now ? "expired" : status;
}

export function parsePersistedAiTaskCreationOutcome(
  status: ApprovalStatus,
  taskId: string | null,
  value: unknown
): PersistedAiTaskCreationOutcome | null {
  if (!isRecord(value)) return null;
  const auditEventId =
    typeof value.auditEventId === "string" && UUID_PATTERN.test(value.auditEventId)
      ? value.auditEventId
      : null;
  if (
    status === "executed" &&
    value.verified === true &&
    taskId &&
    value.taskId === taskId &&
    UUID_PATTERN.test(taskId) &&
    typeof value.taskCode === "string" &&
    TASK_CODE_PATTERN.test(value.taskCode) &&
    auditEventId
  ) {
    return {
      verified: true,
      taskId,
      taskCode: value.taskCode,
      auditEventId,
    };
  }
  if (
    status === "failed" &&
    taskId === null &&
    value.verified === false &&
    value.taskCreated === false &&
    typeof value.errorCode === "string" &&
    value.errorCode.trim() &&
    auditEventId
  ) {
    return {
      verified: false,
      taskCreated: false,
      errorCode: value.errorCode,
      auditEventId,
    };
  }
  return null;
}

function failure(
  approvalStatus: ApprovalStatus,
  errorCode: string,
  message: string,
  auditEventId?: string
): AiTaskCreationExecutionOutcome {
  return {
    ok: false,
    executed: false,
    skipped: false,
    approvalStatus,
    errorCode,
    message,
    ...(auditEventId ? { auditEventId } : {}),
  };
}

export function parseAiTaskCreationExecutionResult(
  value: unknown
): AiTaskCreationExecutionOutcome | null {
  if (!isRecord(value) || !isApprovalStatus(value.approvalStatus)) return null;
  const auditEventId =
    typeof value.auditEventId === "string" && UUID_PATTERN.test(value.auditEventId)
      ? value.auditEventId
      : null;

  if (value.status === "executed" || value.status === "already_executed") {
    if (
      value.approvalStatus !== "executed" ||
      value.verified !== true ||
      typeof value.taskId !== "string" ||
      !UUID_PATTERN.test(value.taskId) ||
      typeof value.taskCode !== "string" ||
      !TASK_CODE_PATTERN.test(value.taskCode) ||
      !auditEventId
    ) {
      return null;
    }

    const replayed = value.status === "already_executed";
    return {
      ok: true,
      executed: true,
      skipped: replayed,
      approvalStatus: "executed",
      taskId: value.taskId,
      taskCode: value.taskCode,
      auditEventId,
      message: replayed
        ? `Task ${value.taskCode} was already created and verified.`
        : `Task ${value.taskCode} was created and verified.`,
    };
  }

  if (
    value.status === "failed" &&
    value.approvalStatus === "failed" &&
    value.verified === false &&
    value.taskId === null &&
    typeof value.errorCode === "string" &&
    value.errorCode.trim() &&
    typeof value.message === "string" &&
    value.message.trim() &&
    auditEventId
  ) {
    return failure("failed", value.errorCode, value.message, auditEventId);
  }

  if (value.status === "expired" && value.taskId === null && auditEventId) {
    return failure(
      "expired",
      "approval_expired",
      "The approval expired before execution.",
      auditEventId
    );
  }
  if (
    value.status === "rejected" &&
    value.approvalStatus === "rejected" &&
    value.taskId === null &&
    auditEventId
  ) {
    return failure(
      "rejected",
      "approval_rejected",
      "The request was rejected; no task was created.",
      auditEventId
    );
  }
  if (value.status === "not_approved" && value.taskId === null && auditEventId) {
    return failure(
      value.approvalStatus,
      "approval_not_approved",
      "This task request has not been approved; no task was created.",
      auditEventId
    );
  }

  return null;
}

function rpcFailure(message: string): AiTaskCreationExecutionOutcome {
  const normalized = message.toLowerCase();
  if (normalized.includes("expired")) {
    return failure("expired", "approval_expired", "The approval expired before execution.");
  }
  if (normalized.includes("rejected")) {
    return failure("rejected", "approval_rejected", "The request was rejected; no task was created.");
  }
  if (normalized.includes("permission") || normalized.includes("self approval")) {
    return failure(
      "approved",
      "permission_denied",
      "A different authorised Manager or Admin is required to execute this approval."
    );
  }
  if (normalized.includes("not found") || normalized.includes("binding")) {
    return failure(
      "approved",
      "invalid_approval",
      "The approval or its task draft could not be verified; no task was created."
    );
  }
  return failure(
    "approved",
    "task_creation_failed",
    "Approval was recorded, but the approved task could not be verified or created."
  );
}

export async function executeApprovedAiTaskCreation(
  supabase: SupabaseClient,
  approvalId: string
): Promise<AiTaskCreationExecutionOutcome> {
  const result = await supabase.rpc("execute_approved_ai_task_creation", {
    p_approval_id: approvalId,
  });
  if (result.error) return rpcFailure(result.error.message);

  return (
    parseAiTaskCreationExecutionResult(result.data) ??
    failure(
      "approved",
      "execution_unverified",
      "Approval was recorded, but the task execution outcome could not be verified."
    )
  );
}
