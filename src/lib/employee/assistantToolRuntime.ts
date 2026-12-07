import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type { ToolExecutionResult } from "@/lib/toolCalling";
import { getAuthorizedEmailAccount } from "@/lib/email/accounts";
import { buildEmailApprovalRequest } from "@/lib/email/approval";
import { sha256Text } from "@/lib/email/validation";
import { hasPermission } from "@/lib/employee/roles";
import type { EmployeeSession } from "./session";
import {
  authorizeAssistantTool,
  buildApprovalRequest,
  parseAssistantToolArguments,
  requiresApproval,
  type AssistantCompanyRole,
  type AssistantToolArguments,
  type AssistantToolContext,
} from "./assistantTools";
import {
  approvalStatusLabels,
  projectStatusLabels,
  resolveApprovalStatus,
  taskPriorityLabels,
  taskStatusLabels,
  type ApprovalStatus,
  type ProjectStatus,
  type TaskPriority,
  type TaskStatus,
} from "./operationalTypes";
import {
  confirmAiProjectCreation,
  type AiProjectCreationOperations,
} from "@/lib/employee/aiProjectCreation";
import {
  parseAiProjectCreationClaim,
  parseAiProjectCreationExecution,
  parseAiProjectCreationReclaim,
  parsePreparedAiProjectDraft,
  type AiProjectCreationConfirmation,
  type AiProjectRecord,
} from "@/lib/employee/aiProjectCreationContracts";
import {
  classifyProjectRpcError,
  PROJECT_VERIFICATION_ERROR,
  type ProjectRpcFailure,
} from "@/lib/employee/projectRpcError";
import {
  parseCreateProjectPayload,
  suggestProjectCode,
} from "@/lib/employee/projectTaskInput";
import {
  parsePreparedAiTaskDraft,
  parseTaskDraftInput,
} from "@/lib/employee/taskCreationContracts";
import {
  parsePersistedAiTaskCreationOutcome,
  resolveAiTaskCreationApprovalStatus,
} from "@/lib/employee/aiTaskCreationExecution";

