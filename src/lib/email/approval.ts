import type { ApprovalRequestDraft, AssistantToolContext } from "@/lib/employee/assistantTools";
import type { EmailProviderId } from "./types.ts";
import { parseCanonicalEmailDraft, sha256Text, type CanonicalEmailDraft, type EmailDraft } from "./validation.ts";

export interface EmailApprovalAccount {
  id: string;
  provider: EmailProviderId;
  emailAddress: string;
}

export type EmailApprovalPayload = CanonicalEmailDraft;

interface EmailApprovalRow {
  tool_name?: string | null;
  raw_arguments?: string | null;
  details?: unknown;
  task_id?: string | null;
}

function suffix(now: Date): string {
  return `${now.getTime().toString(36)}${Math.floor(Math.random() * 1_000_000)
    .toString(36)
    .toUpperCase()}`;
}

export function buildEmailApprovalRequest(
  context: AssistantToolContext,
  args: EmailDraft,
  account: EmailApprovalAccount,
  options: { now?: Date; approvalRef?: string; requestId?: string } = {}
): ApprovalRequestDraft {
  const now = options.now ?? new Date();
  const value = suffix(now);
  const canonical: CanonicalEmailDraft = {
    accountId: account.id,
    provider: account.provider,
    fromEmail: account.emailAddress.toLowerCase(),
    to: args.to,
    cc: args.cc,
    bcc: args.bcc,
    subject: args.subject,
    body: args.body,
    bodySha256: sha256Text(args.body),
    ...(args.reason ? { reason: args.reason } : {}),
  };

  return {
    user_id: context.userId,
    approval_ref: options.approvalRef ?? `appr_email_${value}`,
    request_id: options.requestId ?? `email_${value}`,
    requested_by: context.userId,
    tool_name: "send_email",
    raw_arguments: JSON.stringify(canonical),
    summary: `Approval requested to send email from ${canonical.fromEmail} to ${canonical.to.join(", ")}`,
    details: {
      ...canonical,
      reason: canonical.reason ?? null,
      source: "employee_assistant",
    },
    status: "pending",
    expires_at: new Date(now.getTime() + 86_400_000).toISOString(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function arraysEqual(left: readonly string[], right: unknown): boolean {
  return (
    Array.isArray(right) &&
    left.length === right.length &&
    right.every((item, index) => item === left[index])
  );
}

function detailsMatch(payload: CanonicalEmailDraft, details: Record<string, unknown>): boolean {
  return (
    details.accountId === payload.accountId &&
    details.provider === payload.provider &&
    details.fromEmail === payload.fromEmail &&
    details.bodySha256 === payload.bodySha256 &&
    details.subject === payload.subject &&
    details.body === payload.body &&
    details.reason === (payload.reason ?? null) &&
    arraysEqual(payload.to, details.to) &&
    arraysEqual(payload.cc, details.cc) &&
    arraysEqual(payload.bcc, details.bcc)
  );
}

export function parseEmailApprovalPayload(
  row: EmailApprovalRow
): { ok: true; value: EmailApprovalPayload } | { ok: false; errorCode: string } {
  if (row.tool_name !== "send_email") {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }
  if (row.task_id !== null && row.task_id !== undefined) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }
  if (typeof row.raw_arguments !== "string" || !isRecord(row.details)) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(row.raw_arguments);
  } catch {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }
  const parsed = parseCanonicalEmailDraft(raw);
  if (!parsed.ok || !detailsMatch(parsed.value, row.details)) {
    return { ok: false, errorCode: "invalid_approval_payload" };
  }

  return { ok: true, value: parsed.value };
}
