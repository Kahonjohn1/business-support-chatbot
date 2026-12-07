import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyProjectRpcError,
  PROJECT_VERIFICATION_ERROR,
} from "../src/lib/employee/projectRpcError.ts";

test("transport, server and malformed successful responses are uncertain", () => {
  for (const status of [0, 200, 204, 500, 502, 503, 504, undefined]) {
    assert.deepEqual(classifyProjectRpcError(status, { message: "fetch failed" }), {
      ok: false,
      kind: "uncertain",
      status: 503,
      error: PROJECT_VERIFICATION_ERROR,
    });
  }
});

test("408 and 499 are uncertain because the write may already have started", () => {
  for (const status of [408, 499]) {
    assert.deepEqual(classifyProjectRpcError(status, { message: "request aborted" }), {
      ok: false,
      kind: "uncertain",
      status: 503,
      error: PROJECT_VERIFICATION_ERROR,
    });
  }
});

test("4xx responses are definitive and preserve meaningful statuses", () => {
  const cases = [
    {
      name: "authentication",
      status: 401,
      error: { code: "PGRST301", message: "JWT expired" },
      expected: { status: 401, error: "Employee authentication is required." },
    },
    {
      name: "authorization",
      status: 403,
      error: { code: "42501", message: "permission denied for function" },
      expected: { status: 403, error: "Manager or administrator access is required." },
    },
    {
      name: "validation",
      status: 400,
      error: {
        code: "P0001",
        message: "project draft, snapshot and claim are required",
      },
      expected: { status: 400, error: "The project confirmation is incomplete." },
    },
    {
      name: "snapshot conflict",
      status: 400,
      error: { code: "P0001", message: "project draft snapshot changed" },
      expected: {
        status: 409,
        error: "The project draft changed or is no longer available.",
      },
    },
    {
      name: "project code conflict",
      status: 409,
      error: { code: "23505", message: "duplicate key value violates unique constraint" },
      expected: {
        status: 409,
        error: "The project code is already in use by a different project.",
      },
    },
    {
      name: "transaction conflict",
      status: 409,
      error: { code: "40001", message: "could not serialize access" },
      expected: {
        status: 409,
        error: "Another project change is in progress. Retry this same confirmation.",
      },
    },
    {
      name: "missing function configuration",
      status: 404,
      error: {
        code: "PGRST202",
        message: "Could not find the function public.execute_ai_project_creation_draft",
      },
      expected: {
        status: 502,
        error: "The project draft service is not configured correctly. Retry later.",
      },
    },
    {
      name: "missing draft",
      status: 400,
      error: { code: "P0001", message: "project draft not found" },
      expected: { status: 404, error: "The project draft could not be found." },
    },
    {
      name: "other validation status",
      status: 422,
      error: { code: "P0001", message: "unexpected validation detail" },
      expected: {
        status: 422,
        error:
          "The project request could not be completed. Check the details and try again.",
      },
    },
  ];

  for (const item of cases) {
    assert.deepEqual(
      classifyProjectRpcError(item.status, item.error),
      { ok: false, kind: "definitive", ...item.expected },
      item.name
    );
  }
});
