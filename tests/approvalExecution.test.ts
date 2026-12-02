import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  canActorReviewApproval,
  executeApprovedTaskStatusChange,
  parseApprovalExecutionPayload,
  recordApprovalAuditEvent,
  type ApprovalExecutionContext,
  type ApprovalExecutionRow,
} from "../src/lib/employee/approvalExecution.ts";
import type { ApprovalStatus, TaskStatus } from "../src/lib/employee/operationalTypes.ts";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";
const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const REQUESTER_ID = "55555555-5555-4555-8555-555555555555";
const TASK_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_TASK_ID = "66666666-6666-4666-8666-666666666666";
const INVALID_TASK_ID = "not-a-task-uuid";

function context(role: ApprovalExecutionContext["role"] = "manager"): ApprovalExecutionContext {
  return { userId: USER_ID, role, companyId: COMPANY_ID, companyRole: "admin" };
}

function approvalRow(overrides: Partial<ApprovalExecutionRow> = {}): ApprovalExecutionRow {
  return {
    id: APPROVAL_ID,
    approval_ref: "appr_test",
    request_id: "request_test",
    tool_name: "request_task_status_change",
    raw_arguments: JSON.stringify({ taskId: TASK_ID, status: "done" }),
    details: {
      taskId: TASK_ID,
      fromStatus: "in_progress",
      toStatus: "done",
      reason: "Client sign-off received",
      source: "employee_assistant",
    },
    status: "approved",
    expires_at: "2099-01-01T00:00:00.000Z",
    task_id: TASK_ID,
    user_id: REQUESTER_ID,
    ...overrides,
  };
}

interface MockOptions {
  taskStatus?: TaskStatus;
  verifiedStatus?: TaskStatus;
  selectError?: { message: string };
  updateError?: { message: string };
  beginStatus?: ApprovalStatus;
  beginError?: { message: string };
  completeStatus?: ApprovalStatus;
  completeError?: { message: string };
  auditError?: { message: string };
  delayBeginMs?: number;
}

interface QueryResult<T> {
  data: T | null;
  error: { message: string } | null;
}

interface MockBuilder {
  select(): MockBuilder;
  eq(column: string, value: string): MockBuilder;
  maybeSingle(): Promise<QueryResult<{ id: string; status: string }>>;
  update(payload: { status: TaskStatus }): MockBuilder;
}

function makeClient(options: MockOptions = {}) {
  let currentStatus: TaskStatus = options.taskStatus ?? "in_progress";
  const calls = {
    rpc: [] as Array<{ name: string; args: Record<string, unknown> }>,
    taskSelects: 0,
    taskUpdates: [] as Array<{ taskId: string; status: TaskStatus }>,
    audits: [] as Array<Record<string, unknown>>,
    complete: [] as Array<{
      approvalId: string;
      result: unknown;
      failureReason: string | null;
    }>,
  };

  function createBuilder(
    mode: "select" | "update",
    initialFilters: Record<string, string> = {}
  ): MockBuilder {
    const filters: Record<string, string> = { ...initialFilters };

    const builder: MockBuilder = {
      select: () => builder,
      eq: (column, value) => {
        filters[column] = value;
        return builder;
      },
      maybeSingle: async () => {
        const taskId = filters.id;
        if (!taskId) return { data: null, error: { message: "missing task id" } };

        if (mode === "update" && options.updateError) {
          return { data: null, error: options.updateError };
        }
        if (options.selectError) {
          return { data: null, error: options.selectError };
        }

        if (mode === "update") {
          calls.taskUpdates.push({ taskId, status: currentStatus });
          return { data: { id: taskId, status: currentStatus }, error: null };
        }

        calls.taskSelects += 1;
        const status = calls.taskSelects > 1 && options.verifiedStatus
          ? options.verifiedStatus
          : currentStatus;
        return { data: { id: taskId, status }, error: null };
      },
      update: (payload) => {
        if (!options.updateError) currentStatus = payload.status;
        return createBuilder("update", filters);
      },
    };

    return builder;
  }

  const client = {
    from: (table: string) => {
      if (table !== "tasks") throw new Error(`Unexpected table: ${table}`);
      return createBuilder("select");
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.rpc.push({ name, args });

      if (name === "record_audit_event") {
        calls.audits.push(args);
        return options.auditError
          ? { data: null, error: options.auditError }
          : { data: "audit-id", error: null };
      }
      if (name === "begin_company_approval_execution") {
        if (options.delayBeginMs) {
          await new Promise((resolve) => setTimeout(resolve, options.delayBeginMs));
        }
        return options.beginError
          ? { data: null, error: options.beginError }
          : { data: { status: options.beginStatus ?? "executing" }, error: null };
      }
      if (name === "complete_company_approval_execution") {
        calls.complete.push({
          approvalId: args.p_approval_id as string,
          result: args.p_execution_result,
          failureReason: (args.p_failure_reason as string | null) ?? null,
        });
        if (options.completeError) {
          return { data: null, error: options.completeError };
        }
        return {
          data: {
            status: options.completeStatus ?? (args.p_failure_reason ? "failed" : "executed"),
          },
          error: null,
        };
      }
      return { data: null, error: { message: "Unexpected RPC" } };
    },
  };

  return { client: client as unknown as SupabaseClient, calls };
}

