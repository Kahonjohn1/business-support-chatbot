import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveAiTaskCreationApprovalStatus } from "@/lib/employee/aiTaskCreationExecution";
import {
  approvalStatusLabels,
  resolveApprovalStatus,
  type ApprovalStatus,
} from "@/lib/employee/operationalTypes";

export type MyRequestListItemKind = "request";

export interface MyRequestListItem {
  id: string;
  kind: MyRequestListItemKind;
  reference: string;
  requestType: string;
  summary: string;
  submittedAt: string;
  approvalStatus: ApprovalStatus;
  approvalStatusLabel: string;
  decisionBy: string | null;
  decisionAt: string | null;
  decisionLabel: string;
  executionStatusLabel: string;
  executionStartedAt: string | null;
  executionCompletedAt: string | null;
  resultDetails: string | null;
  failureReason: string | null;
}

export interface MyRequestsResult {
  requests: MyRequestListItem[];
}

interface ApprovalRow {
  id: string;
  approval_ref: string;
  tool_name: string;
  summary: string;
  status: string;
  created_at: string;
  expires_at: string;
  decision_by: string | null;
  decision_by_user_id: string | null;
  decision_at: string | null;
  execution_started_at: string | null;
  execution_completed_at: string | null;
  execution_result: unknown;
  failure_reason: string | null;
  task_id: string | null;
}

interface EmployeeNameRow {
  id: string;
  full_name: string | null;
}

interface ProfileNameRow {
  id: string;
  display_name: string | null;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const APPROVAL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "approved",
  "rejected",
  "executing",
  "executed",
  "expired",
  "failed",
]);

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isApprovalStatus(value: unknown): value is ApprovalStatus {
  return typeof value === "string" && APPROVAL_STATUSES.has(value);
}

function cleanText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function titleCase(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function jsonLabel(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  try {
    const serialized = JSON.stringify(value);
    return serialized || null;
  } catch {
    return null;
  }
}

function executionStatusLabel(status: ApprovalStatus, startedAt: string | null, completedAt: string | null): string {
  if (status === "failed") return "Execution failed";
  if (status === "executed" || completedAt) return "Execution completed";
  if (status === "executing" || startedAt) return "Execution in progress";
  return "Execution not started";
}

function statusFor(row: ApprovalRow, now: number): ApprovalStatus {
  if (!isApprovalStatus(row.status)) return "pending";
  return row.tool_name === "request_task_creation"
    ? resolveAiTaskCreationApprovalStatus(row.status, row.expires_at, row.task_id, now)
    : resolveApprovalStatus(row.status, row.expires_at, now);
}

async function loadReviewerNames(
  supabase: SupabaseClient,
  userIds: string[]
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (userIds.length === 0) return names;

  const [employeeResult, profileResult] = await Promise.all([
    supabase.from("employee_profiles").select("id, full_name").in("id", userIds),
    supabase.from("profiles").select("id, display_name").in("id", userIds),
  ]);

  for (const row of (employeeResult.data ?? []) as EmployeeNameRow[]) {
    if (isUuid(row.id) && typeof row.full_name === "string" && row.full_name.trim()) {
      names.set(row.id, row.full_name.trim());
    }
  }
  for (const row of (profileResult.data ?? []) as ProfileNameRow[]) {
    if (isUuid(row.id) && typeof row.display_name === "string" && row.display_name.trim()) {
      names.set(row.id, row.display_name.trim());
    }
  }

  return names;
}

export async function listMyRequests(
  supabase: SupabaseClient,
  userId: string,
  companyId: string
): Promise<MyRequestsResult> {
  if (!isUuid(userId) || !isUuid(companyId)) return { requests: [] };

  const { data, error } = await supabase
    .from("approvals")
    .select(
      "id, approval_ref, tool_name, summary, status, created_at, expires_at, decision_by, decision_by_user_id, decision_at, execution_started_at, execution_completed_at, execution_result, failure_reason, task_id"
    )
    .eq("user_id", userId)
    .or(`company_id.eq.${companyId},company_id.is.null`)
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) {
    throw new Error("Unable to load requests");
  }

  const rows = (data ?? []) as ApprovalRow[];
  const reviewerIds = [
    ...new Set(
      rows
        .map((row) => row.decision_by_user_id)
        .filter((value): value is string => isUuid(value))
    ),
  ];
  const reviewerNames = await loadReviewerNames(supabase, reviewerIds);
  const now = Date.now();

  const requests = rows
    .filter((row) => isUuid(row.id) && typeof row.created_at === "string")
    .map((row): MyRequestListItem => {
      const approvalStatus = statusFor(row, now);
      const decisionName = isUuid(row.decision_by_user_id)
        ? reviewerNames.get(row.decision_by_user_id)
        : null;
      const decisionBy = decisionName ?? cleanText(row.decision_by, "");
      const decisionLabel =
        decisionBy || row.decision_at
          ? `${decisionBy || "Reviewer"}${row.decision_at ? ` · ${row.decision_at}` : ""}`
          : "—";
      const failureReason = typeof row.failure_reason === "string" && row.failure_reason.trim()
        ? row.failure_reason.trim()
        : null;

      return {
        id: row.id,
        kind: "request",
        reference: cleanText(row.approval_ref, "—"),
        requestType: titleCase(cleanText(row.tool_name, "request")),
        summary: cleanText(row.summary, "Request submitted from the AI Assistant"),
        submittedAt: row.created_at,
        approvalStatus,
        approvalStatusLabel: approvalStatusLabels[approvalStatus],
        decisionBy: decisionBy || null,
        decisionAt: typeof row.decision_at === "string" ? row.decision_at : null,
        decisionLabel,
        executionStatusLabel: executionStatusLabel(
          approvalStatus,
          typeof row.execution_started_at === "string" ? row.execution_started_at : null,
          typeof row.execution_completed_at === "string" ? row.execution_completed_at : null
        ),
        executionStartedAt: typeof row.execution_started_at === "string" ? row.execution_started_at : null,
        executionCompletedAt: typeof row.execution_completed_at === "string" ? row.execution_completed_at : null,
        resultDetails: jsonLabel(row.execution_result),
        failureReason,
      };
    });

  return { requests };
}
