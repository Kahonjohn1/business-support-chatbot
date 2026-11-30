import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAuthorizedEmailAccount } from "./accounts.ts";
import { parseEmailApprovalPayload } from "./approval.ts";
import { getEmailProviderConfig } from "./config.ts";
import { getUsableAccessToken } from "./oauth.ts";
import { EMAIL_PROVIDER_ADAPTERS } from "./providers/index.ts";
import { EMAIL_PROVIDER_IDS } from "./types.ts";
import type {
  EmailDeliveryState,
  EmailFetch,
  EmailOAuthConfig,
  EmailProviderId,
  EmailReconciliationState,
  EmailReconciliationResult,
  EmailSendResult,
} from "./types.ts";

export interface EmailRecoveryActor {
  userId: string;
  companyId: string;
}

export interface EmailRecoveryOutcome {
  emailSendId: string;
  action: "reconciled" | "retried" | "marked_for_review" | "rejected" | "released";
  state: string;
  deliveryState?: EmailDeliveryState;
}

interface RecoveryOptions {
  fetchImpl?: EmailFetch;
}

interface RecoveryCandidate {
  id: string;
  companyId: string;
  approvalId: string;
  accountId: string;
  provider: EmailProviderId;
  fromAddress: string;
  toAddresses: unknown;
  ccAddresses: unknown;
  bccAddresses: unknown;
  subject: string;
  bodySha256: string;
  idempotencyKey: string;
  requestId: string;
  status: string;
  providerMessageId: string | null;
  providerStatus: string | null;
  recoveryState: string;
  reconciliationRequired: boolean;
  providerReconciliationResult: string;
  executionAttemptId: string;
  executionLeaseExpiresAt: string | null;
  providerContactedAt: string | null;
  attemptCount: number;
  requesterUserId: string | null;
  approvalToolName: string | null;
  approvalTaskId: string | null;
  approvalDetails: unknown;
  approvalRawArguments: string | null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isProvider(value: unknown): value is EmailProviderId {
  return EMAIL_PROVIDER_IDS.includes(value as EmailProviderId);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function asCandidate(value: unknown): RecoveryCandidate | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    !isUuid(row.id) ||
    !isUuid(row.companyId) ||
    !isUuid(row.approvalId) ||
    !isUuid(row.accountId) ||
    !isProvider(row.provider) ||
    typeof row.fromAddress !== "string" ||
    typeof row.subject !== "string" ||
    typeof row.bodySha256 !== "string" ||
    typeof row.idempotencyKey !== "string" ||
    typeof row.requestId !== "string" ||
    typeof row.recoveryState !== "string" ||
    typeof row.providerReconciliationResult !== "string" ||
    !isUuid(row.executionAttemptId)
  ) {
    return null;
  }
  return row as unknown as RecoveryCandidate;
}

async function markForReview(
  supabase: SupabaseClient,
  actor: EmailRecoveryActor,
  candidate: RecoveryCandidate,
  reason: string
): Promise<EmailRecoveryOutcome> {
  const result = await supabase.rpc("mark_email_send_for_review", {
    p_email_send_id: candidate.id,
    p_attempt_id: candidate.executionAttemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
    p_reason: reason,
  });
  const data = result.data as { status?: unknown } | null;
  return {
    emailSendId: candidate.id,
    action: "marked_for_review",
    state: !result.error && data?.status === "marked_for_review" ? reason : "recovery_state_update_failed",
  };
}

async function releaseUncontactedAttempt(
  supabase: SupabaseClient,
  actor: EmailRecoveryActor,
  candidate: RecoveryCandidate,
  reason: string
): Promise<EmailRecoveryOutcome> {
  const result = await supabase.rpc("release_email_send_attempt", {
    p_email_send_id: candidate.id,
    p_attempt_id: candidate.executionAttemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
  });
  const data = result.data as { status?: unknown } | null;
  const released = !result.error && data?.status === "released";
  return {
    emailSendId: candidate.id,
    action: "released",
    state: released ? reason : "uncontacted_attempt_release_failed",
  };
}