test("cross-employee review requires manager/admin permission, active company membership, and different users", () => {
  const row = approvalRow();

  assert.equal(canActorReviewApproval(context("manager"), row), true);
  assert.equal(canActorReviewApproval(context("admin"), row), true);
  for (const companyRole of ["owner", "admin", "operator", "viewer"] as const) {
    assert.equal(
      canActorReviewApproval({ ...context("manager"), companyRole }, row),
      true,
      `manager should be able to review with ${companyRole} membership`
    );
  }
  assert.equal(canActorReviewApproval(context("staff"), row), false);
  assert.equal(
    canActorReviewApproval({ ...context("manager"), companyRole: "customer" }, row),
    false
  );
  assert.equal(
    canActorReviewApproval({ ...context("manager"), companyId: "not-a-uuid" }, row),
    false
  );
  assert.equal(canActorReviewApproval(context("manager"), approvalRow({ user_id: USER_ID })), false);
});

test("approval payload parsing only accepts the approved task status change", () => {
  const parsed = parseApprovalExecutionPayload(approvalRow());
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.value, {
      taskId: TASK_ID,
      fromStatus: "in_progress",
      toStatus: "done",
    });
  }

  assert.equal(
    parseApprovalExecutionPayload(approvalRow({ tool_name: "delete_project" })).ok,
    false
  );
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({ raw_arguments: JSON.stringify({ taskId: TASK_ID, status: "todo" }) })
    ).ok,
    false
  );
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({ details: { fromStatus: "in_progress", toStatus: "todo" } })
    ).ok,
    false
  );
});

test("approval payload parsing derives the task id from matching JSON fields when task_id is null", () => {
  const parsed = parseApprovalExecutionPayload(approvalRow({ task_id: null }));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.value, {
      taskId: TASK_ID,
      fromStatus: "in_progress",
      toStatus: "done",
    });
  }
});

test("approval payload parsing accepts a present task_id matching both JSON fields", () => {
  const parsed = parseApprovalExecutionPayload(approvalRow({ task_id: TASK_ID }));
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.taskId, TASK_ID);
});

test("approval payload parsing rejects conflicting task ids", () => {
  assert.equal(
    parseApprovalExecutionPayload(approvalRow({ task_id: OTHER_TASK_ID })).ok,
    false
  );
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({
        task_id: null,
        details: {
          taskId: OTHER_TASK_ID,
          fromStatus: "in_progress",
          toStatus: "done",
        },
      })
    ).ok,
    false
  );
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({
        task_id: null,
        raw_arguments: JSON.stringify({ taskId: OTHER_TASK_ID, status: "done" }),
      })
    ).ok,
    false
  );
});

