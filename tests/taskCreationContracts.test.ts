import { test } from "node:test";
import assert from "node:assert/strict";

import {
  parseCreateTaskPayload,
  type CreateTaskInput,
} from "../src/lib/employee/projectTaskInput.ts";
import { hasPermission } from "../src/lib/employee/roles.ts";
import {
  AI_TASK_CREATION_TOOL_NAME,
  TASK_DRAFT_MAX_DESCRIPTION_LENGTH,
  TASK_DRAFT_MAX_TITLE_LENGTH,
  aiTaskCreationWorkflowStates,
  canPrepareAiTaskDraft,
  canReviewAiTaskCreationRequest,
  canSubmitAiTaskCreationRequest,
  isAiTaskCreationWorkflowState,
  isTaskDraftDueDate,
  parseAiTaskCreationApprovalPayload,
  parseTaskDraftInput,
  parseTaskDraftSnapshot,
  validateTaskDraftInput,
  type AiTaskCreationApprovalPayload,
  type TaskDraftInput,
} from "../src/lib/employee/taskCreationContracts.ts";

const projectId = "3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80";
const assigneeId = "29d7d192-5b89-4d6f-b6e6-d91b840e6f0f";
const workflowId = "11111111-1111-4111-8111-111111111111";
const draftId = "22222222-2222-4222-8222-222222222222";
const companyId = "44444444-4444-4444-8444-444444444444";
const requesterId = "55555555-5555-4555-8555-555555555555";

function validDraft(): TaskDraftInput {
  return {
    projectId,
    title: "Prepare delivery timeline",
    description: "Share the first draft.",
    assigneeId,
    priority: "high",
    dueDate: "2026-12-01",
  };
}

function validApprovalPayload(): AiTaskCreationApprovalPayload {
  return {
    kind: "ai_task_creation",
    workflowId,
    draftId,
    companyId,
    requesterUserId: requesterId,
    draft: {
      ...validDraft(),
    },
  };
}

test("workflow states include the agreed AI task-creation lifecycle", () => {
  assert.deepEqual(aiTaskCreationWorkflowStates, [
    "requested",
    "awaiting_information",
    "projects_searched",
    "project_resolved",
    "status_checked",
    "draft_prepared",
    "awaiting_approval",
    "approved",
    "rejected",
    "executing",
    "executed",
    "expired",
    "failed",
    "cancelled",
  ]);
  assert.equal(isAiTaskCreationWorkflowState("draft_prepared"), true);
  assert.equal(isAiTaskCreationWorkflowState("unknown"), false);
});

test("task draft validation accepts valid drafts and normalizes fields", () => {
  const result = parseTaskDraftInput({
    projectId,
    title: "  Prepare delivery timeline  ",
    description: "  Share the first draft.  ",
    assigneeId,
    priority: "medium",
    dueDate: "2026-12-01",
  });

  assert.deepEqual(result, {
    ok: true,
    value: {
      projectId,
      title: "Prepare delivery timeline",
      description: "Share the first draft.",
      assigneeId,
      priority: "medium",
      dueDate: "2026-12-01",
    },
  });
});

test("task draft validation enforces required fields, UUIDs, lengths, priority, and due date", () => {
  assert.equal(parseTaskDraftInput({ ...validDraft(), projectId: "bad-uuid" }).ok, false);
  assert.equal(parseTaskDraftInput({ ...validDraft(), assigneeId: "bad-uuid" }).ok, false);
  assert.equal(parseTaskDraftInput({ ...validDraft(), title: "ab" }).ok, false);
  assert.equal(
    parseTaskDraftInput({ ...validDraft(), title: "a".repeat(TASK_DRAFT_MAX_TITLE_LENGTH + 1) }).ok,
    false
  );
  assert.equal(
    parseTaskDraftInput({
      ...validDraft(),
      description: "a".repeat(TASK_DRAFT_MAX_DESCRIPTION_LENGTH + 1),
    }).ok,
    false
  );
  assert.equal(parseTaskDraftInput({ ...validDraft(), priority: "urgent" }).ok, false);
  assert.equal(parseTaskDraftInput({ ...validDraft(), dueDate: "2026-02-30" }).ok, false);
  assert.equal(parseTaskDraftInput({ ...validDraft(), dueDate: "12/01/2026" }).ok, false);
  assert.equal(isTaskDraftDueDate("2026-12-01"), true);
  assert.equal(isTaskDraftDueDate(null), true);
  assert.equal(isTaskDraftDueDate("2026-2-1"), false);
});

