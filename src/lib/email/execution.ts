import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  canActorReviewApproval,
  recordApprovalAuditEvent,
  type ApprovalExecutionContext,
  type ApprovalExecutionRow,
} from "@/lib/employee/approvalExecution";
import { assertToolExecutionAllowed } from "@/lib/employee/assistantTools";
import { getAuthorizedEmailAccount, hasActiveCompanyMembership } from "./accounts.ts";
import { parseEmailApprovalPayload } from "./approval.ts";
import { getEmailProviderConfig } from "./config.ts";
import { getUsableAccessToken } from "./oauth.ts";
import { EMAIL_PROVIDER_ADAPTERS } from "./providers/index.ts";
import { EmailProviderError, type EmailOAuthConfig, type EmailFetch, type EmailDeliveryState } from "./types.ts";
import { sha256Text } from "./validation.ts";

export interface EmailExecutionOutcome {
  ok: boolean;
  status: number;
  message: string;
  approvalStatus: "approved" | "executing" | "executed" | "failed" | "expired";
  executed: boolean;
  skipped: boolean;
  errorCode?: string;
  failureReason?: string;
  emailSendId?: string;
  providerMessageId?: string | null;
  deliveryState?: EmailDeliveryState;
  reconciliationRequired?: boolean;
}

interface ExecuteOptions {
  config?: EmailOAuthConfig;
  fetchImpl?: EmailFetch;
}

interface ExistingSend {
  id: string;
  status: string | null;
  provider_message_id: string | null;
}

const activeExecutions = new Set<string>();

const failureReasons: Record<string, string> = {
  invalid_approval: "The approval record could not be read.",
  self_approval_not_allowed: "You cannot execute your own approval request.",
  permission_denied: "You are not allowed to execute this approval.",
  approval_not_approved: "The approval is not approved for execution.",
  approval_expired: "The approval request has expired.",
  invalid_approval_payload: "The approval payload did not match an authorised email draft.",
  duplicate_execution: "The approved email is already being processed.",
  email_account_not_authorised: "The email account is no longer authorised.",
  email_account_changed_since_approval: "The email account changed after approval, so the email was not sent.",
  email_provider_not_configured: "The email provider is not configured.",
  approval_execution_begin_failed: "The approved email could not be started.",
  email_send_record_failed: "The approved email could not be recorded.",
  email_send_attempt_failed: "The approved email could not be started.",
  provider_contact_marker_failed: "The email provider contact could not be recorded.",
  email_delivery_failed: "The email provider rejected the message.",
  email_delivery_uncertain: "The email provider did not confirm delivery, so the message was not retried.",
  email_send_record_update_failed: "The delivery result could not be recorded, so verification is required.",
  approval_execution_completion_failed: "The email send completed, but approval completion could not be recorded.",
  audit_write_failed: "The security audit could not be recorded.",
  approval_execution_failed: "The approved email could not be completed.",
};

function failureReasonFor(code: string): string {
  return failureReasons[code] ?? failureReasons.approval_execution_failed;
}

export function emailExecutionDecisionMessage(
  execution: Pick<
    EmailExecutionOutcome,
    "ok" | "executed" | "skipped" | "message" | "deliveryState" | "reconciliationRequired"
  >
): string {
  if (execution.ok && execution.executed) return "Approval approved and the email was sent.";
  if (execution.ok && execution.skipped) return `Approval approved. ${execution.message}`;
  if (execution.deliveryState === "accepted") {
    return "Approval approved. The provider accepted the email, but final verification could not be recorded.";
  }
  if (execution.deliveryState === "uncertain") {
    return execution.reconciliationRequired
      ? "Approval approved, but delivery could not be confirmed; recovery will verify before retrying."
      : "Approval approved, but delivery could not be confirmed and was not retried.";
  }
  return "Approval approved, but the email was not sent.";
}

function outcome(
  approvalStatus: EmailExecutionOutcome["approvalStatus"],
  partial: Omit<EmailExecutionOutcome, "approvalStatus">
): EmailExecutionOutcome {
  return { approvalStatus, ...partial };
}