test("approval payload parsing rejects missing task ids", () => {
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({
        task_id: null,
        details: { fromStatus: "in_progress", toStatus: "done" },
      })
    ).ok,
    false
  );
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({
        task_id: null,
        raw_arguments: JSON.stringify({ status: "done" }),
      })
    ).ok,
    false
  );
});

test("approval payload parsing rejects invalid task id UUIDs", () => {
  assert.equal(
    parseApprovalExecutionPayload(approvalRow({ task_id: INVALID_TASK_ID })).ok,
    false
  );
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({
        task_id: null,
        details: {
          taskId: INVALID_TASK_ID,
          fromStatus: "in_progress",
          toStatus: "done",
        },
      })
    ).ok,
    false
  );
  assert.equal(
    parseApprovalExecutionPayload(
      approvalRow({
        task_id: null,
        raw_arguments: JSON.stringify({ taskId: INVALID_TASK_ID, status: "done" }),
      })
    ).ok,
    false
  );
});

test("approved task status change begins, applies, verifies, completes, and audits", async () => {
  const { client, calls } = makeClient({ taskStatus: "in_progress" });
  const result = await executeApprovedTaskStatusChange(client, context(), approvalRow());

  assert.equal(result.ok, true);
  assert.equal(result.executed, true);
  assert.equal(result.approvalStatus, "executed");
  assert.equal(result.verifiedStatus, "done");
  assert.deepEqual(calls.taskUpdates, [{ taskId: TASK_ID, status: "done" }]);
  assert.ok(calls.taskSelects >= 2);
  assert.deepEqual(calls.rpc.map((call) => call.name), [
    "record_audit_event",
    "begin_company_approval_execution",
    "complete_company_approval_execution",
    "record_audit_event",
  ]);
  assert.equal(calls.rpc[1].args.p_approval_id, APPROVAL_ID);
  assert.equal(calls.complete[0].failureReason, null);
  assert.equal(calls.audits[0].p_approval_id, APPROVAL_ID);
  assert.equal(calls.audits[0].p_request_id, "request_test");
  assert.equal(calls.audits[0].p_operation, "approval_execution_attempt");
  assert.equal(calls.audits[1].p_operation, "approval_execution");
  assert.equal(calls.audits[1].p_outcome, "executed");
  const auditDetails = calls.audits[1].p_details as Record<string, unknown>;
  assert.equal(auditDetails.reviewerUserId, USER_ID);
  assert.equal(auditDetails.reviewerEmployeeRole, "manager");
  assert.equal(auditDetails.reviewerCompanyRole, "admin");
  assert.equal(auditDetails.approvalOwnerId, REQUESTER_ID);
});

test("rejected, pending, and expired approvals never execute", async () => {
  for (const status of ["rejected", "pending", "expired"] as const) {
    const { client, calls } = makeClient();
    const result = await executeApprovedTaskStatusChange(
      client,
      context(),
      approvalRow({ status })
    );

    assert.equal(result.ok, false);
    assert.equal(result.executed, false);
    assert.deepEqual(calls.taskUpdates, []);
    assert.equal(
      calls.rpc.some((call) => call.name === "begin_company_approval_execution"),
      false
    );
    assert.equal(
      calls.rpc.some((call) => call.name === "complete_company_approval_execution"),
      false
    );
    assert.equal(calls.audits[0].p_outcome, "denied");
  }
});

test("an approved approval past expires_at never executes", async () => {
  const { client, calls } = makeClient();
  const result = await executeApprovedTaskStatusChange(
    client,
    context(),
    approvalRow({
      status: "approved",
      expires_at: new Date(Date.now() - 1_000).toISOString(),
    })
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.errorCode, "approval_expired");
  assert.equal(result.executed, false);
  assert.deepEqual(calls.taskUpdates, []);
  assert.equal(
    calls.rpc.some((call) => call.name === "begin_company_approval_execution"),
    false
  );
  assert.equal(
    calls.rpc.some((call) => call.name === "complete_company_approval_execution"),
    false
  );
  assert.equal(calls.audits.at(-1)?.p_error_code, "approval_expired");
});

