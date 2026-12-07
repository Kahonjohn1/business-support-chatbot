import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  confirmAiProjectCreation,
  type AiProjectCreationOperations,
} from "../src/lib/employee/aiProjectCreation.ts";
import {
  parseAiProjectCreationClaim,
  parseAiProjectCreationConfirmation,
  parseAiProjectCreationExecution,
  parseAiProjectCreationReclaim,
  parseAiProjectRecord,
  parsePreparedAiProjectDraft,
  type AiProjectCreationClaim,
  type AiProjectRecord,
  type PreparedAiProjectDraft,
} from "../src/lib/employee/aiProjectCreationContracts.ts";
import { MARQUE_TECHNOLOGIES_COMPANY_ID } from "../src/lib/employee/companyInvitations.ts";
import type { AssistantToolContext } from "../src/lib/employee/assistantTools.ts";
import {
  PROJECT_VERIFICATION_ERROR,
  type ProjectRpcFailure,
} from "../src/lib/employee/projectRpcError.ts";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER_ID = "22222222-2222-4222-8222-222222222222";
const DRAFT_ID = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const CLAIM_TOKEN = "55555555-5555-4555-8555-555555555555";
const STALE_TOKEN = "66666666-6666-4666-8666-666666666666";
const RECLAIMED_TOKEN = "77777777-7777-4777-8777-777777777777";
const SNAPSHOT_HASH = "a".repeat(64);

const preparedDraft: PreparedAiProjectDraft = {
  draftId: DRAFT_ID,
  snapshotHash: SNAPSHOT_HASH,
  expiresAt: "2026-12-04T10:00:00.000Z",
  draft: {
    name: "Marque Website Improvement",
    projectCode: "MARQUE-WEBSITE-IMPROVEMENT-ABC123",
    summary: "Improve performance and mobile usability.",
    status: "planned",
  },
};

const savedProject: AiProjectRecord = {
  id: PROJECT_ID,
  projectCode: preparedDraft.draft.projectCode,
  name: preparedDraft.draft.name,
  summary: preparedDraft.draft.summary,
  status: preparedDraft.draft.status,
};

function context(
  role: AssistantToolContext["role"] = "manager",
  options: { companyId?: string; companyRole?: AssistantToolContext["companyRole"]; userId?: string } = {}
): AssistantToolContext {
  return {
    userId: options.userId ?? USER_ID,
    role,
    companyId: options.companyId ?? MARQUE_TECHNOLOGIES_COMPANY_ID,
    companyRole: options.companyRole ?? "admin",
  };
}

function claim(
  state: AiProjectCreationClaim["state"] = "claimed",
  options: { shouldExecute?: boolean; projectId?: string | null; claimToken?: string | null } = {}
): AiProjectCreationClaim {
  const defaultToken =
    state === "claimed" ? CLAIM_TOKEN : state === "stale" ? STALE_TOKEN : null;
  return {
    state,
    shouldExecute: options.shouldExecute ?? state === "claimed",
    projectId: options.projectId ?? null,
    claimToken: options.claimToken === undefined ? defaultToken : options.claimToken,
    preparedDraft,
  };
}

type FindResult = AiProjectRecord | null | "error" | "forbidden";

interface MockOptions {
  state?: AiProjectCreationClaim["state"];
  claimToken?: string | null;
  findResults?: FindResult[];
  reclaimResult?: { ok: true; claimToken: string } | ProjectRpcFailure;
  createResult?: { ok: true; data: { project: AiProjectRecord; replayed: boolean } } | ProjectRpcFailure;
  createThrows?: boolean;
  claimHash?: string;
  projectId?: string | null;
}

