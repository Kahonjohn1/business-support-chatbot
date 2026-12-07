import assert from "node:assert/strict";
import { test } from "node:test";
import type { NextRequest } from "next/server";
import {
  handleAiProjectCreationConfirmation,
  type AiProjectCreationApiDependencies,
} from "../src/lib/employee/aiProjectCreationApi.ts";
import type { AiProjectCreationOutcome } from "../src/lib/employee/aiProjectCreation.ts";
import type { AiProjectCreationConfirmation, AiProjectRecord } from "../src/lib/employee/aiProjectCreationContracts.ts";
import type { AssistantToolContext } from "../src/lib/employee/assistantTools.ts";
import type { EmployeeSession } from "../src/lib/employee/session.ts";
import { MARQUE_TECHNOLOGIES_COMPANY_ID } from "../src/lib/employee/companyInvitations.ts";

const BASE = "https://workspace.example.com";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const DRAFT_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const SNAPSHOT_HASH = "a".repeat(64);

const session: EmployeeSession = {
  user: { id: USER_ID, email: "manager@marque.test", name: "Manager", role: "manager" },
};

const context: AssistantToolContext = {
  userId: USER_ID,
  role: "manager",
  companyId: MARQUE_TECHNOLOGIES_COMPANY_ID,
  companyRole: "admin",
};

const project: AiProjectRecord = {
  id: PROJECT_ID,
  projectCode: "MARQUE-WEBSITE-IMPROVEMENT-ABC123",
  name: "Marque Website Improvement",
  summary: "Improve performance and mobile usability.",
  status: "planned",
};

const validBody = JSON.stringify({ draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH });

interface RequestOptions {
  origin?: string | null;
  contentType?: string | null;
  contentLength?: number;
  body?: string | null;
}

function makeRequest(options: RequestOptions = {}): NextRequest {
  const headers = new Headers();
  const origin = options.origin === undefined ? BASE : options.origin;
  if (origin !== null) headers.set("origin", origin);
  const contentType = options.contentType === undefined ? "application/json" : options.contentType;
  if (contentType !== null) headers.set("content-type", contentType);
  if (options.contentLength !== undefined) {
    headers.set("content-length", String(options.contentLength));
  }
  const bodyText = options.body === undefined ? validBody : options.body;
  return {
    method: "POST",
    headers,
    body: bodyText === null ? null : new Response(bodyText).body,
    nextUrl: { origin: BASE },
  } as unknown as NextRequest;
}

interface DepsOptions {
  session?: EmployeeSession | null;
  context?: AssistantToolContext | null;
  confirm?: (ctx: AssistantToolContext, confirmation: AiProjectCreationConfirmation) => Promise<AiProjectCreationOutcome>;
}

function makeDeps(options: DepsOptions = {}) {
  const calls = { session: 0, context: 0, confirm: 0 };
  const confirmations: AiProjectCreationConfirmation[] = [];
  const dependencies: AiProjectCreationApiDependencies = {
    async getSession() {
      calls.session += 1;
      return options.session === undefined ? session : options.session;
    },
    async getContext() {
      calls.context += 1;
      return options.context === undefined ? context : options.context;
    },
    async confirm(ctx, confirmation) {
      calls.confirm += 1;
      confirmations.push(confirmation);
      if (options.confirm) return options.confirm(ctx, confirmation);
      return { ok: true, project, replayed: false };
    },
  };
  return { dependencies, calls, confirmations };
}

test("rejects missing or cross-origin requests before reading the session", async () => {
  for (const origin of [null, "https://evil.example.com", "http://workspace.example.com"]) {
    const { dependencies, calls } = makeDeps();
    const result = await handleAiProjectCreationConfirmation(
      makeRequest({ origin }),
      dependencies
    );
    assert.equal(result.status, 403);
    assert.deepEqual(result.body, { error: "Invalid request origin." });
    assert.equal(calls.session, 0);
    assert.equal(calls.confirm, 0);
  }
});