test("concurrent duplicate attempts apply the status change only once", async () => {
  const { client, calls } = makeClient({ delayBeginMs: 25 });
  const results = await Promise.all([
    executeApprovedTaskStatusChange(client, context(), approvalRow()),
    executeApprovedTaskStatusChange(client, context(), approvalRow()),
  ]);

  assert.equal(results.filter((result) => result.executed).length, 1);
  assert.equal(results.filter((result) => result.skipped).length, 1);
  assert.deepEqual(calls.taskUpdates, [{ taskId: TASK_ID, status: "done" }]);
  assert.equal(calls.complete.length, 1);
  assert.ok(calls.audits.some((audit) => audit.p_error_code === "duplicate_execution"));
});

test("a cross-process begin race is treated as duplicate execution", async () => {
  const { client, calls } = makeClient({
    beginError: { message: "approval execution is already in progress" },
  });
  const result = await executeApprovedTaskStatusChange(client, context(), approvalRow());

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(result.executed, false);
  assert.equal(result.errorCode, "duplicate_execution");
  assert.deepEqual(calls.taskUpdates, []);
  assert.equal(calls.audits.at(-1)?.p_error_code, "duplicate_execution");
});

test("permission failures stop execution and record a denial", async () => {
  const { client, calls } = makeClient();
  const result = await executeApprovedTaskStatusChange(
    client,
    context("viewer"),
    approvalRow()
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.errorCode, "permission_denied");
  assert.equal(calls.rpc.some((call) => call.name === "begin_company_approval_execution"), false);
  assert.equal(calls.audits[0].p_action, "permission_check");
  assert.equal(calls.audits[0].p_outcome, "denied");
  assert.equal(calls.audits[0].p_permission_allowed, false);
});

test("requesters cannot execute their own approval requests", async () => {
  const { client, calls } = makeClient();
  const result = await executeApprovedTaskStatusChange(
    client,
    context("manager"),
    approvalRow({ user_id: USER_ID })
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.errorCode, "self_approval_not_allowed");
  assert.equal(
    calls.rpc.some((call) => call.name === "begin_company_approval_execution"),
    false
  );
  assert.equal(calls.audits[0].p_action, "permission_check");
  assert.equal(calls.audits[0].p_outcome, "denied");
  assert.equal(calls.audits[0].p_error_code, "self_approval_not_allowed");
});

test("audit recording rejects a missing or invalid company id", async () => {
  const { client, calls } = makeClient();
  const invalid = { ...context(), companyId: "not-a-uuid" };

  const recorded = await recordApprovalAuditEvent(
    client,
    invalid,
    {
      action: "permission_check",
      outcome: "permitted",
      operation: "approval_decision",
      details: {},
    }
  );

  assert.equal(recorded, false);
  assert.deepEqual(calls.rpc, []);
});

test("payload mismatches stop execution before the begin RPC", async () => {
  const { client, calls } = makeClient();
  const result = await executeApprovedTaskStatusChange(
    client,
    context(),
    approvalRow({
      details: { taskId: TASK_ID, fromStatus: "in_progress", toStatus: "todo" },
    })
  );

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "invalid_approval_payload");
  assert.equal(calls.rpc.some((call) => call.name === "begin_company_approval_execution"), false);
  assert.equal(calls.audits[0].p_outcome, "denied");
  assert.equal(calls.audits[0].p_operation, "approval_execution_payload_check");
});

test("task update failure completes the approval as failed without claiming success", async () => {
  const { client, calls } = makeClient({ updateError: { message: "update blocked" } });
  const result = await executeApprovedTaskStatusChange(client, context(), approvalRow());

  assert.equal(result.ok, false);
  assert.equal(result.executed, false);
  assert.equal(result.errorCode, "task_status_update_failed");
  assert.equal(calls.complete[0].failureReason, "The task status could not be updated.");
  assert.equal(calls.audits.at(-1)?.p_outcome, "failed");
});

