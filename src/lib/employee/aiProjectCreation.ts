import { authorizeAssistantTool, type AssistantToolContext } from "@/lib/employee/assistantTools";
import { MARQUE_TECHNOLOGIES_COMPANY_ID } from "@/lib/employee/companyInvitations";
import type { CreateProjectInput } from "@/lib/employee/projectTaskInput";
import {
  PROJECT_VERIFICATION_ERROR,
  type ProjectRpcFailure,
} from "@/lib/employee/projectRpcError";
import type {
  AiProjectCreationClaim,
  AiProjectCreationConfirmation,
  AiProjectRecord,
  PreparedAiProjectDraft,
} from "@/lib/employee/aiProjectCreationContracts";

export interface AiProjectCreationOperations {
  claim(
    confirmation: AiProjectCreationConfirmation
  ): Promise<{ ok: true; claim: AiProjectCreationClaim } | ProjectRpcFailure>;
  reclaim(
    draft: PreparedAiProjectDraft,
    staleClaimToken: string
  ): Promise<{ ok: true; claimToken: string } | ProjectRpcFailure>;
  findProject(
    draft: PreparedAiProjectDraft,
    projectId: string | null
  ): Promise<{ ok: true; project: AiProjectRecord | null } | ProjectRpcFailure>;
  createProject(
    draft: PreparedAiProjectDraft,
    claimToken: string
  ): Promise<
    { ok: true; data: { project: AiProjectRecord; replayed: boolean } } | ProjectRpcFailure
  >;
  complete(draft: PreparedAiProjectDraft, projectId: string): Promise<boolean>;
  release(draft: PreparedAiProjectDraft, claimToken: string): Promise<boolean>;
  audit(draft: PreparedAiProjectDraft, project: AiProjectRecord, replayed: boolean): Promise<void>;
}

export type AiProjectCreationOutcome =
  | { ok: true; project: AiProjectRecord; replayed: boolean }
  | { ok: false; status: number; error: string };

function matchesDraft(project: AiProjectRecord, draft: CreateProjectInput): boolean {
  return (
    project.projectCode === draft.projectCode &&
    project.name === draft.name &&
    project.summary === draft.summary &&
    project.status === draft.status
  );
}

function fail(status: number, error: string): AiProjectCreationOutcome {
  return { ok: false, status, error };
}

function failedOutcome(failure: ProjectRpcFailure): AiProjectCreationOutcome {
  return fail(
    failure.kind === "uncertain" ? 503 : failure.status,
    failure.error
  );
}

async function completeSafely(
  draft: PreparedAiProjectDraft,
  projectId: string,
  operations: AiProjectCreationOperations
): Promise<boolean> {
  try {
    return await operations.complete(draft, projectId);
  } catch {
    return false;
  }
}

async function releaseSafely(
  draft: PreparedAiProjectDraft,
  claimToken: string,
  operations: AiProjectCreationOperations
): Promise<boolean> {
  try {
    return await operations.release(draft, claimToken);
  } catch {
    return false;
  }
}

/**
 * Resolves an attempt whose outcome is uncertain (a transport failure or an
 * unclassified server error). It never creates anything: it only reads the
 * database and, if the original attempt did persist a matching project, links
 * and reports it.
 */
async function verifyUncertainCreation(
  draft: PreparedAiProjectDraft,
  operations: AiProjectCreationOperations
): Promise<AiProjectCreationOutcome> {
  let existing: Awaited<ReturnType<AiProjectCreationOperations["findProject"]>>;
  try {
    existing = await operations.findProject(draft, null);
  } catch {
    return fail(503, "The project creation outcome could not be verified. Retry this same confirmation shortly.");
  }
  if (!existing.ok) {
    return failedOutcome(existing);
  }
  if (!existing.project) {
    return fail(503, "The project creation outcome could not be verified. Retry this same confirmation shortly.");
  }
  if (!matchesDraft(existing.project, draft.draft)) {
    return fail(409, "The project code is already in use by a different project.");
  }
  if (!(await completeSafely(draft, existing.project.id, operations))) {
    return fail(502, "The saved project could not be linked to its confirmation.");
  }
  await operations.audit(draft, existing.project, true);
  return { ok: true, project: existing.project, replayed: true };
}