test("task draft validation accepts boundary lengths and null dueDate", () => {
  assert.equal(parseTaskDraftInput({ ...validDraft(), title: "abc" }).ok, true);
  assert.equal(
    parseTaskDraftInput({ ...validDraft(), title: "a".repeat(TASK_DRAFT_MAX_TITLE_LENGTH) }).ok,
    true
  );
  assert.equal(
    parseTaskDraftInput({
      ...validDraft(),
      description: "a".repeat(TASK_DRAFT_MAX_DESCRIPTION_LENGTH),
    }).ok,
    true
  );
  assert.equal(parseTaskDraftInput({ ...validDraft(), dueDate: null }).ok, true);
});

test("task draft validation excludes task status and rejects unknown properties", () => {
  const result = parseTaskDraftInput({ ...validDraft(), status: "todo" });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /status/i);

  const validate = validateTaskDraftInput({ ...validDraft(), status: "in_progress" });
  assert.equal(validate.ok, false);

  for (const key of ["taskId", "companyId", "createdBy", "approvalId", "unknownField"]) {
    const invalid = parseTaskDraftInput({ ...validDraft(), [key]: "value" });
    assert.equal(invalid.ok, false, key);
  }
});

test("task draft validation rejects non-object and array payloads", () => {
  for (const payload of [null, undefined, "draft", 123, true, [], ["draft"]]) {
    assert.equal(parseTaskDraftInput(payload).ok, false);
  }
});

test("existing optional draft input normalization remains correct", () => {
  const descriptionOmitted = parseTaskDraftInput({
    projectId,
    title: "Draft title",
    assigneeId,
    priority: "low",
    dueDate: "2026-12-01",
  });
  assert.equal(descriptionOmitted.ok, true);
  if (descriptionOmitted.ok) assert.equal(descriptionOmitted.value.description, "");

  const dueDateOmitted = parseTaskDraftInput({
    projectId,
    title: "Draft title",
    description: "Desc",
    assigneeId,
    priority: "low",
  });
  assert.equal(dueDateOmitted.ok, true);
  if (dueDateOmitted.ok) assert.equal(dueDateOmitted.value.dueDate, null);

  const dueDateEmpty = parseTaskDraftInput({ ...validDraft(), dueDate: "" });
  assert.equal(dueDateEmpty.ok, true);
  if (dueDateEmpty.ok) assert.equal(dueDateEmpty.value.dueDate, null);
});

test("task draft validation stays compatible with existing direct task creation rules", () => {
  const draft = validDraft();
  const legacy = parseCreateTaskPayload({ ...draft });
  const shared = parseTaskDraftInput(draft);

  assert.equal(legacy.ok, true);
  assert.equal(shared.ok, true);
  if (legacy.ok && shared.ok) {
    const legacyValue: CreateTaskInput = legacy.value;
    assert.equal(shared.value.projectId, legacyValue.projectId);
    assert.equal(shared.value.title, legacyValue.title);
    assert.equal(shared.value.description, legacyValue.description);
    assert.equal(shared.value.assigneeId, legacyValue.assigneeId);
    assert.equal(shared.value.priority, legacyValue.priority);
    assert.equal(shared.value.dueDate, "2026-12-01");
  }
});

test("AI task-creation approval payload validates required references and canonical draft snapshot", () => {
  const parsed = parseAiTaskCreationApprovalPayload(validApprovalPayload());
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.kind, "ai_task_creation");
    assert.equal(parsed.value.workflowId, workflowId);
    assert.equal(parsed.value.draftId, draftId);
  }

  assert.equal(parseAiTaskCreationApprovalPayload({ ...validApprovalPayload(), kind: "send_email" }).ok, false);
  assert.equal(parseAiTaskCreationApprovalPayload({ ...validApprovalPayload(), workflowId: "bad" }).ok, false);
  assert.equal(
    parseAiTaskCreationApprovalPayload({
      ...validApprovalPayload(),
      draft: { ...validDraft(), projectId: "bad" },
    }).ok,
    false
  );
  assert.equal(
    parseAiTaskCreationApprovalPayload({
      ...validApprovalPayload(),
      draft: { ...validDraft(), status: "todo" },
    }).ok,
    false
  );
});