test("verification failure completes the approval as failed", async () => {
  const { client, calls } = makeClient({ verifiedStatus: "in_progress" });
  const result = await executeApprovedTaskStatusChange(client, context(), approvalRow());

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "task_status_verification_failed");
  assert.equal(result.executed, false);
  assert.equal(calls.complete[0].failureReason, "The task status could not be verified.");
});

test("a task changed after approval is not overwritten", async () => {
  const { client, calls } = makeClient({ taskStatus: "todo" });
  const result = await executeApprovedTaskStatusChange(client, context(), approvalRow());

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "task_changed_since_approval");
  assert.deepEqual(calls.taskUpdates, []);
  assert.equal(
    calls.complete[0].failureReason,
    "The task changed after approval, so the status change was not applied."
  );
});

test("begin and completion failures do not mark execution as successful", async () => {
  const beginFailure = makeClient({
    beginError: { message: "approval request not found" },
  });
  const beginResult = await executeApprovedTaskStatusChange(
    beginFailure.client,
    context(),
    approvalRow()
  );
  assert.equal(beginResult.ok, false);
  assert.equal(beginResult.errorCode, "approval_execution_begin_failed");
  assert.deepEqual(beginFailure.calls.taskUpdates, []);

  const completionFailure = makeClient({ completeStatus: "executing" });
  const completionResult = await executeApprovedTaskStatusChange(
    completionFailure.client,
    context(),
    approvalRow()
  );
  assert.equal(completionResult.ok, false);
  assert.equal(completionResult.errorCode, "approval_execution_completion_failed");
  assert.equal(completionResult.executed, false);
});

test("decision route uses company-scoped RPCs and audited execution", async () => {
  const routeSource = await readFile(
    new URL("../src/app/api/approvals/decisions/route.ts", import.meta.url),
    "utf8"
  );
  assert.match(routeSource, /decide_company_approval/);
  assert.match(routeSource, /approval_company_id_for_reviewer/);
  assert.match(routeSource, /companyRoleForEmployeeRole/);
  assert.match(routeSource, /executeApprovedTaskStatusChange/);
  assert.match(routeSource, /p_details/);
  assert.match(routeSource, /auditEventId/);
  assert.match(routeSource, /already_decided/);
  assert.match(routeSource, /if \(payload\.decision === "approved"\)/);
  assert.match(routeSource, /approverUserId/);
  assert.match(routeSource, /You cannot approve your own request/);
  assert.match(routeSource, /Approval review permission required/);
  assert.ok(
    routeSource.indexOf("approval_company_id_for_reviewer") <
      routeSource.indexOf("decide_company_approval"),
    "company must be resolved before the decision is recorded"
  );
  assert.doesNotMatch(routeSource, /recordApprovalAuditEvent/);
  assert.doesNotMatch(routeSource, /getEmployeeCompanyMembership/);
  assert.doesNotMatch(routeSource, /membership\.companyId/);
  assert.doesNotMatch(routeSource, /decide_approval/);
  assert.doesNotMatch(routeSource, /begin_approval_execution/);
  assert.doesNotMatch(routeSource, /update_my_marque_task_status/);
  assert.doesNotMatch(routeSource, /error: decision\.error\.message/);
});

test("assistant approval checks expose verified execution results", async () => {
  const runtimeSource = await readFile(
    new URL("../src/lib/employee/assistantToolRuntime.ts", import.meta.url),
    "utf8"
  );
  for (const field of [
    "execution_started_at",
    "execution_completed_at",
    "execution_result",
    "failure_reason",
  ]) {
    assert.ok(runtimeSource.includes(field), `missing approval field: ${field}`);
    assert.ok(runtimeSource.includes(field.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())));
  }
});