function mockOperations(options: MockOptions = {}) {
  const state = options.state ?? "claimed";
  const findResults: FindResult[] =
    options.findResults ?? [options.state === "created" ? savedProject : null];
  const calls = { claim: 0, reclaim: 0, find: 0, create: 0, complete: 0, release: 0, audit: 0 };
  const tokens = { reclaimed: [] as string[], created: [] as string[] };
  let currentState: string = state;

  const operations: AiProjectCreationOperations = {
    async claim(confirmation) {
      calls.claim += 1;
      if (confirmation.draftId !== DRAFT_ID || confirmation.snapshotHash !== (options.claimHash ?? SNAPSHOT_HASH)) {
        return {
          ok: false,
          kind: "definitive",
          status: 409,
          error: "The project draft changed.",
        };
      }
      return {
        ok: true,
        claim: claim(state, {
          claimToken: options.claimToken === undefined ? undefined : options.claimToken,
          projectId: options.projectId ?? (state === "created" ? PROJECT_ID : null),
          shouldExecute: state === "claimed",
        }),
      };
    },
    async reclaim(_draft, staleClaimToken) {
      calls.reclaim += 1;
      tokens.reclaimed.push(staleClaimToken);
      return (
        options.reclaimResult ?? { ok: true, claimToken: RECLAIMED_TOKEN }
      );
    },
    async findProject() {
      calls.find += 1;
      const result =
        findResults.length > 1 ? (findResults.shift() as FindResult) : findResults[0];
      if (result === "error") {
        return {
          ok: false,
          kind: "uncertain",
          status: 503,
          error: PROJECT_VERIFICATION_ERROR,
        };
      }
      if (result === "forbidden") {
        return {
          ok: false,
          kind: "definitive",
          status: 403,
          error: "Manager or administrator access is required.",
        };
      }
      return { ok: true, project: result ?? null };
    },
    async createProject(_draft, claimToken) {
      calls.create += 1;
      tokens.created.push(claimToken);
      if (options.createThrows) throw new Error("transport failure");
      if (options.createResult) return options.createResult;
      if (currentState === "stale" || currentState === "claimed") currentState = "created";
      return { ok: true, data: { project: savedProject, replayed: false } };
    },
    async complete(_draft, projectId) {
      calls.complete += 1;
      if (projectId !== PROJECT_ID) return false;
      currentState = "created";
      return true;
    },
    async release() {
      calls.release += 1;
      currentState = "prepared";
      return true;
    },
    async audit() {
      calls.audit += 1;
    },
  };

  return { operations, calls, tokens, state: () => currentState };
}

test("Manager and Admin can confirm project drafts and receive the saved project", async () => {
  for (const role of ["manager", "admin"] as const) {
    const { operations, calls, tokens } = mockOperations();
    const result = await confirmAiProjectCreation(
      context(role),
      { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
      operations
    );
    assert.deepEqual(result, { ok: true, project: savedProject, replayed: false });
    assert.equal(calls.create, 1);
    assert.deepEqual(tokens.created, [CLAIM_TOKEN]);
    assert.equal(calls.audit, 1);
  }
});

test("Staff, Viewer, unauthenticated, and cross-company contexts cannot confirm projects", async () => {
  const deniedContexts = [
    context("staff"),
    context("viewer"),
    context("manager", { userId: "" }),
    context("manager", { companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }),
    context("manager", { companyRole: "operator" }),
  ];

  for (const deniedContext of deniedContexts) {
    const { operations, calls } = mockOperations();
    const result = await confirmAiProjectCreation(
      deniedContext,
      { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
      operations
    );
    assert.equal(result.ok, false);
    assert.equal(calls.claim, 0);
    assert.equal(calls.create, 0);
    assert.equal(calls.reclaim, 0);
  }
});

test("a changed project snapshot invalidates confirmation before project insertion", async () => {
  const { operations, calls } = mockOperations({ claimHash: "b".repeat(64) });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    operations
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 409);
  assert.equal(calls.create, 0);
});

test("duplicate confirmation returns the existing verified project without inserting twice", async () => {
  const mock = mockOperations({ state: "created", projectId: PROJECT_ID });
  const confirmation = { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH };
  const first = await confirmAiProjectCreation(context(), confirmation, mock.operations);
  const second = await confirmAiProjectCreation(context(), confirmation, mock.operations);

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.replayed, true);
    assert.equal(second.project.id, PROJECT_ID);
  }
  assert.equal(mock.calls.create, 0);
  assert.equal(mock.calls.audit, 2);
});