function failed(
  approvalStatus: EmailExecutionOutcome["approvalStatus"],
  errorCode: string,
  status = 502,
  extra: Partial<EmailExecutionOutcome> = {}
): EmailExecutionOutcome {
  return outcome(approvalStatus, {
    ok: false,
    status,
    message: failureReasonFor(errorCode),
    executed: false,
    skipped: false,
    errorCode,
    failureReason: failureReasonFor(errorCode),
    ...extra,
  });
}

function skipped(
  approvalStatus: EmailExecutionOutcome["approvalStatus"],
  message: string,
  extra: Partial<EmailExecutionOutcome> = {}
): EmailExecutionOutcome {
  return outcome(approvalStatus, {
    ok: true,
    status: 200,
    message,
    executed: false,
    skipped: true,
    ...extra,
  });
}

async function audit(
  supabase: SupabaseClient,
  context: ApprovalExecutionContext,
  row: ApprovalExecutionRow,
  input: {
    action: "permission_check" | "tool_dispatch" | "tool_execution";
    outcome: "permitted" | "denied" | "executed" | "failed";
    operation: string;
    errorCode?: string;
    details?: Record<string, unknown>;
  }
): Promise<boolean> {
  return recordApprovalAuditEvent(supabase, context, {
    action: input.action,
    outcome: input.outcome,
    operation: input.operation,
    toolName: "send_email",
    errorCode: input.errorCode,
    details: {
      approvalId: row.id,
      approvalRef: row.approval_ref ?? null,
      reviewerUserId: context.userId,
      reviewerEmployeeRole: context.role,
      reviewerCompanyRole: context.companyRole,
      ...(input.details ?? {}),
    },
  });
}

async function auditAndFail(
  approvalStatus: EmailExecutionOutcome["approvalStatus"],
  supabase: SupabaseClient,
  context: ApprovalExecutionContext,
  row: ApprovalExecutionRow,
  input: {
    action: "permission_check" | "tool_dispatch" | "tool_execution";
    outcome: "permitted" | "denied" | "executed" | "failed";
    operation: string;
    errorCode?: string;
    details?: Record<string, unknown>;
  }
): Promise<EmailExecutionOutcome | null> {
  const recorded = await audit(supabase, context, row, input);
  return recorded ? null : failed(approvalStatus, "audit_write_failed");
}

async function complete(
  supabase: SupabaseClient,
  approvalId: string,
  executionResult: Record<string, unknown>,
  failureReason: string | null
): Promise<boolean> {
  const result = await supabase.rpc("complete_company_approval_execution", {
    p_approval_id: approvalId,
    p_execution_result: executionResult,
    p_failure_reason: failureReason,
  });
  const expectedStatus = failureReason ? "failed" : "executed";
  const status = (result.data as { status?: unknown } | null)?.status;
  return !result.error && status === expectedStatus;
}

interface EmailAttemptActor {
  userId: string;
  companyId: string;
}

async function acquireAttempt(
  supabase: SupabaseClient,
  actor: EmailAttemptActor,
  emailSendId: string,
  attemptId: string,
  reason: "initial" | "retry" = "initial"
): Promise<boolean> {
  const result = await supabase.rpc("acquire_email_send_attempt", {
    p_email_send_id: emailSendId,
    p_attempt_id: attemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
    p_lease_seconds: 300,
    p_reason: reason,
  });
  const data = result.data as { status?: unknown } | null;
  return !result.error && (data?.status === "acquired" || data?.status === "renewed");
}

async function markProviderContacted(
  supabase: SupabaseClient,
  actor: EmailAttemptActor,
  emailSendId: string,
  attemptId: string
): Promise<boolean> {
  const result = await supabase.rpc("mark_email_send_provider_contacted", {
    p_email_send_id: emailSendId,
    p_attempt_id: attemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
  });
  const data = result.data as { status?: unknown } | null;
  return !result.error && (data?.status === "marked" || data?.status === "already_marked");
}

async function releaseAttempt(
  supabase: SupabaseClient,
  actor: EmailAttemptActor,
  emailSendId: string,
  attemptId: string
): Promise<void> {
  await supabase.rpc("release_email_send_attempt", {
    p_email_send_id: emailSendId,
    p_attempt_id: attemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
  });
}

