import type { NextRequest } from "next/server";
import { isSameOriginRequest } from "@/lib/http/origin";
import { declaredBodyTooLarge, readBodyWithLimit } from "@/lib/requestBody";
import type { EmployeeSession } from "@/lib/employee/session";
import type { AssistantToolContext } from "@/lib/employee/assistantTools";
import {
  parseAiProjectCreationConfirmation,
  parseAiProjectRecord,
  type AiProjectCreationConfirmation,
} from "@/lib/employee/aiProjectCreationContracts";
import type { AiProjectCreationOutcome } from "@/lib/employee/aiProjectCreation";

export const AI_PROJECT_CONFIRMATION_BODY_LIMIT = 4 * 1024;

export interface AiProjectCreationApiDependencies {
  getSession(): Promise<EmployeeSession | null>;
  getContext(session: EmployeeSession): Promise<AssistantToolContext | null>;
  confirm(
    context: AssistantToolContext,
    confirmation: AiProjectCreationConfirmation
  ): Promise<AiProjectCreationOutcome>;
}

export interface AiProjectCreationApiResult {
  status: number;
  body: Record<string, unknown>;
}

function fail(status: number, error: string): AiProjectCreationApiResult {
  return { status, body: { error } };
}

/**
 * HTTP-level handling for project-draft confirmation. Kept separate from the
 * route wrapper so origin, body-limit, authentication and authorization checks
 * can be exercised directly with real Request bodies.
 */
export async function handleAiProjectCreationConfirmation(
  request: NextRequest,
  dependencies: AiProjectCreationApiDependencies
): Promise<AiProjectCreationApiResult> {
  if (!isSameOriginRequest(request)) {
    return fail(403, "Invalid request origin.");
  }
  if (!request.headers.get("content-type")?.includes("application/json")) {
    return fail(415, "JSON is required.");
  }
  if (
    declaredBodyTooLarge(
      request.headers.get("content-length"),
      AI_PROJECT_CONFIRMATION_BODY_LIMIT
    )
  ) {
    return fail(413, "The project confirmation is too large.");
  }

  const session = await dependencies.getSession();
  if (!session) {
    return fail(401, "Employee authentication is required.");
  }
  const context = await dependencies.getContext(session);
  if (!context) {
    return fail(403, "Active company membership is required.");
  }

  const body = await readBodyWithLimit(request.body, AI_PROJECT_CONFIRMATION_BODY_LIMIT);
  if (!body.ok) {
    return fail(
      body.reason === "too-large" ? 413 : 400,
      "The project confirmation could not be read."
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body.bytes));
  } catch {
    return fail(400, "Invalid JSON request body.");
  }
  const confirmation = parseAiProjectCreationConfirmation(payload);
  if (!confirmation.ok) {
    return fail(400, confirmation.error);
  }

  const result = await dependencies.confirm(context, confirmation.value);
  if (!result.ok) {
    return fail(result.status, result.error);
  }
  const project = parseAiProjectRecord(result.project);
  if (!project) {
    return fail(502, "The created project could not be verified.");
  }

  return {
    status: 200,
    body: { ok: true, replayed: result.replayed, project },
  };
}