test("requires a JSON content type and bounded body", async () => {
  const wrongType = makeDeps();
  const notJson = await handleAiProjectCreationConfirmation(
    makeRequest({ contentType: "text/plain" }),
    wrongType.dependencies
  );
  assert.equal(notJson.status, 415);
  assert.equal(wrongType.calls.session, 0);

  const declaredTooLarge = makeDeps();
  const headerTooLarge = await handleAiProjectCreationConfirmation(
    makeRequest({ contentLength: 5000 }),
    declaredTooLarge.dependencies
  );
  assert.equal(headerTooLarge.status, 413);
  assert.equal(declaredTooLarge.calls.session, 0);

  const actualTooLarge = makeDeps();
  const oversizedBody = JSON.stringify({
    draftId: DRAFT_ID,
    snapshotHash: SNAPSHOT_HASH,
    padding: "x".repeat(5000),
  });
  const bodyTooLarge = await handleAiProjectCreationConfirmation(
    makeRequest({ body: oversizedBody }),
    actualTooLarge.dependencies
  );
  assert.equal(bodyTooLarge.status, 413);
  assert.equal(actualTooLarge.calls.session, 1);
  assert.equal(actualTooLarge.calls.confirm, 0);
});

test("requires an authenticated employee and an active company membership", async () => {
  const unauthenticated = makeDeps({ session: null });
  const noSession = await handleAiProjectCreationConfirmation(
    makeRequest(),
    unauthenticated.dependencies
  );
  assert.equal(noSession.status, 401);
  assert.equal(unauthenticated.calls.context, 0);
  assert.equal(unauthenticated.calls.confirm, 0);

  const noContext = makeDeps({ context: null });
  const noMembership = await handleAiProjectCreationConfirmation(
    makeRequest(),
    noContext.dependencies
  );
  assert.equal(noMembership.status, 403);
  assert.equal(noContext.calls.confirm, 0);
});

test("rejects unreadable JSON and identity-bearing confirmation payloads", async () => {
  const invalidJson = makeDeps();
  const malformed = await handleAiProjectCreationConfirmation(
    makeRequest({ body: "{not json" }),
    invalidJson.dependencies
  );
  assert.equal(malformed.status, 400);
  assert.equal(invalidJson.calls.confirm, 0);

  const extraFields = makeDeps();
  const extra = await handleAiProjectCreationConfirmation(
    makeRequest({
      body: JSON.stringify({
        draftId: DRAFT_ID,
        snapshotHash: SNAPSHOT_HASH,
        companyId: MARQUE_TECHNOLOGIES_COMPANY_ID,
      }),
    }),
    extraFields.dependencies
  );
  assert.equal(extra.status, 400);
  assert.equal(extraFields.calls.confirm, 0);
});

test("delegates a parsed confirmation to the authorized handler and returns the saved project", async () => {
  const { dependencies, calls, confirmations } = makeDeps();
  const result = await handleAiProjectCreationConfirmation(makeRequest(), dependencies);

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, replayed: false, project });
  assert.equal(calls.session, 1);
  assert.equal(calls.context, 1);
  assert.equal(calls.confirm, 1);
  assert.deepEqual(confirmations[0], { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH });
});

test("propagates authorization failures and never reports an unverified project", async () => {
  const forbidden = makeDeps({
    confirm: async () => ({
      ok: false,
      status: 403,
      error: "Manager or administrator access is required.",
    }),
  });
  const denied = await handleAiProjectCreationConfirmation(makeRequest(), forbidden.dependencies);
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body, { error: "Manager or administrator access is required." });

  const unverified = makeDeps({
    confirm: async () => ({
      ok: true,
      project: { ...project, id: "not-a-uuid" },
      replayed: false,
    }),
  });
  const invalidProject = await handleAiProjectCreationConfirmation(
    makeRequest(),
    unverified.dependencies
  );
  assert.equal(invalidProject.status, 502);
  assert.deepEqual(invalidProject.body, { error: "The created project could not be verified." });
});

test("returns replayed confirmations without misreporting a new project", async () => {
  const { dependencies } = makeDeps({
    confirm: async () => ({ ok: true, project, replayed: true }),
  });
  const result = await handleAiProjectCreationConfirmation(makeRequest(), dependencies);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, replayed: true, project });
});
