import type { SupabaseClient } from "@supabase/supabase-js";

export type TaskDraftListStatus =
  | "draft"
  | "submitted"
  | "approved"
  | "executed"
  | "rejected"
  | "expired"
  | "failed"
  | "cancelled";

export type ProjectDraftListStatus =
  | "prepared"
  | "creating"
  | "created"
  | "expired"
  | "superseded";

export interface MyTaskDraftListItem {
  id: string;
  kind: "task";
  title: string;
  projectName: string;
  projectCode: string | null;
  assigneeName: string | null;
  status: TaskDraftListStatus;
  createdAt: string;
}

export interface MyProjectDraftListItem {
  id: string;
  kind: "project";
  name: string;
  projectCode: string | null;
  status: ProjectDraftListStatus;
  createdAt: string;
}

export interface MyDraftsResult {
  taskDrafts: MyTaskDraftListItem[];
  projectDrafts: MyProjectDraftListItem[];
}

interface TaskDraftRow {
  id: string;
  project_id: string;
  title: string;
  assignee_id: string;
  state: string;
  created_at: string;
}

interface ProjectDraftRow {
  id: string;
  name: string;
  project_code: string;
  state: string;
  created_at: string;
}

interface ProjectRow {
  id: string;
  name: string;
  project_code: string | null;
}

interface EmployeeNameRow {
  id: string;
  full_name: string | null;
}

const TASK_DRAFT_STATUSES = new Set<TaskDraftListStatus>([
  "draft",
  "submitted",
  "approved",
  "executed",
  "rejected",
  "expired",
  "failed",
  "cancelled",
]);

const PROJECT_DRAFT_STATUSES = new Set<ProjectDraftListStatus>([
  "prepared",
  "creating",
  "created",
  "expired",
  "superseded",
]);

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

function asTaskStatus(value: unknown): TaskDraftListStatus {
  return typeof value === "string" && TASK_DRAFT_STATUSES.has(value as TaskDraftListStatus)
    ? (value as TaskDraftListStatus)
    : "draft";
}

function asProjectStatus(value: unknown): ProjectDraftListStatus {
  return typeof value === "string" && PROJECT_DRAFT_STATUSES.has(value as ProjectDraftListStatus)
    ? (value as ProjectDraftListStatus)
    : "prepared";
}

function cleanText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

export interface DraftListErrorDiagnostics {
  code: string | null;
  message: string | null;
  details: string | null;
  hint: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function readDraftListErrorDiagnostics(error: unknown): DraftListErrorDiagnostics {
  const record = asRecord(error);
  const cause = asRecord(record?.cause);
  const source = cause ?? record;
  const fallbackMessage = error instanceof Error ? error.message : null;
  return {
    code: asString(source?.code),
    message: asString(source?.message) ?? fallbackMessage,
    details: asString(source?.details),
    hint: asString(source?.hint),
  };
}

function draftListError(message: string, cause: unknown): Error {
  const error = new Error(message) as Error & { cause?: unknown };
  error.cause = cause;
  return error;
}

export async function listMyDrafts(
  supabase: SupabaseClient,
  userId: string,
  companyId: string
): Promise<MyDraftsResult> {
  if (!isUuid(userId) || !isUuid(companyId)) {
    return { taskDrafts: [], projectDrafts: [] };
  }

  const [taskDraftsResult, projectDraftsResult] = await Promise.all([
    supabase
      .from("assistant_task_drafts")
      .select("id, project_id, title, assignee_id, state, created_at")
      .eq("company_id", companyId)
      .eq("requester_user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("assistant_project_creation_drafts")
      .select("id, name, project_code, state, created_at")
      .eq("company_id", companyId)
      .eq("requester_user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100),
  ]);

  if (taskDraftsResult.error) {
    throw draftListError("Unable to load task drafts", taskDraftsResult.error);
  }
  if (projectDraftsResult.error) {
    throw draftListError("Unable to load project drafts", projectDraftsResult.error);
  }

  const taskRows = (taskDraftsResult.data ?? []) as TaskDraftRow[];
  const projectDraftRows = (projectDraftsResult.data ?? []) as ProjectDraftRow[];

  const projectIds = [...new Set(taskRows.map((row) => row.project_id).filter(isUuid))];
  const assigneeIds = [...new Set(taskRows.map((row) => row.assignee_id).filter(isUuid))];

  const [projectsResult, assigneesResult] = await Promise.all([
    projectIds.length > 0
      ? supabase.from("projects").select("id, name, project_code").in("id", projectIds)
      : Promise.resolve({ data: [] as ProjectRow[], error: null }),
    assigneeIds.length > 0
      ? supabase.from("employee_profiles").select("id, full_name").in("id", assigneeIds)
      : Promise.resolve({ data: [] as EmployeeNameRow[], error: null }),
  ]);

  const projectsById = new Map<string, ProjectRow>();
  if (!projectsResult.error) {
    for (const row of (projectsResult.data ?? []) as ProjectRow[]) {
      if (isUuid(row.id)) projectsById.set(row.id, row);
    }
  }

  const assigneesById = new Map<string, string>();
  if (!assigneesResult.error) {
    for (const row of (assigneesResult.data ?? []) as EmployeeNameRow[]) {
      if (isUuid(row.id) && typeof row.full_name === "string" && row.full_name.trim()) {
        assigneesById.set(row.id, row.full_name.trim());
      }
    }
  }

  const taskDrafts: MyTaskDraftListItem[] = taskRows
    .filter((row) => isUuid(row.id) && isUuid(row.project_id) && typeof row.created_at === "string")
    .map((row) => {
      const project = projectsById.get(row.project_id);
      return {
        id: row.id,
        kind: "task",
        title: cleanText(row.title, "Untitled task draft"),
        projectName: project?.name?.trim() || "Unknown project",
        projectCode:
          typeof project?.project_code === "string" && project.project_code.trim()
            ? project.project_code.trim()
            : null,
        assigneeName: assigneesById.get(row.assignee_id) ?? null,
        status: asTaskStatus(row.state),
        createdAt: row.created_at,
      };
    });

  const projectDrafts: MyProjectDraftListItem[] = projectDraftRows
    .filter((row) => isUuid(row.id) && typeof row.created_at === "string")
    .map((row) => ({
      id: row.id,
      kind: "project",
      name: cleanText(row.name, "Untitled project draft"),
      projectCode: cleanText(row.project_code, "") || null,
      status: asProjectStatus(row.state),
      createdAt: row.created_at,
    }));

  return { taskDrafts, projectDrafts };
}
