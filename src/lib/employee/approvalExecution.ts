import type { SupabaseClient } from "@supabase/supabase-js";
import {
  assertToolExecutionAllowed,
  parseAssistantToolArguments,
  type AssistantToolContext,
} from "@/lib/employee/assistantTools";
import type { ApprovalStatus, TaskStatus } from "@/lib/employee/operationalTypes";

export type ApprovalExecutionContext = AssistantToolContext;

export interface ApprovalExecutionRow {
  id: string;
  approval_ref?: string | null;
  request_id?: string | null;
  tool_name?: string | null;
  raw_arguments?: string | null;
  details?: unknown;
  status?: ApprovalStatus | null;
  expires_at?: string | null;
  task_id?: string | null;
  user_id?: string | null;
}

export interface ApprovalExecutionPayload {
  taskId: string;
  fromStatus: TaskStatus | null;
  toStatus: TaskStatus;
}

export interface ApprovalExecutionOutcome {
  ok: boolean;
  status: number;
  message: string;
  approvalStatus: ApprovalStatus;
  executed: boolean;
  skipped: boolean;
  errorCode?: string;
  failureReason?: string;
  taskId?: string;
  fromStatus?: TaskStatus | null;
  toStatus?: TaskStatus;
  verifiedStatus?: TaskStatus;
}

export interface ApprovalAuditInput {
  action: "permission_check" | "tool_dispatch" | "tool_execution";
  outcome: "permitted" | "denied" | "executed" | "failed";
  operation: string;
  toolName?: string;
  details: Record<string, unknown>;
  requiredPermission?: string;
  permissionAllowed?: boolean;
  errorCode?: string;
  approvalId?: string | null;
  requestId?: string | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TASK_STATUSES: ReadonlySet<string> = new Set(["todo", "in_progress", "done"]);
const REVIEW_EMPLOYEE_ROLES: ReadonlySet<string> = new Set(["manager", "admin"]);
const REVIEW_COMPANY_ROLES: ReadonlySet<string> = new Set([
  "owner",
  "admin",
  "operator",
  "viewer",
]);
const activeExecutions = new Set<string>();

const failureReasons: Record<string, string> = {
  invalid_approval: "The approval record could not be read.",
  self_approval_not_allowed: "You cannot execute your own approval request.",
  permission_denied: "You are not allowed to execute this approval.",
  approval_not_approved: "The approval is not approved for execution.",
  approval_expired: "The approval request has expired.",
  invalid_approval_payload: "The approval payload did not match a task status change.",
  duplicate_execution: "The approved action is already being processed.",
  already_completed: "The approved action was already completed.",
  approval_execution_begin_failed: "The approved action could not be started.",
  task_access_denied: "The authorised task was not available.",
  task_changed_since_approval: "The task changed after approval, so the status change was not applied.",
  task_status_update_failed: "The task status could not be updated.",
  task_status_verification_failed: "The task status could not be verified.",
  approval_execution_completion_failed: "The task status changed, but approval completion could not be recorded.",
  approval_execution_failed: "The approved action could not be completed.",
};

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function taskStatus(value: unknown): TaskStatus | null {
  return typeof value === "string" && TASK_STATUSES.has(value) ? (value as TaskStatus) : null;
}

function failureReasonFor(code: string): string {
  return failureReasons[code] ?? failureReasons.approval_execution_failed;
}

export function canActorReviewApproval(
  context: ApprovalExecutionContext,
  row: ApprovalExecutionRow
): boolean {
  if (!isUuid(context.userId) || !isUuid(context.companyId) || !isUuid(row.user_id)) {
    return false;
  }
  if (context.userId === row.user_id) {
    return false;
  }
  return (
    REVIEW_EMPLOYEE_ROLES.has(context.role) && REVIEW_COMPANY_ROLES.has(context.companyRole)
  );
}

export function parseApprovalExecutionPayload(
  row: ApprovalExecutionRow
): { ok: true; value: ApprovalExecutionPayload } | { ok: false; errorCode: string } {
  if (row.tool_name !== "request_task_status_change") {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }
  if (typeof row.raw_arguments !== "string") {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }

  const parsed = parseAssistantToolArguments("request_task_status_change", row.raw_arguments);
  if (!parsed.ok || parsed.args.tool !== "request_task_status_change") {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }
  const rawArgumentsTaskId = parsed.args.taskId;
  if (!isUuid(rawArgumentsTaskId)) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }

  const details = isRecord(row.details) ? row.details : null;
  const detailsTaskId = details?.taskId;
  if (!isUuid(detailsTaskId) || detailsTaskId !== rawArgumentsTaskId) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }
  if (
    row.task_id !== null &&
    row.task_id !== undefined &&
    (!isUuid(row.task_id) || row.task_id !== rawArgumentsTaskId)
  ) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }

  const toStatus = taskStatus(details?.toStatus);
  if (!toStatus || toStatus !== parsed.args.status) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }
  const rawFromStatus = details?.fromStatus ?? null;
  const fromStatus = rawFromStatus === null ? null : taskStatus(rawFromStatus);
  if (rawFromStatus !== null && !fromStatus) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }

  return {
    ok: true,
    value: { taskId: rawArgumentsTaskId, fromStatus, toStatus },
  };
}

export async function recordApprovalAuditEvent(
  supabase: SupabaseClient,
  context: ApprovalExecutionContext,
  input: ApprovalAuditInput
): Promise<boolean> {
  if (!isUuid(context.companyId)) {
    return false;
  }
  try {
    const { error } = await supabase.rpc("record_audit_event", {
      p_company_id: context.companyId,
      p_action: input.action,
      p_outcome: input.outcome,
      p_request_id: input.requestId ?? null,
      p_tool_name: input.toolName ?? "request_task_status_change",
      p_operation: input.operation,
      p_permission_allowed: input.permissionAllowed ?? null,
      p_required_permission: input.requiredPermission ?? null,
      p_approval_id: input.approvalId ?? null,
      p_error_code: input.errorCode ?? null,
      p_duration_ms: null,
      p_details: input.details,
    });
    return !error;
  } catch {
    return false;
  }
}

async function auditOutcome(
  supabase: SupabaseClient,
  context: ApprovalExecutionContext,
  row: ApprovalExecutionRow,
  input: Omit<ApprovalAuditInput, "details"> & { details?: Record<string, unknown> }
): Promise<void> {
  await recordApprovalAuditEvent(supabase, context, {
    action: input.action,
    outcome: input.outcome,
    operation: input.operation,
    errorCode: input.errorCode,
    permissionAllowed: input.permissionAllowed,
    requiredPermission: input.requiredPermission,
    approvalId: isUuid(row.id) ? row.id : null,
    requestId: row.request_id ?? null,
    details: {
      approvalId: row.id,
      approvalRef: row.approval_ref ?? null,
      approvalOwnerId: row.user_id ?? null,
      reviewerUserId: context.userId,
      reviewerEmployeeRole: context.role,
      reviewerCompanyRole: context.companyRole,
      ...(input.details ?? {}),
    },
  });
}

async function loadTaskStatus(
  supabase: SupabaseClient,
  taskId: string
): Promise<{ ok: true; status: TaskStatus } | { ok: false; errorCode: string }> {
  const { data, error } = await supabase
    .from("tasks")
    .select("id, status")
    .eq("id", taskId)
    .maybeSingle();

  if (error) return { ok: false, errorCode: "task_access_denied" };
  const status = taskStatus((data as { status?: unknown } | null)?.status);
  if (!status) return { ok: false, errorCode: "task_access_denied" };
  return { ok: true, status };
}

async function updateTaskStatus(
  supabase: SupabaseClient,
  taskId: string,
  status: TaskStatus
): Promise<{ ok: true; status: TaskStatus } | { ok: false; errorCode: string }> {
  const { data, error } = await supabase
    .from("tasks")
    .update({ status })
    .eq("id", taskId)
    .select("id, status")
    .maybeSingle();

  if (error) return { ok: false, errorCode: "task_status_update_failed" };
  const updatedStatus = taskStatus((data as { status?: unknown } | null)?.status);
  if (!updatedStatus) return { ok: false, errorCode: "task_status_update_failed" };
  return { ok: true, status: updatedStatus };
}

function outcome(
  approvalStatus: ApprovalStatus,
  partial: Omit<ApprovalExecutionOutcome, "approvalStatus">
): ApprovalExecutionOutcome {
  return { approvalStatus, ...partial };
}