test("AI approval payload rejects unknown top-level properties and missing required fields", () => {
  assert.equal(
    parseAiTaskCreationApprovalPayload({ ...validApprovalPayload(), approvalStatus: "approved" }).ok,
    false
  );
  assert.equal(parseAiTaskCreationApprovalPayload({ ...validApprovalPayload(), taskId: projectId }).ok, false);
  assert.equal(
    parseAiTaskCreationApprovalPayload({ ...validApprovalPayload(), reviewerId: requesterId }).ok,
    false
  );

  for (const key of ["kind", "workflowId", "draftId", "companyId", "requesterUserId", "draft"] as const) {
    const payload = { ...validApprovalPayload() } as Record<string, unknown>;
    delete payload[key];
    assert.equal(parseAiTaskCreationApprovalPayload(payload).ok, false, key);
  }
});

test("canonical approval snapshot requires explicit normalized fields", () => {
  const missingDescription = { ...validDraft() } as Record<string, unknown>;
  delete missingDescription.description;
  assert.equal(
    parseAiTaskCreationApprovalPayload({ ...validApprovalPayload(), draft: missingDescription }).ok,
    false
  );

  const missingDueDate = { ...validDraft() } as Record<string, unknown>;
  delete missingDueDate.dueDate;
  assert.equal(
    parseAiTaskCreationApprovalPayload({ ...validApprovalPayload(), draft: missingDueDate }).ok,
    false
  );

  assert.equal(parseTaskDraftSnapshot(missingDescription).ok, false);
  assert.equal(parseTaskDraftSnapshot(missingDueDate).ok, false);
  assert.equal(parseTaskDraftSnapshot({ ...validDraft(), unknown: "x" }).ok, false);
});

test("AI approval payload and snapshot reject non-object and array payloads", () => {
  for (const payload of [null, undefined, "payload", 123, [], {}.constructor]) {
    assert.equal(parseAiTaskCreationApprovalPayload(payload).ok, false);
  }
  for (const payload of [null, undefined, "draft", 123, []]) {
    assert.equal(parseTaskDraftSnapshot(payload).ok, false);
  }
});

test("AI approval payload contract distinguishes existing approval tool names", () => {
  assert.equal(AI_TASK_CREATION_TOOL_NAME, "request_task_creation");
  const payload = validApprovalPayload();
  assert.notEqual(payload.kind, "request_task_status_change");
  assert.notEqual(payload.kind, "send_email");
});

test("permission helpers represent the agreed draft/submit/review matrix without replacing server checks", () => {
  assert.equal(canPrepareAiTaskDraft("viewer"), true);
  assert.equal(canPrepareAiTaskDraft("staff"), true);
  assert.equal(canPrepareAiTaskDraft("manager"), true);
  assert.equal(canPrepareAiTaskDraft("admin"), true);

  assert.equal(canSubmitAiTaskCreationRequest("viewer"), false);
  assert.equal(canSubmitAiTaskCreationRequest("staff"), true);
  assert.equal(canSubmitAiTaskCreationRequest("manager"), true);
  assert.equal(canSubmitAiTaskCreationRequest("admin"), true);

  assert.equal(canReviewAiTaskCreationRequest("viewer"), false);
  assert.equal(canReviewAiTaskCreationRequest("staff"), false);
  assert.equal(canReviewAiTaskCreationRequest("manager"), true);
  assert.equal(canReviewAiTaskCreationRequest("admin"), true);

  assert.equal(hasPermission("viewer", "tasks:manage"), false);
  assert.equal(hasPermission("staff", "tasks:manage"), true);
  assert.equal(hasPermission("manager", "approvals:review"), true);
  assert.equal(hasPermission("admin", "approvals:review"), true);
});