interface ProjectRow {
  id: string;
  project_code: string;
  name: string;
  status: ProjectStatus;
  progress_notes: string;
  blockers: unknown;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface TaskRow {
  id: string;
  task_code: string;
  title: string;
  description: string | null;
  project_id: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee_id: string | null;
  assignee_label: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface ApprovalRow {
  id: string;
  approval_ref: string;
  tool_name: string;
  summary: string;
  status: ApprovalStatus;
  requested_by: string | null;
  decision_by: string | null;
  decision_at: string | null;
  execution_started_at: string | null;
  execution_completed_at: string | null;
  execution_result: unknown;
  failure_reason: string | null;
  task_id: string | null;
  created_at: string;
  expires_at: string;
  details: unknown;
}

interface AuditInput {
  action: "permission_check" | "tool_dispatch" | "tool_execution";
  outcome: "permitted" | "denied" | "executed" | "failed";
  toolName?: string;
  operation?: string;
  requestId?: string;
  permissionAllowed?: boolean;
  requiredPermission?: string;
  approvalId?: string;
  errorCode?: string;
  details?: Record<string, unknown>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMPANY_ID_COLUMN = "company_id";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolSuccess(value: object): ToolExecutionResult {
  const content = JSON.stringify(value);
  if (typeof content !== "string") {
    return { ok: false, error: "The tool response could not be serialized." };
  }
  return { ok: true, content };
}

function toolFailure(error: string): ToolExecutionResult {
  return { ok: false, error };
}

interface FailureLike {
  code?: string | null;
  message?: string | null;
  status?: number | null;
}

function redactDiagnosticText(value: string): string {
  return value
    .replace(/\b(?:bearer\s+)[^\s]+/gi, "bearer [token]")
    .replace(/\b(access_token|refresh_token|code_verifier|client_secret|authorization_code|code)=[^\s&]+/gi, "$1=[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[token]")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi, "[uuid]")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/\b\d{6,}\b/g, "[number]")
    .slice(0, 300);
}

function reportFailure(toolName: string, operation: string, error: unknown): void {
  const failure = (error ?? {}) as FailureLike;
  console.error("[employee_assistant] operation failed", {
    tool: toolName,
    operation,
    code: typeof failure.code === "string" ? failure.code : null,
    status: typeof failure.status === "number" ? failure.status : null,
    message:
      typeof failure.message === "string"
        ? redactDiagnosticText(failure.message)
        : error instanceof Error
          ? redactDiagnosticText(error.message)
          : null,
  });
}

function blockersOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function titleCase(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function projectPayload(row: ProjectRow, taskCount: number) {
  return {
    id: row.id,
    code: row.project_code,
    name: row.name,
    status: row.status,
    statusLabel: projectStatusLabels[row.status] ?? titleCase(row.status),
    progressNotes: row.progress_notes,
    blockers: blockersOf(row.blockers),
    taskCount,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function taskPayload(row: TaskRow, projectName?: string) {
  return {
    id: row.id,
    code: row.task_code,
    title: row.title,
    description: row.description,
    projectId: row.project_id,
    project: projectName ?? null,
    status: row.status,
    statusLabel: taskStatusLabels[row.status] ?? titleCase(row.status),
    priority: row.priority,
    priorityLabel: taskPriorityLabels[row.priority] ?? titleCase(row.priority),
    assigneeId: row.assignee_id,
    assignee: row.assignee_label?.trim() || "Unassigned",
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function approvalPayload(row: ApprovalRow, now: number = Date.now()) {
  const status =
    row.tool_name === "request_task_creation"
      ? resolveAiTaskCreationApprovalStatus(row.status, row.expires_at, row.task_id, now)
      : resolveApprovalStatus(row.status, row.expires_at, now);
  const taskCreationOutcome =
    row.tool_name === "request_task_creation"
      ? parsePersistedAiTaskCreationOutcome(row.status, row.task_id, row.execution_result)
      : null;
  const verifiedTaskId =
    taskCreationOutcome?.verified === true ? taskCreationOutcome.taskId : null;
  return {
    id: row.id,
    ref: row.approval_ref,
    toolName: row.tool_name,
    summary: row.summary,
    status,
    statusLabel: approvalStatusLabels[status] ?? titleCase(status),
    requestedBy: row.requested_by,
    decisionBy: row.decision_by,
    decisionAt: row.decision_at,
    taskId: row.tool_name === "request_task_creation" ? verifiedTaskId : row.task_id,
    executionStartedAt: row.execution_started_at,
    executionCompletedAt: row.execution_completed_at,
    executionResult:
      row.tool_name === "request_task_creation" ? taskCreationOutcome : row.execution_result,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    details: row.details,
  };
}

async function recordAssistantAudit(context: AssistantToolContext, input: AuditInput): Promise<void> {
  try {
    const supabase = await createClient();
    await supabase.rpc("record_audit_event", {
      p_company_id: context.companyId,
      p_action: input.action,
      p_outcome: input.outcome,
      p_request_id: input.requestId ?? null,
      p_tool_name: input.toolName ?? null,
      p_operation: input.operation ?? null,
      p_permission_allowed: input.permissionAllowed ?? null,
      p_required_permission: input.requiredPermission ?? null,
      p_approval_id: input.approvalId ?? null,
      p_error_code: input.errorCode ?? null,
      p_duration_ms: null,
      p_details: input.details ?? {},
    });
  } catch (error) {
    reportFailure("assistant_audit", "record_audit_event", error);
    return;
  }
}

export async function getAssistantToolContext(
  session: EmployeeSession
): Promise<AssistantToolContext | null> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("company_memberships")
    .select("company_id, role, status")
    .eq("user_id", session.user.id)
    .eq("status", "active")
    .limit(1)
    .maybeSingle();

  if (error) reportFailure("assistant_context", "company_membership_select", error);
  if (error || !data || !UUID_PATTERN.test(data.company_id)) return null;

  return {
    userId: session.user.id,
    role: session.user.role,
    companyId: data.company_id,
    companyRole: data.role as AssistantCompanyRole,
  };
}

async function searchProjects(
  args: Extract<AssistantToolArguments, { tool: "search_projects" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();
  const query = supabase
    .from("projects")
    .select("id, project_code, name, status, progress_notes, blockers, created_by, created_at, updated_at")
    .order("updated_at", { ascending: false })
    .limit(100);
  const { data, error } = await query;
  if (error) {
    reportFailure("search_projects", "projects_select", error);
    return toolFailure("Projects could not be read.");
  }

  const rows = (data ?? []) as ProjectRow[];
  const needle = args.query?.toLowerCase();
  const filtered = rows
    .filter((row) => {
      if (args.status && row.status !== args.status) return false;
      if (!needle) return true;
      return `${row.project_code} ${row.name} ${row.progress_notes}`
        .toLowerCase()
        .includes(needle);
    })
    .slice(0, args.limit);

  const counts = new Map<string, number>();
  const ids = filtered.map((row) => row.id);
  if (ids.length > 0) {
    const taskResult = await supabase
      .from("tasks")
      .select("project_id")
      .in("project_id", ids)
      .limit(500);
    if (taskResult.error) {
      reportFailure("search_projects", "tasks_count", taskResult.error);
      return toolFailure("Tasks could not be counted.");
    }
    for (const row of (taskResult.data ?? []) as Array<{ project_id: string }>) {
      counts.set(row.project_id, (counts.get(row.project_id) ?? 0) + 1);
    }
  }

  return toolSuccess({
    companyScoped: true,
    count: filtered.length,
    projects: filtered.map((row) => projectPayload(row, counts.get(row.id) ?? 0)),
  });
}

async function getProjectDetails(
  args: Extract<AssistantToolArguments, { tool: "get_project_details" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();
  let query = supabase
    .from("projects")
    .select("id, project_code, name, status, progress_notes, blockers, created_by, created_at, updated_at");
  if (args.projectId) {
    query = query.eq("id", args.projectId);
  } else if (args.projectCode) {
    query = query.eq("project_code", args.projectCode);
  } else {
    return toolFailure("Provide exactly one project identifier.");
  }

  const { data, error } = await query.maybeSingle();
  if (error) {
    reportFailure("get_project_details", "projects_select", error);
    return toolFailure("Project details could not be read.");
  }
  if (!data) {
    return toolSuccess({ found: false, companyScoped: true, reason: "No authorised project matched." });
  }

  const project = data as ProjectRow;
  const taskResult = await supabase
    .from("tasks")
    .select("id, task_code, title, description, project_id, status, priority, assignee_id, assignee_label, created_by, created_at, updated_at")
    .eq("project_id", project.id)
    .order("updated_at", { ascending: false })
    .limit(100);
  if (taskResult.error) {
    reportFailure("get_project_details", "tasks_select", taskResult.error);
    return toolFailure("Project tasks could not be read.");
  }

  const tasks = (taskResult.data ?? []) as TaskRow[];
  return toolSuccess({
    found: true,
    companyScoped: true,
    project: projectPayload(project, tasks.length),
    tasks: tasks.map((row) => taskPayload(row, project.name)),
  });
}

async function listTasks(
  context: AssistantToolContext,
  args: Extract<AssistantToolArguments, { tool: "list_tasks" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();

  if (args.projectId) {
    const projectResult = await supabase
      .from("projects")
      .select("id")
      .eq("id", args.projectId)
      .maybeSingle();
    if (projectResult.error) {
      reportFailure("list_tasks", "project_access_check", projectResult.error);
      return toolFailure("Project access could not be verified.");
    }
    if (!projectResult.data) {
      return toolSuccess({ found: false, companyScoped: true, reason: "No authorised project matched." });
    }
  }

  let query = supabase
    .from("tasks")
    .select("id, task_code, title, description, project_id, status, priority, assignee_id, assignee_label, created_by, created_at, updated_at")
    .order("updated_at", { ascending: false })
    .limit(args.limit);
  if (args.projectId) query = query.eq("project_id", args.projectId);
  if (args.status) query = query.eq("status", args.status);
  if (args.assignedToMe) query = query.eq("assignee_id", context.userId);

  const { data, error } = await query;
  if (error) {
    reportFailure("list_tasks", "tasks_select", error);
    return toolFailure("Tasks could not be read.");
  }

  const rows = (data ?? []) as TaskRow[];
  const projectIds = [...new Set(rows.map((row) => row.project_id))];
  const projectNames = new Map<string, string>();
  if (projectIds.length > 0) {
    const projectResult = await supabase
      .from("projects")
      .select("id, name")
      .in("id", projectIds)
      .limit(200);
    if (projectResult.error) {
      reportFailure("list_tasks", "task_projects_select", projectResult.error);
      return toolFailure("Task projects could not be read.");
    }
    for (const row of (projectResult.data ?? []) as Array<{ id: string; name: string }>) {
      projectNames.set(row.id, row.name);
    }
  }

  return toolSuccess({
    companyScoped: true,
    count: rows.length,
    tasks: rows.map((row) => taskPayload(row, projectNames.get(row.project_id))),
  });
}

async function getTaskDetails(
  args: Extract<AssistantToolArguments, { tool: "get_task_details" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("tasks")
    .select("id, task_code, title, description, project_id, status, priority, assignee_id, assignee_label, created_by, created_at, updated_at")
    .eq("id", args.taskId)
    .maybeSingle();
  if (error) {
    reportFailure("get_task_details", "tasks_select", error);
    return toolFailure("Task details could not be read.");
  }
  if (!data) {
    return toolSuccess({ found: false, companyScoped: true, reason: "No authorised task matched." });
  }

  const task = data as TaskRow;
  const projectResult = await supabase
    .from("projects")
    .select("name")
    .eq("id", task.project_id)
    .maybeSingle();
  if (projectResult.error) {
    reportFailure("get_task_details", "task_project_select", projectResult.error);
  }

  return toolSuccess({
    found: true,
    companyScoped: true,
    task: taskPayload(
      task,
      (projectResult.data as { name?: string } | null)?.name ?? undefined
    ),
  });
}

async function checkApprovals(
  context: AssistantToolContext,
  args: Extract<AssistantToolArguments, { tool: "check_approvals" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();
  const now = Date.now();
  const needsEffectiveFilter = args.status === "pending" || args.status === "expired";
  let query = supabase
    .from("approvals")
    .select("id, approval_ref, tool_name, summary, status, requested_by, decision_by, decision_at, task_id, execution_started_at, execution_completed_at, execution_result, failure_reason, created_at, expires_at, details")
    .order("created_at", { ascending: false })
    .limit(needsEffectiveFilter ? Math.min(args.limit * 10, 500) : args.limit);
  if (!hasPermission(context.role, "approvals:review")) {
    query = query.eq("user_id", context.userId);
  }
  if (args.status && !needsEffectiveFilter) query = query.eq("status", args.status);
  if (args.approvalId) query = query.eq("id", args.approvalId);

  const { data, error } = await query;
  if (error) {
    reportFailure("check_approvals", "approvals_select", error);
    return toolFailure("Approvals could not be read.");
  }

  const rows = (data ?? []) as ApprovalRow[];
  const approvals = rows
    .map((row) => approvalPayload(row, now))
    .filter((approval) => !args.status || approval.status === args.status)
    .slice(0, args.limit);

  return toolSuccess({
    companyScoped: true,
    count: approvals.length,
    approvals,
  });
}

async function submitTaskStatusApproval(
  context: AssistantToolContext,
  args: Extract<AssistantToolArguments, { tool: "request_task_status_change" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();
  const taskResult = await supabase
    .from("tasks")
    .select("id, status, task_code")
    .eq("id", args.taskId)
    .maybeSingle();
  if (taskResult.error) {
    reportFailure("request_task_status_change", "task_access_check", taskResult.error);
    return toolFailure("Task access could not be verified.");
  }
  if (!taskResult.data) {
    return toolSuccess({
      submitted: false,
      companyScoped: true,
      reason: "No authorised task matched.",
    });
  }

  const task = taskResult.data as { id: string; status: TaskStatus; task_code: string };
  if (task.status === args.status) {
    return toolFailure("The task already has the requested status.");
  }

  const request = buildApprovalRequest(context, args, {
    fromStatus: task.status,
    approvalRef: `appr_${crypto.randomUUID()}`,
    requestId: crypto.randomUUID(),
  });
  const insertResult = await supabase
    .from("approvals")
    .insert(request)
    .select("id, approval_ref, status")
    .single();
  if (insertResult.error) {
    reportFailure("request_task_status_change", "approvals_insert", insertResult.error);
    await recordAssistantAudit(context, {
      action: "tool_execution",
      outcome: "failed",
      toolName: "request_task_status_change",
      operation: "submit_task_status_approval",
      errorCode: "approval_submission_failed",
      details: { taskId: args.taskId, toStatus: args.status },
    });
    return toolFailure("The approval request could not be submitted.");
  }

  const approval = insertResult.data as { id: string; approval_ref: string; status: ApprovalStatus };
  await recordAssistantAudit(context, {
    action: "tool_execution",
    outcome: "executed",
    toolName: "request_task_status_change",
    operation: "submit_task_status_approval",
    permissionAllowed: true,
    approvalId: approval.id,
    details: {
      approvalRef: approval.approval_ref,
      taskId: args.taskId,
      taskCode: task.task_code,
      fromStatus: task.status,
      toStatus: args.status,
    },
  });

  return toolSuccess({
    submitted: true,
    executed: false,
    requiresApproval: true,
    approvalId: approval.id,
    approvalRef: approval.approval_ref,
    status: approval.status,
    notice:
      "The status change was not applied. A pending approval was submitted for human review.",
  });
}

async function prepareAiTaskDraft(
  context: AssistantToolContext,
  args: Extract<AssistantToolArguments, { tool: "prepare_task_draft" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();
  const projectResult = await supabase
    .from("projects")
    .select("id, name, project_code, status")
    .eq("id", args.projectId)
    .maybeSingle();
  if (projectResult.error) {
    reportFailure("prepare_task_draft", "project_access_check", projectResult.error);
    return toolFailure("The project could not be verified.");
  }
  if (!projectResult.data || projectResult.data.status !== "active") {
    return toolFailure("Choose an active project authorised for Marque Technologies.");
  }

  const assigneeResult = await supabase
    .from("employee_profiles")
    .select("id, full_name")
    .eq("status", "active")
    .limit(500);
  if (assigneeResult.error) {
    reportFailure("prepare_task_draft", "assignee_lookup", assigneeResult.error);
    return toolFailure("Active employee assignments could not be verified.");
  }

  const matchingAssignees = ((assigneeResult.data ?? []) as Array<{
    id: string;
    full_name: string | null;
  }>).filter(
    (employee) => employee.full_name?.trim().toLowerCase() === args.assigneeName.toLowerCase()
  );
  if (matchingAssignees.length === 0) {
    return toolFailure("No active employee matched that full name. Check the name and try again.");
  }
  if (matchingAssignees.length > 1) {
    return toolFailure("More than one active employee has that name. Provide a distinguishing full name.");
  }

  const assignee = matchingAssignees[0];
  const assignmentCheck =
    assignee.id === context.userId
      ? await supabase.rpc("is_active_marque_employee", { p_user_id: assignee.id })
      : await supabase.rpc("can_assign_task_to", { p_assignee_user_id: assignee.id });
  if (assignmentCheck.error) {
    reportFailure("prepare_task_draft", "assignee_access_check", assignmentCheck.error);
    return toolFailure("The selected employee's assignment eligibility could not be verified.");
  }
  if (assignmentCheck.data !== true) {
    return toolFailure("Choose an active employee who is eligible for task assignment.");
  }

  let workflowId = args.workflowId;
  if (!workflowId) {
    const workflowResult = await supabase.rpc("create_ai_task_creation_workflow");
    if (workflowResult.error) {
      reportFailure("prepare_task_draft", "create_workflow", workflowResult.error);
      return toolFailure("A task draft workflow could not be started.");
    }
    if (typeof workflowResult.data !== "string" || !UUID_PATTERN.test(workflowResult.data)) {
      return toolFailure("The task draft workflow returned an invalid reference.");
    }
    workflowId = workflowResult.data;
  }

  const draftResult = await supabase.rpc("save_ai_task_creation_draft", {
    p_workflow_id: workflowId,
    p_project_id: args.projectId,
    p_title: args.title,
    p_assignee_id: assignee.id,
    p_priority: args.priority,
    p_description: args.description,
    p_due_date: args.dueDate,
  });
  if (draftResult.error) {
    reportFailure("prepare_task_draft", "save_draft", draftResult.error);
    return toolFailure("The task draft could not be saved. Check the project and assignee, then try again.");
  }

  const row: unknown = draftResult.data;
  if (
    !isRecord(row) ||
    typeof row.id !== "string" ||
    typeof row.workflow_id !== "string" ||
    row.workflow_id !== workflowId ||
    typeof row.snapshot_version !== "number" ||
    !Number.isSafeInteger(row.snapshot_version) ||
    typeof row.snapshot_hash !== "string" ||
    !/^[0-9a-f]{64}$/i.test(row.snapshot_hash)
  ) {
    return toolFailure("The saved task draft could not be verified.");
  }

  const draft = parseTaskDraftInput({
    projectId: row.project_id,
    title: row.title,
    description: row.description,
    assigneeId: row.assignee_id,
    priority: row.priority,
    dueDate: row.due_date,
  });
  if (!draft.ok) {
    return toolFailure("The saved task draft contains invalid task details.");
  }

  const prepared = parsePreparedAiTaskDraft({
    workflowId,
    draftId: row.id,
    snapshotVersion: row.snapshot_version,
    snapshotHash: row.snapshot_hash,
    projectName: projectResult.data.name,
    projectCode: projectResult.data.project_code,
    assigneeName: matchingAssignees[0].full_name?.trim() || "Marque employee",
    draft: draft.value,
  });
  if (!prepared.ok) {
    return toolFailure("The saved task draft could not be verified.");
  }

  await recordAssistantAudit(context, {
    action: "tool_execution",
    outcome: "executed",
    toolName: "prepare_task_draft",
    operation: "save_ai_task_creation_draft",
    permissionAllowed: true,
    requiredPermission: "workspace:view",
    details: {
      workflowId: prepared.value.workflowId,
      draftId: prepared.value.draftId,
      snapshotVersion: prepared.value.snapshotVersion,
      snapshotHash: prepared.value.snapshotHash,
    },
  });

  return toolSuccess(prepared.value);
}

async function prepareAiProjectDraft(
  context: AssistantToolContext,
  args: Extract<AssistantToolArguments, { tool: "prepare_project_draft" }>
): Promise<ToolExecutionResult> {
  const parsedInput = parseCreateProjectPayload({
    name: args.name,
    projectCode: suggestProjectCode(args.name),
    summary: args.summary,
    status: args.status,
  });
  if (!parsedInput.ok) return toolFailure(parsedInput.error);

  const supabase = await createClient();
  const result = await supabase.rpc("prepare_ai_project_creation_draft", {
    p_name: parsedInput.value.name,
    p_project_code: parsedInput.value.projectCode,
    p_summary: parsedInput.value.summary,
    p_status: parsedInput.value.status,
  });
  if (result.error) {
    reportFailure("prepare_project_draft", "save_project_draft", result.error);
    await recordAssistantAudit(context, {
      action: "tool_execution",
      outcome: "failed",
      toolName: "prepare_project_draft",
      operation: "prepare_ai_project_creation_draft",
      permissionAllowed: true,
      requiredPermission: "projects:create",
      errorCode: "project_draft_save_failed",
    });
    return toolFailure("The project draft could not be saved. Check the project details and try again.");
  }

  const prepared = parsePreparedAiProjectDraft(result.data);
  if (!prepared) {
    return toolFailure("The saved project draft could not be verified.");
  }
  await recordAssistantAudit(context, {
    action: "tool_execution",
    outcome: "executed",
    toolName: "prepare_project_draft",
    operation: "prepare_ai_project_creation_draft",
    permissionAllowed: true,
    requiredPermission: "projects:create",
    details: {
      draftId: prepared.draftId,
      projectCode: prepared.draft.projectCode,
      snapshotHash: prepared.snapshotHash,
    },
  });
  return toolSuccess(prepared);
}

function mapProjectRpcError(
  httpStatus: number | undefined,
  error: { message?: unknown; code?: unknown } | null
): ProjectRpcFailure {
  return classifyProjectRpcError(httpStatus, error);
}

function projectRecordFromRow(value: unknown): AiProjectRecord | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.project_code !== "string" ||
    typeof value.name !== "string" ||
    typeof value.progress_notes !== "string" ||
    typeof value.status !== "string" ||
    !["planned", "active", "blocked", "completed"].includes(value.status)
  ) {
    return null;
  }
  return {
    id: value.id,
    projectCode: value.project_code,
    name: value.name,
    summary: value.progress_notes,
    status: value.status as AiProjectRecord["status"],
  };
}

export async function confirmAiProjectDraft(
  context: AssistantToolContext,
  confirmation: AiProjectCreationConfirmation
): Promise<Awaited<ReturnType<typeof confirmAiProjectCreation>>> {
  const supabase = await createClient();
  const operations: AiProjectCreationOperations = {
    async claim(input) {
      const { data, error, status } = await supabase.rpc("claim_ai_project_creation_draft", {
        p_draft_id: input.draftId,
        p_snapshot_hash: input.snapshotHash,
      });
      if (error) return mapProjectRpcError(status, error);
      const claim = parseAiProjectCreationClaim(data);
      return claim
        ? { ok: true, claim }
        : {
            ok: false,
            kind: "uncertain",
            status: 503,
            error: "The project draft confirmation could not be verified.",
          };
    },
    async reclaim(draft, staleClaimToken) {
      const { data, error, status } = await supabase.rpc("reclaim_ai_project_creation_draft", {
        p_draft_id: draft.draftId,
        p_snapshot_hash: draft.snapshotHash,
        p_stale_claim_token: staleClaimToken,
      });
      if (error) {
        reportFailure("confirm_project_draft", "reclaim_project_draft", error);
        return mapProjectRpcError(status, error);
      }
      const claimToken = parseAiProjectCreationReclaim(data);
      if (!claimToken) {
        return {
          ok: false,
          kind: "uncertain",
          status: 503,
          error: "The project draft could not be recovered.",
        };
      }
      return { ok: true, claimToken };
    },
    async findProject(draft, projectId) {
      let query = supabase
        .from("projects")
        .select("id, project_code, name, status, progress_notes, user_id, created_by")
        .eq("user_id", context.userId)
        .eq("created_by", context.userId)
        .eq("project_code", draft.draft.projectCode);
      if (projectId) query = query.eq("id", projectId);

      const { data, error, status } = await query.maybeSingle();
      if (error) {
        reportFailure("confirm_project_draft", "verify_project", error);
        return mapProjectRpcError(status, error);
      }
      if (!data) return { ok: true, project: null };
      const project = projectRecordFromRow(data);
      return project
        ? { ok: true, project }
        : {
            ok: false,
            kind: "uncertain",
            status: 503,
            error: PROJECT_VERIFICATION_ERROR,
          };
    },
    async createProject(draft, claimToken) {
      const { data, error, status } = await supabase.rpc("execute_ai_project_creation_draft", {
        p_draft_id: draft.draftId,
        p_snapshot_hash: draft.snapshotHash,
        p_claim_token: claimToken,
      });
      if (error) {
        reportFailure("confirm_project_draft", "execute_project_draft", error);
        return mapProjectRpcError(status, error);
      }
      const execution = parseAiProjectCreationExecution(data);
      if (!execution) {
        return {
          ok: false,
          kind: "uncertain",
          status: 503,
          error: "The saved project could not be verified.",
        };
      }
      return { ok: true, data: execution };
    },
    async complete(draft, projectId) {
      const { data, error } = await supabase.rpc("complete_ai_project_creation_draft", {
        p_draft_id: draft.draftId,
        p_snapshot_hash: draft.snapshotHash,
        p_project_id: projectId,
      });
      if (error) {
        reportFailure("confirm_project_draft", "complete_project_draft", error);
        return false;
      }
      return data === true;
    },
    async release(draft, claimToken) {
      const { data, error } = await supabase.rpc("release_ai_project_creation_draft", {
        p_draft_id: draft.draftId,
        p_snapshot_hash: draft.snapshotHash,
        p_claim_token: claimToken,
      });
      if (error) reportFailure("confirm_project_draft", "release_project_draft", error);
      return !error && data === true;
    },
    async audit(draft, project, replayed) {
      await recordAssistantAudit(context, {
        action: "tool_execution",
        outcome: "executed",
        toolName: "prepare_project_draft",
        operation: "create_marque_project",
        permissionAllowed: true,
        requiredPermission: "projects:create",
        details: {
          draftId: draft.draftId,
          projectId: project.id,
          projectCode: project.projectCode,
          replayed,
        },
      });
    },
  };

  return confirmAiProjectCreation(context, confirmation, operations);
}

async function submitEmailApproval(
  context: AssistantToolContext,
  args: Extract<AssistantToolArguments, { tool: "send_email" }>
): Promise<ToolExecutionResult> {
  const supabase = await createClient();
  const admin = createAdminClient();
  let accountId = args.accountId ?? null;

  if (!accountId) {
    const selectionResult = await supabase
      .from("email_account_selections")
      .select("account_id")
      .eq(COMPANY_ID_COLUMN, context.companyId)
      .eq("user_id", context.userId)
      .maybeSingle();
    accountId = selectionResult.data?.account_id ?? null;
  }

  if (!accountId) {
    return toolSuccess({
      submitted: false,
      companyScoped: true,
      reason: "No connected email account is selected. Connect one in Account settings first.",
    });
  }

  const account = await getAuthorizedEmailAccount(
    admin,
    context.userId,
    context.companyId,
    accountId
  );
  if (!account) {
    return toolFailure("The email account is not authorised for this employee.");
  }

  const request = buildEmailApprovalRequest(
    context,
    args,
    {
      id: account.id,
      provider: account.provider,
      emailAddress: account.email_address,
    },
    {
      approvalRef: `appr_${crypto.randomUUID()}`,
      requestId: crypto.randomUUID(),
    }
  );
  const insertResult = await supabase
    .from("approvals")
    .insert(request)
    .select("id, approval_ref, status")
    .single();
  if (insertResult.error) {
    reportFailure("send_email", "approvals_insert", insertResult.error);
    await recordAssistantAudit(context, {
      action: "tool_execution",
      outcome: "failed",
      toolName: "send_email",
      operation: "submit_email_approval",
      errorCode: "approval_submission_failed",
      details: { accountId: account.id, bodySha256: sha256Text(args.body) },
    });
    return toolFailure("The email approval request could not be submitted.");
  }

  const approval = insertResult.data as { id: string; approval_ref: string; status: ApprovalStatus };
  await recordAssistantAudit(context, {
    action: "tool_execution",
    outcome: "executed",
    toolName: "send_email",
    operation: "submit_email_approval",
    permissionAllowed: true,
    requiredPermission: "emails:send",
    approvalId: approval.id,
    details: {
      approvalRef: approval.approval_ref,
      accountId: account.id,
      toCount: args.to.length,
      ccCount: args.cc.length,
      bccCount: args.bcc.length,
      bodySha256: sha256Text(args.body),
    },
  });

  const preview = {
    from: account.email_address,
    to: args.to,
    cc: args.cc,
    bcc: args.bcc,
    subject: args.subject,
    body: args.body,
    bodySha256: sha256Text(args.body),
    ...(args.reason ? { reason: args.reason } : {}),
  };

  return toolSuccess({
    submitted: true,
    executed: false,
    requiresApproval: true,
    approvalId: approval.id,
    approvalRef: approval.approval_ref,
    status: approval.status,
    preview,
    notice:
      "Nothing was sent. Review the complete email preview below; a pending approval was submitted for human review.",
  });
}

export async function executeEmployeeAssistantTool(
  context: AssistantToolContext,
  toolName: string,
  rawArguments: string
): Promise<ToolExecutionResult> {
  const authorization = authorizeAssistantTool(context, toolName);
  if (!authorization.ok) {
    await recordAssistantAudit(context, {
      action: "tool_dispatch",
      outcome: "denied",
      toolName,
      operation: "employee_assistant_tool",
      permissionAllowed: false,
      errorCode: "tool_authorization_denied",
      details: { reason: authorization.reason },
    });
    return toolFailure(authorization.reason);
  }

  const parsed = parseAssistantToolArguments(toolName, rawArguments);
  if (!parsed.ok) {
    await recordAssistantAudit(context, {
      action: "tool_dispatch",
      outcome: "denied",
      toolName,
      operation: "employee_assistant_tool",
      permissionAllowed: false,
      errorCode: "invalid_tool_arguments",
      details: { reason: parsed.error },
    });
    return toolFailure(parsed.error);
  }

  if (requiresApproval(toolName)) {
    const executionCheck = authorizeAssistantTool(context, toolName);
    if (!executionCheck.ok) return toolFailure(executionCheck.reason);
  }

  try {
    const args = parsed.args;
    if (args.tool === "search_projects") return await searchProjects(args);
    if (args.tool === "get_project_details") return await getProjectDetails(args);
    if (args.tool === "list_tasks") return await listTasks(context, args);
    if (args.tool === "get_task_details") return await getTaskDetails(args);
    if (args.tool === "check_approvals") return await checkApprovals(context, args);
    if (args.tool === "prepare_task_draft") return await prepareAiTaskDraft(context, args);
    if (args.tool === "prepare_project_draft") return await prepareAiProjectDraft(context, args);
    if (args.tool === "send_email") return await submitEmailApproval(context, args);
    return await submitTaskStatusApproval(context, args);
  } catch (error) {
    reportFailure(toolName, "tool_execution", error);
    await recordAssistantAudit(context, {
      action: "tool_execution",
      outcome: "failed",
      toolName,
      operation: "employee_assistant_tool",
      errorCode: "tool_execution_failed",
      details: {},
    });
    return toolFailure("The tool could not read authorised company data.");
  }
}
