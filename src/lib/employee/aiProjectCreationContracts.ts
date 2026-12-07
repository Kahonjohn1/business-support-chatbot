import type { ProjectStatus } from "@/lib/employee/operationalTypes";
import {
  parseCreateProjectPayload,
  type CreateProjectInput,
} from "@/lib/employee/projectTaskInput";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH_PATTERN = /^[0-9a-f]{64}$/i;

export interface PreparedAiProjectDraft {
  draftId: string;
  snapshotHash: string;
  expiresAt: string;
  draft: CreateProjectInput;
}

export interface AiProjectCreationConfirmation {
  draftId: string;
  snapshotHash: string;
}

export interface AiProjectRecord {
  id: string;
  projectCode: string;
  name: string;
  summary: string;
  status: ProjectStatus;
}

export interface AiProjectCreationClaim {
  state: "claimed" | "in_progress" | "stale" | "created" | "expired" | "superseded";
  shouldExecute: boolean;
  projectId: string | null;
  claimToken: string | null;
  preparedDraft: PreparedAiProjectDraft;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsePreparedAiProjectDraft(value: unknown): PreparedAiProjectDraft | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.draftId !== "string" ||
    !UUID_PATTERN.test(value.draftId) ||
    typeof value.snapshotHash !== "string" ||
    !HASH_PATTERN.test(value.snapshotHash) ||
    typeof value.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(value.expiresAt))
  ) {
    return null;
  }

  const parsedDraft = parseCreateProjectPayload(value.draft);
  if (!parsedDraft.ok) return null;

  return {
    draftId: value.draftId,
    snapshotHash: value.snapshotHash.toLowerCase(),
    expiresAt: value.expiresAt,
    draft: parsedDraft.value,
  };
}

export function parseAiProjectCreationConfirmation(
  value: unknown
): { ok: true; value: AiProjectCreationConfirmation } | { ok: false; error: string } {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "draftId" && key !== "snapshotHash")) {
    return { ok: false, error: "Invalid project confirmation." };
  }
  if (typeof value.draftId !== "string" || !UUID_PATTERN.test(value.draftId)) {
    return { ok: false, error: "A valid project draft is required." };
  }
  if (typeof value.snapshotHash !== "string" || !HASH_PATTERN.test(value.snapshotHash)) {
    return { ok: false, error: "The project draft confirmation is invalid." };
  }

  return {
    ok: true,
    value: { draftId: value.draftId, snapshotHash: value.snapshotHash.toLowerCase() },
  };
}

export function parseAiProjectCreationClaim(value: unknown): AiProjectCreationClaim | null {
  if (!isRecord(value)) return null;
  const allowedStates: AiProjectCreationClaim["state"][] = [
    "claimed",
    "in_progress",
    "stale",
    "created",
    "expired",
    "superseded",
  ];
  if (
    typeof value.state !== "string" ||
    !allowedStates.includes(value.state as AiProjectCreationClaim["state"]) ||
    typeof value.shouldExecute !== "boolean" ||
    (value.projectId !== null &&
      (typeof value.projectId !== "string" || !UUID_PATTERN.test(value.projectId))) ||
    (value.claimToken !== null &&
      (typeof value.claimToken !== "string" || !UUID_PATTERN.test(value.claimToken)))
  ) {
    return null;
  }
  const preparedDraft = parsePreparedAiProjectDraft(value.preparedDraft);
  if (!preparedDraft) return null;
  if (value.state === "created" && typeof value.projectId !== "string") return null;
  if (
    (value.state === "claimed" || value.state === "stale") &&
    typeof value.claimToken !== "string"
  ) {
    return null;
  }

  return {
    state: value.state as AiProjectCreationClaim["state"],
    shouldExecute: value.shouldExecute,
    projectId: value.projectId as string | null,
    claimToken: value.claimToken as string | null,
    preparedDraft,
  };
}

export function parseAiProjectCreationReclaim(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (typeof value.claimToken !== "string" || !UUID_PATTERN.test(value.claimToken)) {
    return null;
  }
  return value.claimToken;
}

export function parseAiProjectCreationExecution(
  value: unknown
): { project: AiProjectRecord; replayed: boolean } | null {
  if (!isRecord(value) || typeof value.replayed !== "boolean") return null;
  const project = parseAiProjectRecord(value.project);
  if (!project) return null;
  return { project, replayed: value.replayed };
}

export function parseAiProjectRecord(value: unknown): AiProjectRecord | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    !UUID_PATTERN.test(value.id) ||
    typeof value.projectCode !== "string" ||
    typeof value.name !== "string" ||
    typeof value.summary !== "string" ||
    !["planned", "active", "blocked", "completed"].includes(String(value.status))
  ) {
    return null;
  }

  return {
    id: value.id,
    projectCode: value.projectCode,
    name: value.name,
    summary: value.summary,
    status: value.status as ProjectStatus,
  };
}