test("an active claim is not reclaimed or executed twice", async () => {
  const mock = mockOperations({ state: "in_progress", findResults: [null] });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 409);
  assert.equal(mock.calls.reclaim, 0);
  assert.equal(mock.calls.create, 0);
});

test("a stale claim with no saved project is verified, reclaimed and then created once", async () => {
  const mock = mockOperations({
    state: "stale",
    findResults: [null],
    reclaimResult: { ok: true, claimToken: RECLAIMED_TOKEN },
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.deepEqual(result, { ok: true, project: savedProject, replayed: false });
  assert.deepEqual(mock.tokens.reclaimed, [STALE_TOKEN]);
  assert.deepEqual(mock.tokens.created, [RECLAIMED_TOKEN]);
  assert.equal(mock.calls.create, 1);
  assert.equal(mock.calls.release, 0);
});

test("a stale claim whose original attempt actually succeeded is replayed, never recreated", async () => {
  const mock = mockOperations({
    state: "stale",
    findResults: [savedProject],
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.deepEqual(result, { ok: true, project: savedProject, replayed: true });
  assert.equal(mock.calls.reclaim, 0);
  assert.equal(mock.calls.create, 0);
  assert.equal(mock.calls.complete, 1);
});

test("a stale claim that lost the reclaim race cannot create a project", async () => {
  const mock = mockOperations({
    state: "stale",
    findResults: [null],
    reclaimResult: {
      ok: false,
      kind: "definitive",
      status: 409,
      error: "The project draft changed or is being created by another request.",
    },
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 409);
  assert.equal(mock.calls.create, 0);
});

test("a created draft whose project cannot be found is not created again", async () => {
  const mock = mockOperations({
    state: "created",
    projectId: PROJECT_ID,
    findResults: [null],
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 502);
  assert.equal(mock.calls.create, 0);
});

test("an uncertain creation outcome verifies the database and does not release or retry", async () => {
  const mock = mockOperations({
    state: "claimed",
    findResults: [null, null],
    createThrows: true,
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.status, 503);
  assert.equal(mock.calls.create, 1);
  assert.equal(mock.calls.release, 0);
  assert.equal(mock.calls.audit, 0);
});

test("an uncertain creation outcome that actually persisted is verified and replayed", async () => {
  const mock = mockOperations({
    state: "claimed",
    findResults: [null, savedProject],
    createThrows: true,
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.deepEqual(result, { ok: true, project: savedProject, replayed: true });
  assert.equal(mock.calls.create, 1);
  assert.equal(mock.calls.release, 0);
  assert.equal(mock.calls.complete, 1);
  assert.equal(mock.calls.audit, 1);
});

test("a definitive conflict with no saved project is released for a same-draft retry", async () => {
  const mock = mockOperations({
    state: "claimed",
    findResults: [null, null],
    createResult: {
      ok: false,
      kind: "definitive",
      status: 409,
      error: "The project draft changed.",
    },
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.deepEqual(result, { ok: false, status: 409, error: "The project draft changed." });
  assert.equal(mock.calls.release, 1);
  assert.equal(mock.state(), "prepared");
});

test("a definitive conflict that actually persisted is replayed instead of released", async () => {
  const mock = mockOperations({
    state: "claimed",
    findResults: [null, savedProject],
    createResult: {
      ok: false,
      kind: "definitive",
      status: 409,
      error: "The project draft changed.",
    },
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.deepEqual(result, { ok: true, project: savedProject, replayed: true });
  assert.equal(mock.calls.release, 0);
  assert.equal(mock.calls.complete, 1);
});

test("an uncertain RPC failure after verification does not release the claim", async () => {
  const mock = mockOperations({
    state: "claimed",
    findResults: [null, null],
    createResult: {
      ok: false,
      kind: "uncertain",
      status: 503,
      error: PROJECT_VERIFICATION_ERROR,
    },
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.deepEqual(result, {
    ok: false,
    status: 503,
    error: PROJECT_VERIFICATION_ERROR,
  });
  assert.equal(mock.calls.release, 0);
  assert.equal(mock.state(), "claimed");
});

test("definitive authorization and configuration failures are verified and released", async () => {
  for (const failure of [
    {
      kind: "definitive" as const,
      status: 403,
      error: "Manager or administrator access is required.",
    },
    {
      kind: "definitive" as const,
      status: 502,
      error: "The project draft service is not configured correctly. Retry later.",
    },
  ]) {
    const mock = mockOperations({
      state: "claimed",
      findResults: [null, null],
      createResult: { ok: false, ...failure },
    });
    const result = await confirmAiProjectCreation(
      context(),
      { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
      mock.operations
    );
    assert.deepEqual(result, {
      ok: false,
      status: failure.status,
      error: failure.error,
    });
    assert.equal(mock.calls.release, 1);
    assert.equal(mock.state(), "prepared");
  }
});

test("a failed verification after a definitive creation failure never releases the claim", async () => {
  for (const [findResult, status, error] of [
    [
      "forbidden" as const,
      403,
      "Manager or administrator access is required.",
    ],
    ["error" as const, 503, PROJECT_VERIFICATION_ERROR],
  ] as const) {
    const mock = mockOperations({
      state: "claimed",
      findResults: [null, findResult],
      createResult: {
        ok: false,
        kind: "definitive",
        status: 409,
        error: "The project draft changed.",
      },
    });
    const result = await confirmAiProjectCreation(
      context(),
      { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
      mock.operations
    );
    assert.deepEqual(result, { ok: false, status, error });
    assert.equal(mock.calls.release, 0);
    assert.equal(mock.state(), "claimed");
  }
});

test("an initial definitive verification failure is surfaced without creating or releasing", async () => {
  const mock = mockOperations({
    state: "claimed",
    findResults: ["forbidden"],
  });
  const result = await confirmAiProjectCreation(
    context(),
    { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH },
    mock.operations
  );
  assert.deepEqual(result, {
    ok: false,
    status: 403,
    error: "Manager or administrator access is required.",
  });
  assert.equal(mock.calls.create, 0);
  assert.equal(mock.calls.release, 0);
});

test("project draft and confirmation contracts reject invalid or identity-bearing arguments", () => {
  const prepared = parsePreparedAiProjectDraft(preparedDraft);
  assert.deepEqual(prepared, preparedDraft);
  assert.equal(
    parsePreparedAiProjectDraft({
      ...preparedDraft,
      draft: { ...preparedDraft.draft, status: "urgent" },
    }),
    null
  );

  assert.deepEqual(
    parseAiProjectCreationConfirmation({
      draftId: DRAFT_ID,
      snapshotHash: SNAPSHOT_HASH,
    }),
    { ok: true, value: { draftId: DRAFT_ID, snapshotHash: SNAPSHOT_HASH } }
  );
  assert.equal(
    parseAiProjectCreationConfirmation({
      draftId: DRAFT_ID,
      snapshotHash: SNAPSHOT_HASH,
      userId: OTHER_USER_ID,
    }).ok,
    false
  );

  assert.equal(parseAiProjectCreationClaim(claim("claimed"))?.claimToken, CLAIM_TOKEN);
  assert.equal(parseAiProjectCreationClaim(claim("stale"))?.state, "stale");
  assert.equal(parseAiProjectCreationClaim(claim("stale"))?.claimToken, STALE_TOKEN);
  assert.equal(parseAiProjectCreationClaim(claim("in_progress"))?.claimToken, null);
  assert.equal(
    parseAiProjectCreationClaim({ ...claim("claimed"), claimToken: null }),
    null
  );
  assert.equal(
    parseAiProjectCreationClaim({ ...claim("stale"), claimToken: null }),
    null
  );
  assert.equal(
    parseAiProjectCreationClaim({ ...claim("claimed"), claimToken: "not-a-uuid" }),
    null
  );
  assert.deepEqual(parseAiProjectCreationClaim({
    state: "created",
    shouldExecute: false,
    projectId: PROJECT_ID,
    claimToken: null,
    preparedDraft,
  })?.state, "created");
  assert.equal(parseAiProjectCreationClaim({
    state: "created",
    shouldExecute: false,
    projectId: null,
    claimToken: null,
    preparedDraft,
  }), null);

  assert.equal(parseAiProjectCreationReclaim({ claimToken: RECLAIMED_TOKEN }), RECLAIMED_TOKEN);
  assert.equal(parseAiProjectCreationReclaim({ claimToken: "bad" }), null);
  assert.equal(parseAiProjectCreationReclaim(null), null);
  assert.deepEqual(
    parseAiProjectCreationExecution({ replayed: true, project: savedProject }),
    { project: savedProject, replayed: true }
  );
  assert.equal(parseAiProjectCreationExecution({ replayed: false, project: null }), null);
  assert.equal(parseAiProjectRecord(savedProject)?.id, PROJECT_ID);
});

test("project preparation only saves a draft; creation only runs through fenced confirmation", async () => {
  const runtime = await readFile(
    new URL("../src/lib/employee/assistantToolRuntime.ts", import.meta.url),
    "utf8"
  );
  const workspace = await readFile(
    new URL("../src/components/employee/AssistantWorkspace.tsx", import.meta.url),
    "utf8"
  );
  const route = await readFile(
    new URL("../src/app/api/employee/assistant/project-drafts/confirm/route.ts", import.meta.url),
    "utf8"
  );
  const migration = await readFile(
    new URL("../supabase/migrations/20261204010000_ai_project_creation_assistant.sql", import.meta.url),
    "utf8"
  );
  const prepareStart = runtime.indexOf("async function prepareAiProjectDraft(");
  const prepareEnd = runtime.indexOf("function mapProjectRpcError(", prepareStart);
  const prepareImplementation = runtime.slice(prepareStart, prepareEnd);

  assert.match(prepareImplementation, /prepare_ai_project_creation_draft/);
  assert.doesNotMatch(prepareImplementation, /execute_ai_project_creation_draft/);
  assert.doesNotMatch(prepareImplementation, /createMarqueProject/);
  assert.match(runtime, /execute_ai_project_creation_draft/);
  assert.match(runtime, /reclaim_ai_project_creation_draft/);
  assert.match(workspace, /Confirm and create project/);
  assert.match(workspace, /snapshotHash: preparedProjectDraft\.snapshotHash/);
  assert.match(route, /handleAiProjectCreationConfirmation/);
  assert.match(route, /confirm: confirmAiProjectDraft/);
  assert.match(route, /getSession: getEmployeeSession/);
  assert.match(route, /getContext: getAssistantToolContext/);
  assert.match(migration, /alter table public\.assistant_project_creation_drafts enable row level security/i);
  assert.match(migration, /security definer[\s\S]*?set search_path = ''/i);
  assert.match(migration, /public\.is_marque_manager_admin\(v_user_id\)/);
  assert.match(migration, /for update/i);
  assert.match(migration, /claim_token uuid/);
  assert.match(migration, /lease_expires_at timestamptz/);
  assert.match(migration, /d\.lease_expires_at > pg_catalog\.now\(\)/);
  assert.match(migration, /reclaim_ai_project_creation_draft/);
  assert.match(migration, /execute_ai_project_creation_draft/);
  assert.match(migration, /v_project_status := v_draft\.status::public\.project_status;/);
  assert.doesNotMatch(
    migration,
    /drop function if exists public\.release_ai_project_creation_draft\(uuid, text\)/i
  );
  assert.match(migration, /revoke all on table public\.assistant_project_creation_drafts[\s\S]*?authenticated/i);
});