function failed(
  approvalStatus: ApprovalStatus,
  errorCode: string,
  status = 502
): ApprovalExecutionOutcome {
  return outcome(approvalStatus, {
    ok: false,
    status,
    message: failureReasonFor(errorCode),
    executed: false,
    skipped: false,
    errorCode,
    failureReason: failureReasonFor(errorCode),
  });
}

export async function executeApprovedTaskStatusChange(
  supabase: SupabaseClient,
  context: ApprovalExecutionContext,
  row: ApprovalExecutionRow
): Promise<ApprovalExecutionOutcome> {
  const approvalStatus = row.status ?? "pending";
  if (!isUuid(row.id)) {
    return failed(approvalStatus, "invalid_approval", 400);
  }
  if (!canActorReviewApproval(context, row)) {
    const errorCode = row.user_id === context.userId
      ? "self_approval_not_allowed"
      : "permission_denied";
    await auditOutcome(supabase, context, row, {
      action: "permission_check",
      outcome: "denied",
      operation: "approval_execution_permission",
      errorCode,
      permissionAllowed: false,
      requiredPermission: "approvals:review",
    });
    return failed(approvalStatus, errorCode, 403);
  }
  if (activeExecutions.has(row.id)) {
    await auditOutcome(supabase, context, row, {
      action: "tool_dispatch",
      outcome: "denied",
      operation: "approval_execution_duplicate",
      errorCode: "duplicate_execution",
    });
    return outcome("executing", {
      ok: true,
      status: 200,
      message: failureReasonFor("duplicate_execution"),
      executed: false,
      skipped: true,
      errorCode: "duplicate_execution",
      failureReason: failureReasonFor("duplicate_execution"),
    });
  }

  activeExecutions.add(row.id);
  try {
    const authorization = assertToolExecutionAllowed(
      context,
      "request_task_status_change",
      approvalStatus
    );
    if (!authorization.ok) {
      await auditOutcome(supabase, context, row, {
        action: "permission_check",
        outcome: "denied",
        operation: "approval_execution_permission",
        errorCode: "permission_denied",
        permissionAllowed: false,
        requiredPermission: "tasks:manage",
      });
      return failed(approvalStatus, "permission_denied", 403);
    }

    if (approvalStatus !== "approved") {
      await auditOutcome(supabase, context, row, {
        action: "tool_dispatch",
        outcome: "denied",
        operation: "approval_execution_unapproved",
        errorCode: "approval_not_approved",
      });
      return failed(approvalStatus, "approval_not_approved", 409);
    }

    if (row.expires_at && Date.now() >= new Date(row.expires_at).getTime()) {
      await auditOutcome(supabase, context, row, {
        action: "tool_dispatch",
        outcome: "denied",
        operation: "approval_execution_expired",
        errorCode: "approval_expired",
      });
      return failed(approvalStatus, "approval_expired", 409);
    }

    const payloadResult = parseApprovalExecutionPayload(row);
    if (!payloadResult.ok) {
      await auditOutcome(supabase, context, row, {
        action: "tool_dispatch",
        outcome: "denied",
        operation: "approval_execution_payload_check",
        errorCode: payloadResult.errorCode,
      });
      return failed(approvalStatus, payloadResult.errorCode, 409);
    }
    const payload = payloadResult.value;

    await auditOutcome(supabase, context, row, {
      action: "permission_check",
      outcome: "permitted",
      operation: "approval_execution_attempt",
      permissionAllowed: true,
      requiredPermission: "tasks:manage",
    });

    const begin = await supabase.rpc("begin_company_approval_execution", {
      p_approval_id: row.id,
    });
    if (begin.error) {
      if (begin.error.message.toLowerCase().includes("already in progress")) {
        await auditOutcome(supabase, context, row, {
          action: "tool_dispatch",
          outcome: "denied",
          operation: "approval_execution_duplicate",
          errorCode: "duplicate_execution",
        });
        return outcome("executing", {
          ok: true,
          status: 200,
          message: failureReasonFor("duplicate_execution"),
          executed: false,
          skipped: true,
          errorCode: "duplicate_execution",
          failureReason: failureReasonFor("duplicate_execution"),
        });
      }
      await auditOutcome(supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "approval_execution_begin",
        errorCode: "approval_execution_begin_failed",
      });
      return failed(approvalStatus, "approval_execution_begin_failed");
    }

    const beginRow = begin.data as { status?: ApprovalStatus } | null;
    if (beginRow?.status === "executed" || beginRow?.status === "failed") {
      await auditOutcome(supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "approval_execution_duplicate",
        errorCode: "already_completed",
      });
      return outcome(beginRow.status, {
        ok: true,
        status: 200,
        message: failureReasonFor("already_completed"),
        executed: false,
        skipped: true,
        errorCode: "already_completed",
        failureReason: failureReasonFor("already_completed"),
      });
    }
    if (beginRow?.status !== "executing") {
      await auditOutcome(supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "approval_execution_begin",
        errorCode: "approval_execution_begin_failed",
      });
      return failed(approvalStatus, "approval_execution_begin_failed");
    }

    const before = await loadTaskStatus(supabase, payload.taskId);
    if (!before.ok) {
      await completeFailed(supabase, context, row, payload, before.errorCode);
      return failed("executing", before.errorCode, 403);
    }

    if (before.status !== payload.toStatus) {
      if (payload.fromStatus && before.status !== payload.fromStatus) {
        await completeFailed(supabase, context, row, payload, "task_changed_since_approval");
        return failed("executing", "task_changed_since_approval", 409);
      }

      const updated = await updateTaskStatus(supabase, payload.taskId, payload.toStatus);
      if (!updated.ok) {
        await completeFailed(supabase, context, row, payload, updated.errorCode);
        return failed("executing", updated.errorCode);
      }
    }

    const verified = await loadTaskStatus(supabase, payload.taskId);
    if (!verified.ok || verified.status !== payload.toStatus) {
      await completeFailed(supabase, context, row, payload, "task_status_verification_failed");
      return failed("executing", "task_status_verification_failed");
    }

    const executionResult = {
      taskId: payload.taskId,
      fromStatus: payload.fromStatus,
      toStatus: payload.toStatus,
      verifiedStatus: verified.status,
      alreadyMatched: before.status === payload.toStatus,
    };
    const complete = await supabase.rpc("complete_company_approval_execution", {
      p_approval_id: row.id,
      p_execution_result: executionResult,
      p_failure_reason: null,
    });
    const completeRow = complete.data as { status?: ApprovalStatus } | null;
    if (complete.error || completeRow?.status !== "executed") {
      await auditOutcome(supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "approval_execution_completion",
        errorCode: "approval_execution_completion_failed",
      });
      return failed("executing", "approval_execution_completion_failed");
    }

    await auditOutcome(supabase, context, row, {
      action: "tool_execution",
      outcome: "executed",
      operation: "approval_execution",
      details: {
        taskId: payload.taskId,
        fromStatus: payload.fromStatus,
        toStatus: payload.toStatus,
        verifiedStatus: verified.status,
      },
    });

    return outcome("executed", {
      ok: true,
      status: 200,
      message: "The approved status change was applied and verified.",
      executed: true,
      skipped: false,
      taskId: payload.taskId,
      fromStatus: payload.fromStatus,
      toStatus: payload.toStatus,
      verifiedStatus: verified.status,
    });
  } catch {
    await auditOutcome(supabase, context, row, {
      action: "tool_execution",
      outcome: "failed",
      operation: "approval_execution",
      errorCode: "approval_execution_failed",
    });
    return failed(approvalStatus, "approval_execution_failed");
  } finally {
    activeExecutions.delete(row.id);
  }
}

async function completeFailed(
  supabase: SupabaseClient,
  context: ApprovalExecutionContext,
  row: ApprovalExecutionRow,
  payload: ApprovalExecutionPayload,
  errorCode: string
): Promise<void> {
  const failureReason = failureReasonFor(errorCode);
  await supabase.rpc("complete_company_approval_execution", {
    p_approval_id: row.id,
    p_execution_result: {
      taskId: payload.taskId,
      toStatus: payload.toStatus,
    },
    p_failure_reason: failureReason,
  });
  await auditOutcome(supabase, context, row, {
    action: "tool_execution",
    outcome: "failed",
    operation: "approval_execution",
    errorCode,
  });
}