async function recordReconciliation(
  supabase: SupabaseClient,
  actor: EmailRecoveryActor,
  candidate: RecoveryCandidate,
  outcome: EmailReconciliationState,
  options: {
    providerMessageId?: string | null;
    providerStatus?: string | null;
    details?: Record<string, unknown>;
  } = {}
): Promise<boolean> {
  const result = await supabase.rpc("record_email_send_reconciliation", {
    p_email_send_id: candidate.id,
    p_attempt_id: candidate.executionAttemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
    p_outcome: outcome,
    p_provider_message_id: options.providerMessageId ?? candidate.providerMessageId,
    p_provider_status: options.providerStatus ?? candidate.providerStatus,
    p_details: options.details ?? {},
  });
  const data = result.data as { status?: unknown } | null;
  return !result.error && data?.status === "reconciled";
}

async function markProviderContacted(
  supabase: SupabaseClient,
  actor: EmailRecoveryActor,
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

async function completeApproval(
  supabase: SupabaseClient,
  candidate: RecoveryCandidate,
  state: EmailDeliveryState,
  failureReason: string | null
): Promise<boolean> {
  const result = await supabase.rpc("complete_company_approval_execution", {
    p_approval_id: candidate.approvalId,
    p_execution_result: {
      kind: "email_send",
      status: state,
      emailSendId: candidate.id,
      providerMessageId: candidate.providerMessageId,
      providerStatus: candidate.providerStatus,
      recoveryAction: state === "accepted" ? "reconciled" : "rejected",
    },
    p_failure_reason: failureReason,
  });
  const expectedStatus = failureReason ? "failed" : "executed";
  const data = result.data as { status?: unknown } | null;
  return !result.error && data?.status === expectedStatus;
}

async function retryCandidate(
  supabase: SupabaseClient,
  admin: SupabaseClient,
  actor: EmailRecoveryActor,
  candidate: RecoveryCandidate,
  options: RecoveryOptions
): Promise<EmailRecoveryOutcome> {
  const parsed = parseEmailApprovalPayload({
    tool_name: candidate.approvalToolName,
    task_id: candidate.approvalTaskId,
    raw_arguments: candidate.approvalRawArguments,
    details: candidate.approvalDetails,
  });
  if (!parsed.ok) {
    return markForReview(admin, actor, candidate, parsed.errorCode);
  }
  if (
    parsed.value.accountId !== candidate.accountId ||
    parsed.value.provider !== candidate.provider ||
    parsed.value.fromEmail !== candidate.fromAddress ||
    parsed.value.bodySha256 !== candidate.bodySha256 ||
    parsed.value.subject !== candidate.subject ||
    !isStringArray(candidate.toAddresses) ||
    !isStringArray(candidate.ccAddresses) ||
    !isStringArray(candidate.bccAddresses)
  ) {
    return markForReview(admin, actor, candidate, "approval_payload_mismatch");
  }

  const retryResult = await admin.rpc("mark_email_send_for_retry", {
    p_email_send_id: candidate.id,
    p_attempt_id: candidate.executionAttemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
    p_reason: "provider_message_not_found",
  });
  if (retryResult.error) {
    return markForReview(admin, actor, candidate, "retry_state_update_failed");
  }

  const attemptId = randomUUID();
  const acquireResult = await admin.rpc("acquire_email_send_attempt", {
    p_email_send_id: candidate.id,
    p_attempt_id: attemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
    p_lease_seconds: 300,
    p_reason: "retry",
  });
  const acquireData = acquireResult.data as { status?: unknown } | null;
  if (
    acquireResult.error ||
    (acquireData?.status !== "acquired" && acquireData?.status !== "renewed")
  ) {
    return markForReview(admin, actor, candidate, "retry_attempt_failed");
  }

  const activeCandidate = { ...candidate, executionAttemptId: attemptId, recoveryState: "in_progress" };

  const account = candidate.requesterUserId
    ? await getAuthorizedEmailAccount(admin, candidate.requesterUserId, candidate.companyId, candidate.accountId)
    : null;
  let config: EmailOAuthConfig | null = null;
  try {
    config = account ? getEmailProviderConfig(account.provider) : null;
  } catch {
    config = null;
  }
  let accessToken: string | null = null;
  if (account && config) {
    try {
      accessToken = (await getUsableAccessToken(admin, account, config, options.fetchImpl)).accessToken;
    } catch {
      accessToken = null;
    }
  }
  if (!account || !config || !accessToken) {
    return releaseUncontactedAttempt(admin, actor, activeCandidate, "account_unavailable");
  }

  if (!(await markProviderContacted(admin, actor, candidate.id, attemptId))) {
    return releaseUncontactedAttempt(admin, actor, activeCandidate, "retry_provider_contact_failed");
  }

  const adapter = EMAIL_PROVIDER_ADAPTERS[candidate.provider];
  let delivery: EmailSendResult;
  try {
    delivery = await adapter.sendEmail(
      {
        fromEmail: candidate.fromAddress,
        to: parsed.value.to,
        cc: parsed.value.cc,
        bcc: parsed.value.bcc,
        subject: parsed.value.subject,
        body: parsed.value.body,
        idempotencyKey: candidate.idempotencyKey,
        attemptId,
      },
      accessToken,
      config,
      options.fetchImpl
    );
  } catch {
    return markForReview(admin, actor, activeCandidate, "retry_provider_error");
  }

  const failureReason =
    delivery.state === "accepted"
      ? null
      : delivery.state === "uncertain"
        ? "The email provider response was not confirmed."
        : "The email provider rejected the message.";
  const persistResult = await admin.rpc("persist_email_send_attempt_result", {
    p_email_send_id: candidate.id,
    p_attempt_id: attemptId,
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
    p_state: delivery.state,
    p_provider_message_id: delivery.providerMessageId,
    p_provider_status: delivery.providerStatus,
    p_provider_details: delivery.details,
    p_failure_reason: failureReason,
  });
  const persistData = persistResult.data as { status?: unknown; providerMessageId?: unknown } | null;
  if (persistResult.error || persistData?.status !== "persisted") {
    return markForReview(admin, actor, activeCandidate, "retry_result_not_persisted");
  }

  const providerMessageId = typeof persistData.providerMessageId === "string" ? persistData.providerMessageId : null;
  const completed = await completeApproval(
    supabase,
    { ...candidate, providerMessageId, providerStatus: delivery.providerStatus },
    delivery.state,
    failureReason
  );
  if (!completed) {
    return {
      emailSendId: candidate.id,
      action: "marked_for_review",
      state: "retry_approval_completion_failed",
      deliveryState: delivery.state,
    };
  }

  return {
    emailSendId: candidate.id,
    action: "retried",
    state: delivery.state === "accepted" ? "accepted" : delivery.state === "uncertain" ? "uncertain" : "rejected",
    deliveryState: delivery.state,
  };
}

async function reconcileCandidate(
  supabase: SupabaseClient,
  admin: SupabaseClient,
  actor: EmailRecoveryActor,
  candidate: RecoveryCandidate,
  options: RecoveryOptions
): Promise<EmailRecoveryOutcome> {
  const adapter = EMAIL_PROVIDER_ADAPTERS[candidate.provider];
  if (!adapter.reconcileSend || !candidate.providerMessageId) {
    return markForReview(admin, actor, candidate, "provider_reconciliation_unavailable");
  }

  const account = candidate.requesterUserId
    ? await getAuthorizedEmailAccount(admin, candidate.requesterUserId, candidate.companyId, candidate.accountId)
    : null;
  let config: EmailOAuthConfig | null = null;
  try {
    config = account ? getEmailProviderConfig(account.provider) : null;
  } catch {
    config = null;
  }
  let accessToken: string | null = null;
  if (account && config) {
    try {
      accessToken = (await getUsableAccessToken(admin, account, config, options.fetchImpl)).accessToken;
    } catch {
      accessToken = null;
    }
  }
  if (!account || !config || !accessToken) {
    return markForReview(admin, actor, candidate, "account_unavailable");
  }

  let reconciliation: EmailReconciliationResult;
  try {
    reconciliation = await adapter.reconcileSend({
      providerMessageId: candidate.providerMessageId,
      accessToken,
      config,
      fetchImpl: options.fetchImpl,
    });
  } catch {
    return markForReview(admin, actor, candidate, "provider_reconciliation_failed");
  }

  const reconciledAt = {
    providerStatus: reconciliation.providerStatus,
    details: { reason: reconciliation.state },
  };

  if (reconciliation.state === "accepted") {
    const recorded = await recordReconciliation(admin, actor, candidate, "accepted", reconciledAt);
    if (!recorded) return markForReview(admin, actor, candidate, "recovery_state_update_failed");
    const completed = await completeApproval(
      supabase,
      { ...candidate, providerStatus: reconciliation.providerStatus },
      "accepted",
      null
    );
    return {
      emailSendId: candidate.id,
      action: completed ? "reconciled" : "marked_for_review",
      state: completed ? "accepted" : "approval_completion_failed",
      deliveryState: "accepted",
    };
  }

  if (reconciliation.state === "rejected") {
    const recorded = await recordReconciliation(admin, actor, candidate, "rejected", reconciledAt);
    if (!recorded) return markForReview(admin, actor, candidate, "recovery_state_update_failed");
    const completed = await completeApproval(
      supabase,
      { ...candidate, providerStatus: reconciliation.providerStatus },
      "failed",
      "The email provider confirmed that the message was rejected."
    );
    return {
      emailSendId: candidate.id,
      action: completed ? "rejected" : "marked_for_review",
      state: completed ? "rejected" : "approval_completion_failed",
      deliveryState: "failed",
    };
  }

  if (reconciliation.state === "not_found") {
    const recorded = await recordReconciliation(admin, actor, candidate, "not_found", {
      ...reconciledAt,
      providerMessageId: null,
    });
    if (!recorded) return markForReview(admin, actor, candidate, "recovery_state_update_failed");
    return retryCandidate(
      supabase,
      admin,
      actor,
      {
        ...candidate,
        providerMessageId: null,
        recoveryState: "safe_to_retry",
        reconciliationRequired: false,
        providerReconciliationResult: "not_found",
      },
      options
    );
  }

  const recorded = await recordReconciliation(admin, actor, candidate, "uncertain", reconciledAt);
  return {
    emailSendId: candidate.id,
    action: "marked_for_review",
    state: recorded ? "reconciliation_uncertain" : "recovery_state_update_failed",
  };
}

export async function recoverStuckEmailSends(
  supabase: SupabaseClient,
  admin: SupabaseClient,
  actor: EmailRecoveryActor,
  options: RecoveryOptions = {}
): Promise<{ results: EmailRecoveryOutcome[] }> {
  const listing = await admin.rpc("list_recoverable_email_sends", {
    p_actor_user_id: actor.userId,
    p_expected_company_id: actor.companyId,
  });
  if (listing.error || !Array.isArray(listing.data)) {
    return { results: [] };
  }

  const results: EmailRecoveryOutcome[] = [];
  for (const value of listing.data) {
    const candidate = asCandidate(value);
    if (!candidate) continue;
    if (!candidate.providerContactedAt) {
      results.push(await releaseUncontactedAttempt(admin, actor, candidate, "uncontacted_attempt_expired"));
      continue;
    }
    if (candidate.recoveryState === "safe_to_retry") {
      results.push(await retryCandidate(supabase, admin, actor, candidate, options));
    } else {
      results.push(await reconcileCandidate(supabase, admin, actor, candidate, options));
    }
  }
  return { results };
}
