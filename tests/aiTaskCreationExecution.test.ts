import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseAiTaskCreationExecutionResult,
  parsePersistedAiTaskCreationOutcome,
  resolveAiTaskCreationApprovalStatus,
} from "../src/lib/employee/aiTaskCreationExecution.ts";

const APPROVAL_ID = "11111111-1111-4111-8111-111111111111";
const TASK_ID = "22222222-2222-4222-8222-222222222222";
const AUDIT_ID = "33333333-3333-4333-8333-333333333333";
const TASK_CODE = "TASK-A1B2C3D4";

test("AI task execution reports verified task details for first execution and duplicate replay", () => {
  const created = parseAiTaskCreationExecutionResult({
    status: "executed",
    approvalStatus: "executed",
    taskId: TASK_ID,
    taskCode: TASK_CODE,
    auditEventId: AUDIT_ID,
    verified: true,
  });
  assert.deepEqual(created, {
    ok: true,
    executed: true,
    skipped: false,
    approvalStatus: "executed",
    taskId: TASK_ID,
    taskCode: TASK_CODE,
    auditEventId: AUDIT_ID,
    message: `Task ${TASK_CODE} was created and verified.`,
  });

  const replay = parseAiTaskCreationExecutionResult({
    status: "already_executed",
    approvalStatus: "executed",
    taskId: TASK_ID,
    taskCode: TASK_CODE,
    auditEventId: AUDIT_ID,
    verified: true,
  });
  assert.equal(replay?.ok, true);
  assert.equal(replay?.skipped, true);
  assert.equal(replay?.message, `Task ${TASK_CODE} was already created and verified.`);
});

test("expired and rejected approvals cannot produce task execution success", () => {
  const expired = parseAiTaskCreationExecutionResult({
    status: "expired",
    approvalStatus: "approved",
    taskId: null,
    auditEventId: AUDIT_ID,
  });
  assert.equal(expired?.ok, false);
  assert.equal(expired?.approvalStatus, "expired");
  assert.equal(expired?.errorCode, "approval_expired");

  const rejected = parseAiTaskCreationExecutionResult({
    status: "rejected",
    approvalStatus: "rejected",
    taskId: null,
    auditEventId: AUDIT_ID,
  });
  assert.equal(rejected?.ok, false);
  assert.equal(rejected?.approvalStatus, "rejected");
  assert.equal(rejected?.errorCode, "approval_rejected");
});

test("approved AI task requests expire at execution deadline until a task is linked", () => {
  const now = Date.parse("2026-12-04T12:00:00.000Z");
  assert.equal(
    resolveAiTaskCreationApprovalStatus(
      "approved",
      "2026-12-04T11:59:59.000Z",
      null,
      now
    ),
    "expired"
  );
  assert.equal(
    resolveAiTaskCreationApprovalStatus(
      "approved",
      "2026-12-04T12:00:01.000Z",
      null,
      now
    ),
    "approved"
  );
  assert.equal(
    resolveAiTaskCreationApprovalStatus(
      "executed",
      "2026-12-04T11:00:00.000Z",
      TASK_ID,
      now
    ),
    "executed"
  );
});

test("execution failure is reported without a task id or success-shaped fallback", () => {
  const failed = parseAiTaskCreationExecutionResult({
    status: "failed",
    approvalStatus: "failed",
    taskId: null,
    errorCode: "project_not_active_or_authorized",
    message: "The approved project is no longer active or authorised.",
    auditEventId: AUDIT_ID,
    verified: false,
  });
  assert.equal(failed?.ok, false);
  assert.equal(failed?.executed, false);
  assert.equal(failed?.taskId, undefined);
  assert.equal(failed?.errorCode, "project_not_active_or_authorized");
  assert.equal(failed?.auditEventId, AUDIT_ID);
});

test("unverified, mismatched and malformed execution results are rejected", () => {
  assert.equal(
    parseAiTaskCreationExecutionResult({
      status: "executed",
      approvalStatus: "executed",
      taskId: TASK_ID,
      taskCode: TASK_CODE,
      auditEventId: AUDIT_ID,
      verified: false,
    }),
    null
  );
  assert.equal(
    parseAiTaskCreationExecutionResult({
      status: "executed",
      approvalStatus: "executed",
      taskId: TASK_ID,
      taskCode: TASK_CODE,
      auditEventId: "not-an-audit-id",
      verified: true,
    }),
    null
  );
  assert.equal(
    parseAiTaskCreationExecutionResult({
      status: "executed",
      approvalStatus: "approved",
      taskId: TASK_ID,
      taskCode: TASK_CODE,
      auditEventId: AUDIT_ID,
      verified: true,
    }),
    null
  );
});

test("employee assistant accepts only persisted execution outcomes linked to the approval task", () => {
  const result = {
    verified: true,
    taskId: TASK_ID,
    taskCode: TASK_CODE,
    auditEventId: AUDIT_ID,
    workflowId: APPROVAL_ID,
  };
  assert.deepEqual(parsePersistedAiTaskCreationOutcome("executed", TASK_ID, result), {
    verified: true,
    taskId: TASK_ID,
    taskCode: TASK_CODE,
    auditEventId: AUDIT_ID,
  });
  assert.equal(parsePersistedAiTaskCreationOutcome("executed", APPROVAL_ID, result), null);
});

test("employee assistant reports verified failed execution with no created task", () => {
  assert.deepEqual(
    parsePersistedAiTaskCreationOutcome("failed", null, {
      verified: false,
      taskCreated: false,
      errorCode: "assignee_not_eligible",
      auditEventId: AUDIT_ID,
    }),
    {
      verified: false,
      taskCreated: false,
      errorCode: "assignee_not_eligible",
      auditEventId: AUDIT_ID,
    }
  );
  assert.equal(
    parsePersistedAiTaskCreationOutcome("failed", TASK_ID, {
      verified: false,
      taskCreated: false,
      errorCode: "assignee_not_eligible",
      auditEventId: AUDIT_ID,
    }),
    null
  );
});
