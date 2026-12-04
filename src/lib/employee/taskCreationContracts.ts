import {
  parseCreateTaskPayload,
  type CreateTaskInput,
  type ParseResult,
} from "@/lib/employee/projectTaskInput";
import type { TaskPriority } from "@/lib/employee/operationalTypes";
import { hasPermission, type EmployeeRole } from "@/lib/employee/roles";

export const AI_TASK_CREATION_TOOL_NAME = "request_task_creation" as const;

export const aiTaskCreationWorkflowStates = [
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
] as const;

export type AiTaskCreationWorkflowState = (typeof aiTaskCreationWorkflowStates)[number];

const aiTaskCreationWorkflowStateSet: ReadonlySet<string> = new Set(aiTaskCreationWorkflowStates);

export function isAiTaskCreationWorkflowState(value: unknown): value is AiTaskCreationWorkflowState {
  return typeof value === "string" && aiTaskCreationWorkflowStateSet.has(value);
}

export type AiTaskCreationWorkflowTerminalState = Extract<
  AiTaskCreationWorkflowState,
  "rejected" | "executed" | "expired" | "failed" | "cancelled"
>;

export interface AiTaskCreationWorkflowTransition {
  from: AiTaskCreationWorkflowState;
  to: AiTaskCreationWorkflowState;
  reason: string;
}

export interface AiTaskCreationWorkflowTransitionResult {
  ok: boolean;
  from: AiTaskCreationWorkflowState;
  to: AiTaskCreationWorkflowState;
  reason: string;
}

export const TASK_DRAFT_MIN_TITLE_LENGTH = 3;
export const TASK_DRAFT_MAX_TITLE_LENGTH = 160;
export const TASK_DRAFT_MAX_DESCRIPTION_LENGTH = 2000;
export const TASK_DRAFT_PRIORITIES: readonly TaskPriority[] = ["low", "medium", "high"];

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DUE_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const TASK_DRAFT_INPUT_KEYS = new Set([
  "projectId",
  "title",
  "description",
  "assigneeId",
  "priority",
  "dueDate",
]);