export async function confirmAiProjectCreation(
  context: AssistantToolContext,
  confirmation: AiProjectCreationConfirmation,
  operations: AiProjectCreationOperations
): Promise<AiProjectCreationOutcome> {
  const authorization = authorizeAssistantTool(context, "prepare_project_draft");
  if (
    !authorization.ok ||
    context.companyId !== MARQUE_TECHNOLOGIES_COMPANY_ID ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      context.userId
    )
  ) {
    return fail(403, authorization.ok ? "Manager or administrator access is required." : authorization.reason);
  }

  let claimed: Awaited<ReturnType<AiProjectCreationOperations["claim"]>>;
  try {
    claimed = await operations.claim(confirmation);
  } catch {
    return fail(503, "The project draft could not be verified.");
  }
  if (!claimed.ok) return failedOutcome(claimed);

  const { claim } = claimed;
  if (
    claim.preparedDraft.draftId !== confirmation.draftId ||
    claim.preparedDraft.snapshotHash !== confirmation.snapshotHash
  ) {
    return fail(409, "The project draft changed after it was prepared.");
  }
  if (claim.state === "expired" || claim.state === "superseded") {
    return fail(409, "This project draft is no longer available. Prepare a new draft.");
  }

  // Always verify the database before deciding whether to create or replay.
  let existingResult: Awaited<ReturnType<AiProjectCreationOperations["findProject"]>>;
  try {
    existingResult = await operations.findProject(
      claim.preparedDraft,
      claim.state === "created" ? claim.projectId : null
    );
  } catch {
    return fail(503, "The project creation outcome could not be verified.");
  }
  if (!existingResult.ok) {
    return failedOutcome(existingResult);
  }

  if (existingResult.project) {
    if (!matchesDraft(existingResult.project, claim.preparedDraft.draft)) {
      return fail(409, "The saved project does not match this draft.");
    }
    if (claim.state !== "created") {
      if (!(await completeSafely(claim.preparedDraft, existingResult.project.id, operations))) {
        return fail(502, "The saved project could not be linked to its confirmation.");
      }
    }
    await operations.audit(claim.preparedDraft, existingResult.project, true);
    return { ok: true, project: existingResult.project, replayed: true };
  }

  if (claim.state === "created") {
    return fail(502, "The previously created project could not be verified.");
  }
  if (claim.state === "in_progress") {
    return fail(409, "Project creation is already in progress. Retry this same confirmation shortly.");
  }

  let claimToken: string;
  if (claim.state === "stale") {
    // The previous attempt's lease elapsed and the database was verified to hold
    // no matching project. Take ownership atomically with a compare-and-swap on
    // the stale claim before creating anything.
    if (!claim.claimToken) {
      return fail(502, "The stale project draft could not be recovered.");
    }
    let reclaimed: Awaited<ReturnType<AiProjectCreationOperations["reclaim"]>>;
    try {
      reclaimed = await operations.reclaim(claim.preparedDraft, claim.claimToken);
    } catch {
      return fail(503, "The project draft could not be recovered.");
    }
    if (!reclaimed.ok) return failedOutcome(reclaimed);
    claimToken = reclaimed.claimToken;
  } else {
    if (!claim.claimToken) {
      return fail(502, "The project draft could not be verified.");
    }
    claimToken = claim.claimToken;
  }

  let created: Awaited<ReturnType<AiProjectCreationOperations["createProject"]>>;
  try {
    created = await operations.createProject(claim.preparedDraft, claimToken);
  } catch {
    return verifyUncertainCreation(claim.preparedDraft, operations);
  }

  if (created.ok) {
    await operations.audit(claim.preparedDraft, created.data.project, created.data.replayed);
    return { ok: true, project: created.data.project, replayed: created.data.replayed };
  }

  // A failure may still have persisted the project (for example if the response
  // was lost). Verify first; never create again on an uncertain outcome.
  let afterFailure: Awaited<ReturnType<AiProjectCreationOperations["findProject"]>>;
  try {
    afterFailure = await operations.findProject(claim.preparedDraft, null);
  } catch {
    return fail(503, "The project creation outcome could not be verified. Retry this same confirmation shortly.");
  }
  if (!afterFailure.ok) {
    return failedOutcome(afterFailure);
  }
  if (afterFailure.project) {
    if (!matchesDraft(afterFailure.project, claim.preparedDraft.draft)) {
      return fail(409, "The project code is already in use by a different project.");
    }
    if (!(await completeSafely(claim.preparedDraft, afterFailure.project.id, operations))) {
      return fail(502, "The saved project could not be linked to its confirmation.");
    }
    await operations.audit(claim.preparedDraft, afterFailure.project, true);
    return { ok: true, project: afterFailure.project, replayed: true };
  }

  if (created.kind === "uncertain") {
    // Uncertain transport or server failure: leave the fenced claim in place so
    // a later verification (after the lease elapses) can recover safely. Do not
    // release and do not retry creation automatically.
    return fail(503, PROJECT_VERIFICATION_ERROR);
  }

  // A definitive client/authorization/config failure means nothing was inserted.
  await releaseSafely(claim.preparedDraft, claimToken, operations);
  return fail(created.status, created.error);
}
