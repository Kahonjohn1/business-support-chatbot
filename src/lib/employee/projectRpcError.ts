export type ProjectRpcFailureKind = "definitive" | "uncertain";

export interface ProjectRpcFailure {
  ok: false;
  kind: ProjectRpcFailureKind;
  status: number;
  error: string;
}

interface ProjectRpcErrorDetails {
  message?: unknown;
  code?: unknown;
}

export const PROJECT_VERIFICATION_ERROR =
  "The project creation outcome could not be verified. Retry this same confirmation shortly.";

function uncertain(): ProjectRpcFailure {
  return {
    ok: false,
    kind: "uncertain",
    status: 503,
    error: PROJECT_VERIFICATION_ERROR,
  };
}

function definitive(
  status: number,
  error: string
): ProjectRpcFailure {
  return { ok: false, kind: "definitive", status, error };
}

function errorText(value: unknown): string {
  return typeof value === "string" ? value.toLowerCase() : "";
}

/**
 * Separates RPC failures that definitively produced no project from failures
 * whose outcome is unknown. Transport failures (status 0), request timeouts
 * (408), client-closed requests reported by a proxy (499), 5xx responses and
 * malformed successful responses are uncertain because the write may have
 * committed even though the client did not receive a usable response.
 */
export function classifyProjectRpcError(
  httpStatus: number | undefined,
  error: ProjectRpcErrorDetails | null | undefined
): ProjectRpcFailure {
  if (
    typeof httpStatus !== "number" ||
    !Number.isFinite(httpStatus) ||
    httpStatus === 0 ||
    httpStatus === 408 ||
    httpStatus === 499 ||
    httpStatus >= 500 ||
    httpStatus < 400
  ) {
    return uncertain();
  }

  const code = typeof error?.code === "string" ? error.code : "";
  const message = errorText(error?.message);

  if (code === "PGRST202" || message.includes("could not find the function")) {
    return definitive(
      502,
      "The project draft service is not configured correctly. Retry later."
    );
  }
  if (
    code === "PGRST301" ||
    code === "PGRST302" ||
    httpStatus === 401 ||
    message.includes("jwt") ||
    message.includes("authentication")
  ) {
    return definitive(401, "Employee authentication is required.");
  }
  if (
    code === "42501" ||
    httpStatus === 403 ||
    message.includes("permission") ||
    message.includes("policy") ||
    message.includes("row-level security") ||
    message.includes("manager") ||
    message.includes("membership")
  ) {
    return definitive(403, "Manager or administrator access is required.");
  }
  if (code === "23505" || message.includes("already in use")) {
    return definitive(
      409,
      "The project code is already in use by a different project."
    );
  }
  if (code === "40001" || code === "40P01") {
    return definitive(
      409,
      "Another project change is in progress. Retry this same confirmation."
    );
  }
  if (message.includes("not found")) {
    return definitive(404, "The project draft could not be found.");
  }
  if (message.includes("required")) {
    return definitive(400, "The project confirmation is incomplete.");
  }
  if (
    message.includes("expired") ||
    message.includes("superseded") ||
    message.includes("snapshot") ||
    message.includes("no longer valid") ||
    message.includes("not being created") ||
    message.includes("does not match") ||
    message.includes("claim")
  ) {
    return definitive(
      409,
      "The project draft changed or is no longer available."
    );
  }
  if (httpStatus === 404) {
    return definitive(404, "The project draft could not be found.");
  }
  if (httpStatus === 409) {
    return definitive(
      409,
      "The project draft changed or is being created by another request."
    );
  }

  return definitive(
    httpStatus,
    "The project request could not be completed. Check the details and try again."
  );
}