const AI_TASK_CREATION_APPROVAL_PAYLOAD_KEYS = new Set([
  "kind",
  "workflowId",
  "draftId",
  "companyId",
  "requesterUserId",
  "draft",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isTaskDraftPriority(value: unknown): value is TaskPriority {
  return value === "low" || value === "medium" || value === "high";
}

function unknownKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(value).filter((key) => !allowed.has(key));
}

export function isTaskDraftDueDate(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string" || !DUE_DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export interface TaskDraftInput {
  projectId: string;
  title: string;
  description: string;
  assigneeId: string;
  priority: TaskPriority;
  dueDate: string | null;
}

export type TaskDraftSnapshot = TaskDraftInput;

function dueDateToIso(value: string | null): string | null {
  return value ? `${value}T00:00:00.000Z` : null;
}

function isoToDueDate(value: string | null): string | null {
  if (!value) return null;
  const match = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z$/.exec(value);
  return match?.[1] ?? null;
}

export function validateTaskDraftInput(payload: unknown): ParseResult<TaskDraftInput> {
  if (!isRecord(payload)) {
    return { ok: false, error: "Invalid task draft." };
  }

  const extraKeys = unknownKeys(payload, TASK_DRAFT_INPUT_KEYS);
  if (extraKeys.length > 0) {
    if (extraKeys.includes("status")) {
      return { ok: false, error: "Task status cannot be set during AI task creation." };
    }
    return { ok: false, error: "Task draft contains unsupported fields." };
  }

  const legacy = parseCreateTaskPayload(payload);
  if (!legacy.ok) {
    return legacy;
  }

  const dueDate = isoToDueDate(legacy.value.dueDate);
  if (legacy.value.dueDate !== null && dueDate === null) {
    return { ok: false, error: "Enter a valid deadline." };
  }

  return {
    ok: true,
    value: {
      projectId: legacy.value.projectId,
      title: legacy.value.title,
      description: legacy.value.description,
      assigneeId: legacy.value.assigneeId,
      priority: legacy.value.priority,
      dueDate,
    },
  };
}

export function parseTaskDraftInput(payload: unknown): ParseResult<TaskDraftInput> {
  return validateTaskDraftInput(payload);
}

export function parseTaskDraftSnapshot(payload: unknown): ParseResult<TaskDraftSnapshot> {
  if (!isRecord(payload)) {
    return { ok: false, error: "Invalid task draft snapshot." };
  }

  const extraKeys = unknownKeys(payload, TASK_DRAFT_INPUT_KEYS);
  if (extraKeys.length > 0) {
    if (extraKeys.includes("status")) {
      return { ok: false, error: "Task status cannot be set during AI task creation." };
    }
    return { ok: false, error: "Task draft snapshot contains unsupported fields." };
  }

  const missing = [...TASK_DRAFT_INPUT_KEYS].filter((key) => !(key in payload));
  if (missing.length > 0) {
    return { ok: false, error: "Task draft snapshot must include all canonical fields." };
  }

  if (!("description" in payload) || payload.description === undefined) {
    return { ok: false, error: "Task draft snapshot description is required." };
  }
  if (!("dueDate" in payload) || payload.dueDate === undefined) {
    return { ok: false, error: "Task draft snapshot dueDate is required." };
  }

  const legacy = parseCreateTaskPayload(payload);
  if (!legacy.ok) {
    return legacy;
  }

  const dueDate = isoToDueDate(legacy.value.dueDate);
  if (legacy.value.dueDate !== null && dueDate === null) {
    return { ok: false, error: "Enter a valid deadline." };
  }

  return {
    ok: true,
    value: {
      projectId: legacy.value.projectId,
      title: legacy.value.title,
      description: legacy.value.description,
      assigneeId: legacy.value.assigneeId,
      priority: legacy.value.priority,
      dueDate,
    },
  };
}

export function toDirectCreateTaskInput(draft: TaskDraftInput): CreateTaskInput {
  return {
    projectId: draft.projectId,
    title: draft.title,
    description: draft.description,
    assigneeId: draft.assigneeId,
    priority: draft.priority,
    dueDate: dueDateToIso(draft.dueDate),
  };
}

export interface AiTaskCreationApprovalPayload {
  kind: "ai_task_creation";
  workflowId: string;
  draftId: string;
  companyId: string;
  requesterUserId: string;
  draft: TaskDraftSnapshot;
}

export function parseAiTaskCreationApprovalPayload(
  payload: unknown
): ParseResult<AiTaskCreationApprovalPayload> {
  if (!isRecord(payload)) {
    return { ok: false, error: "Invalid AI task-creation approval payload." };
  }

  const extraKeys = unknownKeys(payload, AI_TASK_CREATION_APPROVAL_PAYLOAD_KEYS);
  if (extraKeys.length > 0) {
    return { ok: false, error: "AI task-creation approval payload contains unsupported fields." };
  }

  const missing = [...AI_TASK_CREATION_APPROVAL_PAYLOAD_KEYS].filter((key) => !(key in payload));
  if (missing.length > 0) {
    return { ok: false, error: "AI task-creation approval payload is missing required fields." };
  }

  if (payload.kind !== "ai_task_creation") {
    return { ok: false, error: "Invalid AI task-creation approval kind." };
  }

  if (!isUuid(payload.workflowId)) {
    return { ok: false, error: "workflowId must be a valid UUID." };
  }
  if (!isUuid(payload.draftId)) {
    return { ok: false, error: "draftId must be a valid UUID." };
  }
  if (!isUuid(payload.companyId)) {
    return { ok: false, error: "companyId must be a valid UUID." };
  }
  if (!isUuid(payload.requesterUserId)) {
    return { ok: false, error: "requesterUserId must be a valid UUID." };
  }

  const draft = parseTaskDraftSnapshot(payload.draft);
  if (!draft.ok) {
    return { ok: false, error: draft.error };
  }

  return {
    ok: true,
    value: {
      kind: "ai_task_creation",
      workflowId: payload.workflowId,
      draftId: payload.draftId,
      companyId: payload.companyId,
      requesterUserId: payload.requesterUserId,
      draft: draft.value,
    },
  };
}

export interface AiTaskCreationApprovalDraftDetails extends AiTaskCreationApprovalPayload {
  source: "employee_assistant";
}

export interface PreparedAiTaskDraft {
  workflowId: string;
  draftId: string;
  snapshotVersion: number;
  snapshotHash: string;
  projectName: string;
  projectCode: string;
  assigneeName: string;
  draft: TaskDraftSnapshot;
}

export interface AiTaskCreationSubmissionConfirmation {
  workflowId: string;
  draftId: string;
  snapshotVersion: number;
  snapshotHash: string;
}

const PREPARED_AI_TASK_DRAFT_KEYS = new Set([
  "workflowId",
  "draftId",
  "snapshotVersion",
  "snapshotHash",
  "projectName",
  "projectCode",
  "assigneeName",
  "draft",
]);
const AI_TASK_CREATION_SUBMISSION_KEYS = new Set([
  "workflowId",
  "draftId",
  "snapshotVersion",
  "snapshotHash",
]);

export function parsePreparedAiTaskDraft(payload: unknown): ParseResult<PreparedAiTaskDraft> {
  if (!isRecord(payload)) {
    return { ok: false, error: "Invalid prepared AI task draft." };
  }

  if (unknownKeys(payload, PREPARED_AI_TASK_DRAFT_KEYS).length > 0) {
    return { ok: false, error: "Prepared AI task draft contains unsupported fields." };
  }
  if ([...PREPARED_AI_TASK_DRAFT_KEYS].some((key) => !(key in payload))) {
    return { ok: false, error: "Prepared AI task draft is missing required fields." };
  }
  if (!isUuid(payload.workflowId) || !isUuid(payload.draftId)) {
    return { ok: false, error: "Prepared AI task draft references are invalid." };
  }
  if (
    typeof payload.snapshotVersion !== "number" ||
    !Number.isSafeInteger(payload.snapshotVersion) ||
    payload.snapshotVersion < 1
  ) {
    return { ok: false, error: "Prepared AI task draft version is invalid." };
  }
  if (typeof payload.snapshotHash !== "string" || !/^[0-9a-f]{64}$/i.test(payload.snapshotHash)) {
    return { ok: false, error: "Prepared AI task draft snapshot hash is invalid." };
  }
  if (
    typeof payload.projectName !== "string" ||
    !payload.projectName.trim() ||
    typeof payload.projectCode !== "string" ||
    !payload.projectCode.trim() ||
    typeof payload.assigneeName !== "string" ||
    !payload.assigneeName.trim()
  ) {
    return { ok: false, error: "Prepared AI task draft labels are invalid." };
  }

  const draft = parseTaskDraftSnapshot(payload.draft);
  if (!draft.ok) return { ok: false, error: draft.error };

  return {
    ok: true,
    value: {
      workflowId: payload.workflowId,
      draftId: payload.draftId,
      snapshotVersion: payload.snapshotVersion,
      snapshotHash: payload.snapshotHash,
      projectName: payload.projectName.trim(),
      projectCode: payload.projectCode.trim(),
      assigneeName: payload.assigneeName.trim(),
      draft: draft.value,
    },
  };
}

export function parseAiTaskCreationSubmissionConfirmation(
  payload: unknown
): ParseResult<AiTaskCreationSubmissionConfirmation> {
  if (!isRecord(payload)) {
    return { ok: false, error: "Invalid AI task-creation confirmation." };
  }

  if (unknownKeys(payload, AI_TASK_CREATION_SUBMISSION_KEYS).length > 0) {
    return { ok: false, error: "AI task-creation confirmation contains unsupported fields." };
  }
  if ([...AI_TASK_CREATION_SUBMISSION_KEYS].some((key) => !(key in payload))) {
    return { ok: false, error: "AI task-creation confirmation is missing required fields." };
  }
  if (!isUuid(payload.workflowId) || !isUuid(payload.draftId)) {
    return { ok: false, error: "AI task-creation confirmation references are invalid." };
  }
  if (
    typeof payload.snapshotVersion !== "number" ||
    !Number.isSafeInteger(payload.snapshotVersion) ||
    payload.snapshotVersion < 1
  ) {
    return { ok: false, error: "AI task-creation confirmation version is invalid." };
  }
  if (typeof payload.snapshotHash !== "string" || !/^[0-9a-f]{64}$/i.test(payload.snapshotHash)) {
    return { ok: false, error: "AI task-creation confirmation hash is invalid." };
  }

  return {
    ok: true,
    value: {
      workflowId: payload.workflowId,
      draftId: payload.draftId,
      snapshotVersion: payload.snapshotVersion,
      snapshotHash: payload.snapshotHash,
    },
  };
}

export function canPrepareAiTaskDraft(role: EmployeeRole): boolean {
  return hasPermission(role, "workspace:view");
}

export function canSubmitAiTaskCreationRequest(role: EmployeeRole): boolean {
  return role !== "viewer" && hasPermission(role, "tasks:manage");
}

export function canReviewAiTaskCreationRequest(role: EmployeeRole): boolean {
  return hasPermission(role, "approvals:review");
}

export function isAiTaskCreationRequesterSelfApproval(
  requesterUserId: string,
  reviewerUserId: string
): boolean {
  return isUuid(requesterUserId) && isUuid(reviewerUserId) && requesterUserId === reviewerUserId;
}

export type ExistingApprovalToolName = "request_task_status_change" | "send_email";
export type ApprovalToolName = ExistingApprovalToolName | typeof AI_TASK_CREATION_TOOL_NAME;

export function isAiTaskCreationApprovalToolName(value: unknown): value is typeof AI_TASK_CREATION_TOOL_NAME {
  return value === AI_TASK_CREATION_TOOL_NAME;
}

export function isExistingApprovalToolName(value: unknown): value is ExistingApprovalToolName {
  return value === "request_task_status_change" || value === "send_email";
}

export function isTaskDraftPriorityValue(value: unknown): value is TaskPriority {
  return isTaskDraftPriority(value);
}