interface PersistAttemptInput {
  emailSendId: string;
  attemptId: string;
  state: EmailDeliveryState;
  providerMessageId: string | null;
  providerStatus: string;
  providerDetails: Record<string, unknown>;
  failureReason: string | null;
}

async function persistAttempt(
  supabase: SupabaseClient,
  actor: EmailAttemptActor,
  input: PersistAttemptInput
): Promise<{ ok: boolean; providerMessageId: string | null }> {
  const result = await supabase.rpc("persist_email_send_attempt_result", {
    p_email_send_id: input.emailSendId,
    p_attempt_id: input.attemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
    p_state: input.state,
    p_provider_message_id: input.providerMessageId,
    p_provider_status: input.providerStatus,
    p_provider_details: input.providerDetails,
    p_failure_reason: input.failureReason,
  });
  const data = result.data as { status?: unknown; providerMessageId?: unknown } | null;
  return {
    ok: !result.error && data?.status === "persisted",
    providerMessageId: typeof data?.providerMessageId === "string" ? data.providerMessageId : input.providerMessageId,
  };
}

export async function executeApprovedEmailSend(
  supabase: SupabaseClient,
  admin: SupabaseClient,
  context: ApprovalExecutionContext,
  row: ApprovalExecutionRow,
  options: ExecuteOptions = {}
): Promise<EmailExecutionOutcome> {
  const approvalStatus = (row.status ?? "approved") as EmailExecutionOutcome["approvalStatus"];
  if (!row.id || !canActorReviewApproval(context, row)) {
    const code = row.user_id === context.userId ? "self_approval_not_allowed" : "permission_denied";
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "permission_check",
      outcome: "denied",
      operation: "execute_approved_email_send",
      errorCode: code,
    });
    return auditFailure ?? failed(approvalStatus, code, 403);
  }
  if (row.status !== "approved") {
    const code =
      row.status === "executing"
        ? "duplicate_execution"
        : row.status === "expired" || (row.expires_at && Date.parse(row.expires_at) <= Date.now())
          ? "approval_expired"
          : row.status === "executed" || row.status === "failed"
            ? "already_processed"
            : "approval_not_approved";
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "tool_execution",
      outcome: code === "already_processed" ? "executed" : "denied",
      operation: "execute_approved_email_send_status_check",
      errorCode: code === "already_processed" ? undefined : code,
    });
    if (auditFailure) return auditFailure;
    if (code === "already_processed") {
      return skipped(approvalStatus, "This email approval was already processed.");
    }
    return failed(code === "approval_expired" ? "expired" : approvalStatus, code, 409);
  }
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    const auditFailure = await auditAndFail("expired", supabase, context, row, {
      action: "tool_execution",
      outcome: "denied",
      operation: "execute_approved_email_send_status_check",
      errorCode: "approval_expired",
    });
    return auditFailure ?? failed("expired", "approval_expired", 409);
  }

  const executionCheck = assertToolExecutionAllowed(context, "send_email", "approved");
  if (!executionCheck.ok) {
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "permission_check",
      outcome: "denied",
      operation: "execute_approved_email_send",
      errorCode: "permission_denied",
      details: { reason: executionCheck.reason },
    });
    return auditFailure ?? failed(approvalStatus, "permission_denied", 403);
  }

  const parsed = parseEmailApprovalPayload(row);
  if (!parsed.ok) {
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "tool_execution",
      outcome: "failed",
      operation: "execute_approved_email_send",
      errorCode: parsed.errorCode,
    });
    return auditFailure ?? failed(approvalStatus, parsed.errorCode, 400);
  }
  const payload = parsed.value;

  const authorizationAuditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
    action: "permission_check",
    outcome: "permitted",
    operation: "execute_approved_email_send",
    details: {
      toCount: payload.to.length,
      ccCount: payload.cc.length,
      bccCount: payload.bcc.length,
      bodySha256: payload.bodySha256,
    },
  });
  if (authorizationAuditFailure) return authorizationAuditFailure;

  const existingResult = await admin
    .from("email_sends")
    .select("id, status, provider_message_id")
    .eq("approval_id", row.id)
    .maybeSingle();
  if (existingResult.data?.id) {
    const existing = existingResult.data as ExistingSend;
    const recorded = await audit(supabase, context, row, {
      action: "tool_execution",
      outcome: "executed",
      operation: "execute_approved_email_send_duplicate",
      details: { emailSendId: existing.id, deliveryState: existing.status },
    });
    if (!recorded) return failed(approvalStatus, "audit_write_failed");
    return skipped(approvalStatus, "This approved email was already recorded.", {
      emailSendId: existing.id,
      providerMessageId: existing.provider_message_id,
      deliveryState: existing.status as EmailDeliveryState | undefined,
    });
  }

  const requesterId = row.user_id;
  const requesterIsMember = requesterId
    ? await hasActiveCompanyMembership(admin, requesterId, context.companyId)
    : false;
  const account =
    requesterIsMember && requesterId
      ? await getAuthorizedEmailAccount(admin, requesterId, context.companyId, payload.accountId)
      : null;
  if (!account) {
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "tool_execution",
      outcome: "failed",
      operation: "execute_approved_email_send",
      errorCode: "email_account_not_authorised",
    });
    return auditFailure ?? failed(approvalStatus, "email_account_not_authorised", 403);
  }
  if (
    (account.email_address ?? "").toLowerCase() !== payload.fromEmail ||
    account.provider !== payload.provider
  ) {
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "tool_execution",
      outcome: "failed",
      operation: "execute_approved_email_send",
      errorCode: "email_account_changed_since_approval",
    });
    return auditFailure ?? failed(approvalStatus, "email_account_changed_since_approval", 409);
  }

  let config: EmailOAuthConfig;
  try {
    config = options.config ?? getEmailProviderConfig(account.provider);
  } catch {
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "tool_execution",
      outcome: "failed",
      operation: "execute_approved_email_send",
      errorCode: "email_provider_not_configured",
    });
    return auditFailure ?? failed(approvalStatus, "email_provider_not_configured", 502);
  }

  if (activeExecutions.has(row.id)) {
    const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
      action: "tool_execution",
      outcome: "denied",
      operation: "execute_approved_email_send",
      errorCode: "duplicate_execution",
    });
    return auditFailure ?? failed(approvalStatus, "duplicate_execution", 409);
  }
  activeExecutions.add(row.id);
  let providerCalled = false;
  let attemptSettled = false;
  let activeAttemptId: string | null = null;
  let emailSendId: string | null = null;

  try {
    const beginResult = await supabase.rpc("begin_company_approval_execution", {
      p_approval_id: row.id,
    });
    const beginError = beginResult.error?.message?.toLowerCase() ?? "";
    if (beginError.includes("already in progress")) {
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "denied",
        operation: "execute_approved_email_send",
        errorCode: "duplicate_execution",
      });
      return auditFailure ?? failed(approvalStatus, "duplicate_execution", 409);
    }
    if (beginError.includes("expired")) {
      const auditFailure = await auditAndFail("expired", supabase, context, row, {
        action: "tool_execution",
        outcome: "denied",
        operation: "execute_approved_email_send",
        errorCode: "approval_expired",
      });
      return auditFailure ?? failed("expired", "approval_expired", 409);
    }
    if (beginResult.error || (beginResult.data as { status?: string } | null)?.status !== "executing") {
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: "approval_execution_begin_failed",
      });
      return auditFailure ?? failed(approvalStatus, "approval_execution_begin_failed", 409);
    }

    const idempotencyKey = sha256Text(
      [row.id, row.request_id ?? "", payload.bodySha256, payload.subject].join(":")
    );
    const sendRecordResult = await admin
      .from("email_sends")
      .insert({
        company_id: context.companyId,
        approval_id: row.id,
        request_id: row.request_id ?? payload.reason ?? "email",
        account_id: account.id,
        provider: account.provider,
        from_address: payload.fromEmail,
        to_addresses: payload.to,
        cc_addresses: payload.cc,
        bcc_addresses: payload.bcc,
        subject: payload.subject,
        body_sha256: payload.bodySha256,
        idempotency_key: idempotencyKey,
        status: "not_sent",
        requested_by: row.user_id ?? null,
        decision_by: context.userId,
        attempt_count: 1,
      })
      .select("id")
      .maybeSingle();
    emailSendId = typeof sendRecordResult.data?.id === "string" ? sendRecordResult.data.id : null;
    if (sendRecordResult.error || !emailSendId) {
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: "email_send_record_failed",
      });
      if (auditFailure) return auditFailure;
      const completionRecorded = await complete(
        supabase,
        row.id,
        { kind: "email_send", status: "not_sent" },
        "The approved email could not be recorded."
      );
      return failed(
        approvalStatus,
        completionRecorded ? "email_send_record_failed" : "approval_execution_completion_failed"
      );
    }

    const attemptId = randomUUID();
    activeAttemptId = attemptId;
    if (!(await acquireAttempt(admin, context, emailSendId, attemptId, "initial"))) {
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: "email_send_attempt_failed",
        details: { emailSendId },
      });
      if (auditFailure) return auditFailure;
      const completionRecorded = await complete(
        supabase,
        row.id,
        { kind: "email_send", status: "not_sent", emailSendId },
        "The approved email could not be started."
      );
      return failed(
        approvalStatus,
        completionRecorded ? "email_send_attempt_failed" : "approval_execution_completion_failed",
        502,
        { emailSendId }
      );
    }

    let accessToken: string;
    try {
      accessToken = (await getUsableAccessToken(admin, account, config, options.fetchImpl)).accessToken;
    } catch {
      const persisted = await persistAttempt(admin, context, {
        emailSendId,
        attemptId,
        state: "failed",
        providerMessageId: null,
        providerStatus: "token_unavailable",
        providerDetails: { reason: "token_unavailable" },
        failureReason: "The email account token could not be used.",
      });
      if (!persisted.ok) {
        const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
          action: "tool_execution",
          outcome: "failed",
          operation: "execute_approved_email_send",
          errorCode: "email_send_record_update_failed",
          details: { emailSendId, reason: "token_unavailable" },
        });
        return (
          auditFailure ??
          failed(approvalStatus, "email_send_record_update_failed", 502, {
            emailSendId,
            reconciliationRequired: true,
          })
        );
      }
      attemptSettled = true;
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: "email_account_not_authorised",
        details: { emailSendId },
      });
      if (auditFailure) return auditFailure;
      const completionRecorded = await complete(
        supabase,
        row.id,
        { kind: "email_send", status: "failed", emailSendId, reason: "token_unavailable" },
        "The email account token could not be used."
      );
      return failed(
        approvalStatus,
        completionRecorded ? "email_account_not_authorised" : "approval_execution_completion_failed",
        502,
        { emailSendId }
      );
    }

    if (!(await markProviderContacted(admin, context, emailSendId, attemptId))) {
      const persisted = await persistAttempt(admin, context, {
        emailSendId,
        attemptId,
        state: "failed",
        providerMessageId: null,
        providerStatus: "provider_contact_marker_failed",
        providerDetails: { reason: "provider_contact_marker_failed" },
        failureReason: failureReasonFor("provider_contact_marker_failed"),
      });
      attemptSettled = persisted.ok;
      const code = persisted.ok ? "provider_contact_marker_failed" : "email_send_record_update_failed";
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: code,
        details: { emailSendId },
      });
      if (auditFailure) return auditFailure;
      const completionRecorded = await complete(
        supabase,
        row.id,
        { kind: "email_send", status: "failed", emailSendId, reason: code },
        failureReasonFor(code)
      );
      return failed(
        approvalStatus,
        completionRecorded ? code : "approval_execution_completion_failed",
        502,
        { emailSendId }
      );
    }

    const adapter = EMAIL_PROVIDER_ADAPTERS[account.provider];
    let delivery: { state: EmailDeliveryState; providerMessageId: string | null; providerStatus: string; details: Record<string, unknown> };
    try {
      providerCalled = true;
      const result = await adapter.sendEmail(
        {
          fromEmail: payload.fromEmail,
          to: payload.to,
          cc: payload.cc,
          bcc: payload.bcc,
          subject: payload.subject,
          body: payload.body,
          idempotencyKey,
          attemptId,
        },
        accessToken,
        config,
        options.fetchImpl
      );
      delivery = {
        state: result.state,
        providerMessageId: result.providerMessageId,
        providerStatus: result.providerStatus,
        details: result.details,
      };
    } catch (error) {
      const state = error instanceof EmailProviderError ? error.state : "failed";
      delivery = {
        state,
        providerMessageId: null,
        providerStatus: "provider_error",
        details: { reason: state === "uncertain" ? "network_error" : "provider_rejected" },
      };
    }

    const failureReason =
      delivery.state === "accepted"
        ? null
        : delivery.state === "uncertain"
          ? "The email provider response was not confirmed."
          : "The email provider rejected the message.";
    const persisted = await persistAttempt(admin, context, {
      emailSendId,
      attemptId,
      state: delivery.state,
      providerMessageId: delivery.providerMessageId,
      providerStatus: delivery.providerStatus,
      providerDetails: delivery.details,
      failureReason,
    });
    if (!persisted.ok) {
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: "email_send_record_update_failed",
        details: { emailSendId, deliveryState: delivery.state, providerStatus: delivery.providerStatus },
      });
      return (
        auditFailure ??
        failed(approvalStatus, "email_send_record_update_failed", 502, {
          emailSendId,
          providerMessageId: persisted.providerMessageId,
          deliveryState: delivery.state,
          reconciliationRequired: delivery.state !== "failed",
        })
      );
    }
    attemptSettled = true;

    const executionResult = {
      kind: "email_send",
      status: delivery.state,
      emailSendId,
      providerMessageId: persisted.providerMessageId,
      providerStatus: delivery.providerStatus,
      toCount: payload.to.length,
      ccCount: payload.cc.length,
      bccCount: payload.bcc.length,
      bodySha256: payload.bodySha256,
    };

    const completed = await complete(supabase, row.id, executionResult, failureReason);
    const deliveryExtra = {
      emailSendId,
      providerMessageId: persisted.providerMessageId,
      deliveryState: delivery.state,
      reconciliationRequired: delivery.state === "uncertain",
    };

    if (!completed) {
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: "approval_execution_completion_failed",
        details: { emailSendId, deliveryState: delivery.state, providerStatus: delivery.providerStatus },
      });
      if (auditFailure) return failed(approvalStatus, "audit_write_failed", 502, deliveryExtra);
      return failed(approvalStatus, "approval_execution_completion_failed", 502, deliveryExtra);
    }

    if (delivery.state !== "accepted") {
      const auditFailure = await auditAndFail(approvalStatus, supabase, context, row, {
        action: "tool_execution",
        outcome: "failed",
        operation: "execute_approved_email_send",
        errorCode: delivery.state === "uncertain" ? "email_delivery_uncertain" : "email_delivery_failed",
        details: { emailSendId, deliveryState: delivery.state, providerStatus: delivery.providerStatus },
      });
      if (auditFailure) return failed(approvalStatus, "audit_write_failed", 502, deliveryExtra);
      return failed(
        approvalStatus,
        delivery.state === "uncertain" ? "email_delivery_uncertain" : "email_delivery_failed",
        502,
        deliveryExtra
      );
    }

    const recorded = await audit(supabase, context, row, {
      action: "tool_execution",
      outcome: "executed",
      operation: "execute_approved_email_send",
      details: { emailSendId, deliveryState: "accepted", providerStatus: delivery.providerStatus },
    });
    if (!recorded) {
      return failed(approvalStatus, "audit_write_failed", 502, {
        emailSendId,
        providerMessageId: delivery.providerMessageId,
        deliveryState: "accepted",
      });
    }

    return outcome("executed", {
      ok: true,
      status: 200,
      message: "Approval approved and the email was sent.",
      executed: true,
      skipped: false,
      emailSendId,
      providerMessageId: persisted.providerMessageId,
      deliveryState: "accepted",
    });
  } finally {
    if (activeAttemptId && emailSendId && !providerCalled && !attemptSettled) {
      await releaseAttempt(admin, context, emailSendId, activeAttemptId);
    }
    activeExecutions.delete(row.id);
  }
}
