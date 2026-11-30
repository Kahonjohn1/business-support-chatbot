import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";

import { buildEmailApprovalRequest } from "../src/lib/email/approval.ts";
import { gmailAdapter } from "../src/lib/email/providers/gmail.ts";
import { outlookAdapter } from "../src/lib/email/providers/outlook.ts";
import { zohoAdapter } from "../src/lib/email/providers/zoho.ts";
import { recoverStuckEmailSends } from "../src/lib/email/recovery.ts";
import { revokeEmailAccountAuthorization } from "../src/lib/email/revocation.ts";
import { encryptSecret } from "../src/lib/email/tokens.ts";
import { sha256Text } from "../src/lib/email/validation.ts";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const APPROVAL_ID = "99999999-9999-4999-8999-999999999999";
const REQUESTER_ID = "55555555-5555-4555-8555-555555555555";
const ACCOUNT_ID = "77777777-7777-4777-8777-777777777777";
const SEND_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ATTEMPT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VIEWER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const RECOVERY_ACTOR = { userId: VIEWER_ID, companyId: COMPANY_ID };
const KEY = Buffer.alloc(32, 11).toString("base64");

process.env.EMAIL_TOKEN_ENCRYPTION_KEY = KEY;
process.env.GMAIL_CLIENT_ID = "client-id";
process.env.GMAIL_CLIENT_SECRET = "client-secret";
process.env.EMAIL_OAUTH_REDIRECT_URI = "https://workspace.example.com/api/email/oauth/callback";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

interface QueryResult<T = Record<string, unknown>> {
  data: T | null;
  error: { message: string } | null;
}

interface Builder {
  select(...columns: string[]): Builder;
  eq(column: string, value: unknown): Builder;
  is(column: string, value: unknown): Builder;
  gte(column: string, value: unknown): Builder;
  maybeSingle(): Promise<QueryResult>;
  single(): Promise<QueryResult>;
  insert(payload: Record<string, unknown>): Builder;
  update(payload: Record<string, unknown>): Builder;
  delete(): Builder;
  then<TResult>(resolve: (value: QueryResult) => TResult | PromiseLike<TResult>): Promise<TResult>;
}

function builder(
  result: () => QueryResult,
  onUpdate?: (payload: Record<string, unknown>) => void
): Builder {
  const value: Builder = {
    select: () => value,
    eq: () => value,
    is: () => value,
    gte: () => value,
    maybeSingle: async () => result(),
    single: async () => result(),
    insert: () => value,
    update: (payload) => {
      onUpdate?.(payload);
      return value;
    },
    delete: () => value,
    then: (resolve) => Promise.resolve(result()).then(resolve),
  };
  return value;
}

function membershipBuilder(): Builder {
  const value = {
    select: () => value,
    eq: () => value,
    is: () => value,
    gte: () => value,
    maybeSingle: async () => ({ data: { id: "membership-id" }, error: null }),
    single: async () => ({ data: { id: "membership-id" }, error: null }),
    insert: () => value,
    update: () => value,
    delete: () => value,
    then: <TResult>(resolve: (value: QueryResult) => TResult | PromiseLike<TResult>) =>
      Promise.resolve({ data: { id: "membership-id" }, error: null }).then(resolve),
  } as Builder;
  return value;
}

function accountRow() {
  return {
    id: ACCOUNT_ID,
    company_id: COMPANY_ID,
    provider: "gmail",
    email_address: "ops@marque.example.com",
    display_name: "Ops",
    scope: "personal",
    status: "connected",
    owner_user_id: REQUESTER_ID,
    access_token_encrypted: encryptSecret("access", KEY),
    refresh_token_encrypted: encryptSecret("refresh", KEY),
    token_expires_at: "2099-01-01T00:00:00.000Z",
    token_scope: "gmail.send",
    token_type: "Bearer",
    revoke_required: false,
    revoke_last_error: null,
    revoked_at: null,
  };
}

function approvalPayload() {
  const draft = buildEmailApprovalRequest(
    { userId: REQUESTER_ID, role: "staff", companyId: COMPANY_ID, companyRole: "operator" },
    {
      to: ["client@example.com"],
      cc: [],
      bcc: [],
      subject: "Rollup",
      body: "Hello",
      reason: "Client follow-up",
    },
    { id: ACCOUNT_ID, provider: "gmail", emailAddress: "ops@marque.example.com" },
    { approvalRef: "appr_email_recovery", requestId: "request_email_recovery" }
  );
  return {
    approvalToolName: draft.tool_name,
    approvalTaskId: null,
    approvalRawArguments: draft.raw_arguments,
    approvalDetails: draft.details,
    subject: draft.details.subject as string,
    bodySha256: draft.details.bodySha256 as string,
    requestId: draft.request_id,
  };
}

function recoveryCandidate(overrides: Record<string, unknown> = {}) {
  const payload = approvalPayload();
  return {
    id: SEND_ID,
    companyId: COMPANY_ID,
    approvalId: APPROVAL_ID,
    accountId: ACCOUNT_ID,
    provider: "gmail",
    fromAddress: "ops@marque.example.com",
    toAddresses: ["client@example.com"],
    ccAddresses: [],
    bccAddresses: [],
    idempotencyKey: "idempotency-key",
    status: "uncertain",
    providerMessageId: "gmail-message-1",
    providerStatus: "200",
    recoveryState: "uncertain",
    reconciliationRequired: true,
    providerReconciliationResult: "none",
    executionAttemptId: ATTEMPT_ID,
    executionLeaseExpiresAt: "2000-01-01T00:00:00.000Z",
    providerContactedAt: "2000-01-01T00:00:00.000Z",
    attemptCount: 1,
    requesterUserId: REQUESTER_ID,
    ...payload,
    ...overrides,
  };
}

interface RecoveryMocks {
  candidates: Array<Record<string, unknown>>;
  reconcileStatus?: number;
  reconcileThrows?: boolean;
  retrySendStatus?: number;
  accountUnavailable?: boolean;
}

function recoveryClients(options: RecoveryMocks) {
  const calls = {
    rpc: [] as Array<{ name: string; args: Record<string, unknown> }>,
    updates: [] as Array<Record<string, unknown>>,
  };

  const sessionClient = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.rpc.push({ name, args });
      if (name === "complete_company_approval_execution") {
        const status = args.p_failure_reason ? "failed" : "executed";
        return { data: { id: APPROVAL_ID, status }, error: null };
      }
      throw new Error(`Unexpected session RPC: ${name}`);
    },
  } as unknown as SupabaseClient;

  const adminClient = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.rpc.push({ name, args });
      if (name === "list_recoverable_email_sends") return { data: options.candidates, error: null };
      if (name === "mark_email_send_for_review") return { data: { status: "marked_for_review" }, error: null };
      if (name === "release_email_send_attempt") return { data: { status: "released" }, error: null };
      if (name === "record_email_send_reconciliation") {
        return { data: { status: "reconciled", outcome: args.p_outcome }, error: null };
      }
      if (name === "mark_email_send_for_retry") return { data: { status: "retry_ready" }, error: null };
      if (name === "mark_email_send_provider_contacted") return { data: { status: "marked" }, error: null };
      if (name === "acquire_email_send_attempt") return { data: { status: "acquired" }, error: null };
      if (name === "persist_email_send_attempt_result") {
        return { data: { status: "persisted", providerMessageId: args.p_provider_message_id ?? null }, error: null };
      }
      throw new Error(`Unexpected admin RPC: ${name}`);
    },
    from: (table: string) => {
      if (table === "company_memberships") return membershipBuilder();
      if (table === "email_account_permissions") return builder(() => ({ data: null, error: null }));
      if (table !== "email_accounts") throw new Error(`Unexpected table: ${table}`);
      return builder(
        () => ({ data: options.accountUnavailable ? null : accountRow(), error: null }),
        (payload) => calls.updates.push(payload)
      );
    },
  } as unknown as SupabaseClient;

  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const isReconcile = String(url).includes("/messages/") && init?.method !== "POST";
    if (isReconcile) {
      if (options.reconcileThrows) throw new Error("network down");
      return jsonResponse({ id: "gmail-message-1" }, options.reconcileStatus ?? 200);
    }
    return jsonResponse({ id: "gmail-message-retry" }, options.retrySendStatus ?? 200);
  }) as typeof fetch;

  return { sessionClient, adminClient, fetchImpl, calls };
}

interface SendRow {
  requestedBy: string;
  decisionBy: string | null;
  accountOwnerId: string;
  companyId: string;
  accountId: string;
  activeMembership: boolean;
  activeEmployee: boolean;
  delegated: boolean;
  ownerOrAdmin: boolean;
}

function canReadEmailSend(viewerId: string, send: SendRow): boolean {
  const sharedChecks =
    send.activeMembership &&
    send.activeEmployee &&
    (send.requestedBy === viewerId ||
      send.decisionBy === viewerId ||
      send.accountOwnerId === viewerId ||
      send.delegated ||
      send.ownerOrAdmin);
  return sharedChecks && send.companyId === COMPANY_ID && send.accountId === ACCOUNT_ID;
}

test("email send RLS requires active membership and active employee status before participant checks", async () => {
  const migrationPath = new URL(
    "../supabase/migrations/20261130010000_email_security_reliability_repairs.sql",
    import.meta.url
  );
  const migration = await readFile(migrationPath, "utf8");
  assert.match(migration, /drop policy if exists "Authorized users can read email send records"/);
  assert.match(migration, /public\.user_has_active_company_membership\(company_id, auth\.uid\(\)\)/);
  assert.match(migration, /where id = auth\.uid\(\) and status = 'active'/);
  assert.match(migration, /requested_by = auth\.uid\(\)/);
  assert.match(migration, /decision_by = auth\.uid\(\)/);
  assert.match(migration, /owner_user_id = auth\.uid\(\)/);
  assert.match(migration, /company_id = email_sends\.company_id/);
  assert.match(migration, /email_account_permissions/);
  assert.match(migration, /array\['owner', 'admin'\]::public\.company_role\[\]/);

  const base: SendRow = {
    requestedBy: VIEWER_ID,
    decisionBy: null,
    accountOwnerId: REQUESTER_ID,
    companyId: COMPANY_ID,
    accountId: ACCOUNT_ID,
    activeMembership: true,
    activeEmployee: true,
    delegated: false,
    ownerOrAdmin: false,
  };
  assert.equal(canReadEmailSend(VIEWER_ID, base), true);
  assert.equal(canReadEmailSend(VIEWER_ID, { ...base, activeMembership: false }), false);
  assert.equal(canReadEmailSend(VIEWER_ID, { ...base, activeEmployee: false }), false);
  assert.equal(canReadEmailSend("outsider", base), false);
  assert.equal(canReadEmailSend(VIEWER_ID, { ...base, requestedBy: REQUESTER_ID }), false);
  assert.equal(canReadEmailSend(VIEWER_ID, { ...base, requestedBy: REQUESTER_ID, decisionBy: VIEWER_ID }), true);
  assert.equal(canReadEmailSend(REQUESTER_ID, { ...base, requestedBy: VIEWER_ID }), true);
  assert.equal(canReadEmailSend(VIEWER_ID, { ...base, requestedBy: REQUESTER_ID, delegated: true }), true);
  assert.equal(canReadEmailSend(VIEWER_ID, { ...base, requestedBy: REQUESTER_ID, ownerOrAdmin: true }), true);
});

test("approval decisions and audit events are committed by one company-scoped RPC", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  const route = await readFile(
    new URL("../src/app/api/approvals/decisions/route.ts", import.meta.url),
    "utf8"
  );
  assert.match(migration, /create or replace function public\.decide_company_approval\(/);
  assert.match(migration, /p_details jsonb default '\{\}'::jsonb/);
  assert.match(migration, /'status', 'already_decided'/);
  assert.match(migration, /'status', 'conflict'/);
  assert.match(migration, /v_audit_id := public\.record_audit_event\(/);
  assert.match(migration, /raise exception 'approval audit event could not be recorded'/);
  assert.ok(
    migration.indexOf("v_audit_id := public.record_audit_event(") <
      migration.indexOf("update public.approvals"),
    "audit must be written before the decision is applied"
  );
  assert.match(route, /p_details/);
  assert.doesNotMatch(route, /recordApprovalAuditEvent/);
  assert.doesNotMatch(route, /if \(!decisionAuditRecorded\)/);
});

test("decision function qualifies non-catalog objects for an empty search path", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  const decision = migration.match(
    /create or replace function public\.decide_company_approval[\s\S]*?\$function\$;/
  );
  assert.ok(decision, "decision function not found");
  const body = decision[0];

  assert.match(body, /set search_path = ''/);
  assert.match(body, /p_decision public\.approval_status/);
  assert.match(body, /v_approval public\.approvals%rowtype/);
  assert.match(body, /v_audit_outcome public\.audit_outcome;/);
  assert.doesNotMatch(body, /v_audit_outcome audit_outcome;/);
  assert.match(body, /v_user_id uuid := auth\.uid\(\)/);
  assert.match(body, /from public\.approvals a/);
  assert.match(body, /update public\.approvals/);
  assert.match(body, /public\.user_can_review_approval\(/);
  assert.match(body, /public\.approval_company_id_for_reviewer\(/);
  assert.match(body, /public\.record_audit_event\(/);
});

test("provider reconciliation classifies accepted, rejected, and uncertain outcomes", async () => {
  const accepted = await gmailAdapter.reconcileSend!({
    providerMessageId: "gmail-message-1",
    accessToken: "access",
    config: { clientId: "id", clientSecret: "secret", redirectUri: "https://example.com/callback" },
    fetchImpl: (async () => jsonResponse({ id: "gmail-message-1" })) as typeof fetch,
  });
  assert.equal(accepted.state, "accepted");

  const rejected = await gmailAdapter.reconcileSend!({
    providerMessageId: "gmail-message-1",
    accessToken: "access",
    config: { clientId: "id", clientSecret: "secret", redirectUri: "https://example.com/callback" },
    fetchImpl: (async () => jsonResponse({}, 410)) as typeof fetch,
  });
  assert.equal(rejected.state, "rejected");

  const uncertain = await zohoAdapter.reconcileSend!({
    providerMessageId: "zoho-message-1",
    accessToken: "access",
    config: { clientId: "id", clientSecret: "secret", redirectUri: "https://example.com/callback" },
    fetchImpl: (async () => {
      throw new Error("network down");
    }) as typeof fetch,
  });
  assert.equal(uncertain.state, "uncertain");

  const missing = await outlookAdapter.reconcileSend!({
    providerMessageId: "",
    accessToken: "access",
    config: { clientId: "id", clientSecret: "secret", redirectUri: "https://example.com/callback" },
    fetchImpl: (async () => jsonResponse({})) as typeof fetch,
  });
  assert.equal(missing.state, "uncertain");
});

test("provider revocation is supported for Gmail and Zoho and explicit for Outlook", async () => {
  const config = { clientId: "id", clientSecret: "secret", redirectUri: "https://example.com/callback" };
  const revoked = await gmailAdapter.revokeAuthorization!({
    config,
    accessToken: null,
    refreshToken: "refresh",
    fetchImpl: (async () => new Response("", { status: 200 })) as typeof fetch,
  });
  assert.equal(revoked.state, "revoked");

  const uncertain = await gmailAdapter.revokeAuthorization!({
    config,
    accessToken: "access",
    refreshToken: null,
    fetchImpl: (async () => {
      throw new Error("network down");
    }) as typeof fetch,
  });
  assert.equal(uncertain.state, "uncertain");

  const zoho = await zohoAdapter.revokeAuthorization!({
    config: { ...config, region: "eu" },
    accessToken: null,
    refreshToken: "refresh",
    fetchImpl: (async (url: string) => {
      assert.match(String(url), /accounts\.zoho\.eu\/oauth\/v2\/revoke/);
      return new Response("", { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(zoho.state, "revoked");

  const outlook = await outlookAdapter.revokeAuthorization!({
    config,
    accessToken: "access",
    refreshToken: null,
  });
  assert.equal(outlook.state, "unsupported");
});

test("recovery resolves known provider acceptance and rejection without retrying", async () => {
  const acceptedClients = recoveryClients({
    candidates: [recoveryCandidate()],
    reconcileStatus: 200,
  });
  const accepted = await recoverStuckEmailSends(
    acceptedClients.sessionClient,
    acceptedClients.adminClient,
    RECOVERY_ACTOR,
    { fetchImpl: acceptedClients.fetchImpl }
  );
  assert.equal(accepted.results[0]?.action, "reconciled");
  assert.equal(accepted.results[0]?.deliveryState, "accepted");
  assert.equal(
    acceptedClients.calls.rpc.some(
      (call) => call.name === "complete_company_approval_execution" && call.args.p_failure_reason === null
    ),
    true
  );

  const rejectedClients = recoveryClients({
    candidates: [recoveryCandidate()],
    reconcileStatus: 410,
  });
  const rejected = await recoverStuckEmailSends(
    rejectedClients.sessionClient,
    rejectedClients.adminClient,
    RECOVERY_ACTOR,
    { fetchImpl: rejectedClients.fetchImpl }
  );
  assert.equal(rejected.results[0]?.action, "rejected");
  assert.equal(rejected.results[0]?.deliveryState, "failed");
  assert.equal(
    rejectedClients.calls.rpc.some(
      (call) => call.name === "complete_company_approval_execution" && Boolean(call.args.p_failure_reason)
    ),
    true
  );
});

test("recovery leaves uncertain deliveries unresolved and retries only after not-found confirmation", async () => {
  const uncertainClients = recoveryClients({
    candidates: [recoveryCandidate()],
    reconcileThrows: true,
  });
  const uncertain = await recoverStuckEmailSends(
    uncertainClients.sessionClient,
    uncertainClients.adminClient,
    RECOVERY_ACTOR,
    { fetchImpl: uncertainClients.fetchImpl }
  );
  assert.equal(uncertain.results[0]?.action, "marked_for_review");
  assert.equal(
    uncertainClients.calls.rpc.some((call) => call.name === "complete_company_approval_execution"),
    false
  );
  assert.equal(
    uncertainClients.calls.rpc.some(
      (call) => call.name === "record_email_send_reconciliation" && call.args.p_outcome === "not_found"
    ),
    false
  );

  const retryClients = recoveryClients({
    candidates: [recoveryCandidate()],
    reconcileStatus: 404,
    retrySendStatus: 200,
  });
  const retried = await recoverStuckEmailSends(
    retryClients.sessionClient,
    retryClients.adminClient,
    RECOVERY_ACTOR,
    { fetchImpl: retryClients.fetchImpl }
  );
  assert.equal(retried.results[0]?.action, "retried");
  assert.equal(retried.results[0]?.deliveryState, "accepted");
  assert.equal(
    retryClients.calls.rpc.some((call) => call.name === "mark_email_send_for_retry"),
    true
  );
  assert.equal(
    retryClients.calls.rpc.some((call) => call.name === "persist_email_send_attempt_result"),
    true
  );
});

test("uncertain provider reconciliation never becomes safe_to_retry", async () => {
  const clients = recoveryClients({
    candidates: [recoveryCandidate()],
    reconcileStatus: 503,
  });
  const result = await recoverStuckEmailSends(clients.sessionClient, clients.adminClient, RECOVERY_ACTOR, {
    fetchImpl: clients.fetchImpl,
  });

  assert.equal(result.results[0]?.action, "marked_for_review");
  assert.equal(result.results[0]?.state, "reconciliation_uncertain");
  assert.equal(
    clients.calls.rpc.some(
      (call) => call.name === "record_email_send_reconciliation" && call.args.p_outcome === "uncertain"
    ),
    true
  );
  assert.equal(
    clients.calls.rpc.some(
      (call) => call.name === "record_email_send_reconciliation" && call.args.p_outcome === "not_found"
    ),
    false
  );
  assert.equal(
    clients.calls.rpc.some((call) => call.name === "mark_email_send_for_retry"),
    false
  );
});

test("pre-provider attempts are released instead of marked for reconciliation", async () => {
  const clients = recoveryClients({
    candidates: [
      recoveryCandidate({
        status: "executing",
        recoveryState: "in_progress",
        reconciliationRequired: false,
        providerReconciliationResult: "none",
        providerMessageId: null,
        providerStatus: null,
        providerContactedAt: null,
      }),
    ],
  });
  const result = await recoverStuckEmailSends(clients.sessionClient, clients.adminClient, RECOVERY_ACTOR, {
    fetchImpl: clients.fetchImpl,
  });

  assert.equal(result.results[0]?.action, "released");
  assert.equal(result.results[0]?.state, "uncontacted_attempt_expired");
  assert.equal(clients.calls.rpc.some((call) => call.name === "release_email_send_attempt"), true);
  assert.equal(clients.calls.rpc.some((call) => call.name === "mark_email_send_for_review"), false);
  assert.equal(clients.calls.rpc.some((call) => call.name === "record_email_send_reconciliation"), false);
});

test("a retry without account access releases the attempt before provider contact", async () => {
  const clients = recoveryClients({
    candidates: [
      recoveryCandidate({
        recoveryState: "safe_to_retry",
        reconciliationRequired: false,
        providerReconciliationResult: "not_found",
      }),
    ],
    accountUnavailable: true,
  });
  const result = await recoverStuckEmailSends(clients.sessionClient, clients.adminClient, RECOVERY_ACTOR, {
    fetchImpl: clients.fetchImpl,
  });

  assert.equal(result.results[0]?.action, "released");
  assert.equal(result.results[0]?.state, "account_unavailable");
  assert.equal(clients.calls.rpc.some((call) => call.name === "mark_email_send_for_retry"), true);
  assert.equal(clients.calls.rpc.some((call) => call.name === "acquire_email_send_attempt"), true);
  assert.equal(clients.calls.rpc.some((call) => call.name === "release_email_send_attempt"), true);
  assert.equal(clients.calls.rpc.some((call) => call.name === "mark_email_send_for_review"), false);
});

function revocationClients(fetchImpl: typeof fetch) {
  const updates: Array<Record<string, unknown>> = [];
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];
  const admin = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcs.push({ name, args });
      if (name === "mark_email_account_revocation_state") {
        return { data: { status: "updated", providerRevocationResult: args.p_provider_result }, error: null };
      }
      throw new Error(`Unexpected admin RPC: ${name}`);
    },
    from: (table: string) => {
      if (table === "company_memberships") return membershipBuilder();
      if (table === "email_account_permissions" || table === "email_account_selections") {
        return builder(() => ({ data: null, error: null }));
      }
      if (table !== "email_accounts") throw new Error(`Unexpected table: ${table}`);
      return builder(() => ({ data: accountRow(), error: null }), (payload) => updates.push(payload));
    },
  } as unknown as SupabaseClient;
  const session = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcs.push({ name, args });
      if (name === "record_audit_event") return { data: "audit", error: null };
      throw new Error(`Unexpected session RPC: ${name}`);
    },
  } as unknown as SupabaseClient;
  return { admin, session, updates, rpcs, fetchImpl };
}

test("disconnect revokes the provider and disables local access", async () => {
  const success = revocationClients((async () => new Response("", { status: 200 })) as typeof fetch);
  const result = await revokeEmailAccountAuthorization(
    success.session,
    success.admin,
    { userId: REQUESTER_ID, companyId: COMPANY_ID, accountId: ACCOUNT_ID },
    { fetchImpl: success.fetchImpl }
  );
  assert.equal(result.ok, true);
  assert.equal(result.providerRevocation, "revoked");
  assert.equal(success.updates[0]?.status, "disconnected");
  assert.equal(success.updates[0]?.revoke_required, false);
  assert.ok(success.updates[0]?.revoked_at);
  assert.equal(success.rpcs.some((call) => call.name === "record_audit_event"), true);
  const revokedState = success.rpcs.find((call) => call.name === "mark_email_account_revocation_state");
  assert.equal(revokedState?.args.p_state, "revoked");
  assert.equal(revokedState?.args.p_provider_result, "revoked");

  const uncertain = revocationClients((async () => {
    throw new Error("network down");
  }) as typeof fetch);
  const retry = await revokeEmailAccountAuthorization(
    uncertain.session,
    uncertain.admin,
    { userId: REQUESTER_ID, companyId: COMPANY_ID, accountId: ACCOUNT_ID },
    { fetchImpl: uncertain.fetchImpl }
  );
  assert.equal(retry.ok, false);
  assert.equal(retry.status, 502);
  assert.equal(retry.providerRevocation, "uncertain");
  assert.equal(uncertain.updates[0]?.status, "disconnected");
  assert.equal(uncertain.updates[0]?.revoke_required, true);
  assert.equal(uncertain.updates[0]?.revoked_at, null);
  const retryState = uncertain.rpcs.find((call) => call.name === "mark_email_account_revocation_state");
  assert.equal(retryState?.args.p_state, "retry_required");
  assert.equal(retryState?.args.p_provider_result, "uncertain");
});

test("false provider revocation cannot be recorded as completed", async () => {
  const clients = revocationClients((async () => new Response("", { status: 500 })) as typeof fetch);
  const result = await revokeEmailAccountAuthorization(
    clients.session,
    clients.admin,
    { userId: REQUESTER_ID, companyId: COMPANY_ID, accountId: ACCOUNT_ID },
    { fetchImpl: clients.fetchImpl }
  );

  assert.equal(result.ok, false);
  assert.equal(result.providerRevocation, "uncertain");
  assert.equal(clients.updates[0]?.revoked_at, null);
  const state = clients.rpcs.find((call) => call.name === "mark_email_account_revocation_state");
  assert.notEqual(state?.args.p_state, "revoked");
  assert.equal(state?.args.p_provider_result, "uncertain");
});

test("corrective migration adds durable send and revocation state with least-privilege grants", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  for (const fragment of [
    "execution_attempt_id uuid",
    "execution_lease_expires_at timestamptz",
    "provider_contacted_at timestamptz",
    "recovery_state text not null default 'none'",
    "reconciliation_required boolean not null default false",
    "provider_reconciliation_result text not null default 'none'",
    "revoke_required boolean not null default false",
    "acquire_email_send_attempt",
    "mark_email_send_provider_contacted",
    "persist_email_send_attempt_result",
    "record_email_send_reconciliation",
    "mark_email_send_for_review",
    "list_recoverable_email_sends",
    "mark_email_account_revocation_state",
    "grant execute on function public.list_recoverable_email_sends(uuid, uuid) to service_role, postgres;",
    "revoke all on function public.list_recoverable_email_sends(uuid, uuid) from public, anon, authenticated, service_role;",
  ]) {
    assert.ok(migration.includes(fragment), `missing migration fragment: ${fragment}`);
  }
  assert.equal(sha256Text("Hello").length, 64);
});

test("expired leases never authorize a new email send attempt", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  assert.match(migration, /if v_send\.execution_attempt_id is null then/);
  assert.match(migration, /v_send\.status <> 'not_sent'/);
  assert.match(migration, /v_send\.recovery_state <> 'none'/);
  assert.match(migration, /elsif v_send\.execution_attempt_id = p_attempt_id then/);
  assert.match(migration, /raise exception 'email send attempt lease has expired'/);
  assert.match(migration, /raise exception 'email send attempt already exists'/);
  assert.doesNotMatch(migration, /execution_lease_expires_at > now\(\)/);
  assert.match(migration, /provider_contacted_at is not null then\s+raise exception 'email send attempt already contacted the provider'/);
});

test("uncertain outcomes require reconciliation before a retry state", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  assert.doesNotMatch(migration, /p_recovery_state/);
  assert.match(migration, /p_outcome not in \('accepted', 'rejected', 'not_found', 'uncertain'\)/);
  assert.match(migration, /v_send\.status <> 'uncertain'/);
  assert.match(migration, /provider_reconciliation_result = p_outcome/);
  assert.match(migration, /when p_outcome = 'not_found' then 'safe_to_retry'/);
  assert.match(migration, /v_send\.provider_reconciliation_result <> 'not_found'/);
  assert.match(migration, /not v_send\.reconciliation_required/);
});

test("provider contact prevents release from resetting a send", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  assert.match(migration, /create or replace function public\.mark_email_send_provider_contacted\(/);
  assert.match(migration, /v_send\.provider_contacted_at is not null then\s+return jsonb_build_object\('status', 'noop'/);
  assert.match(migration, /v_send\.execution_lease_expires_at <= now\(\)/);
});

test("state-changing email send RPCs are unavailable to authenticated users", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  const serviceOnlyFunctions = [
    "public.email_send_company_id_for_reviewer(uuid, uuid, uuid)",
    "public.acquire_email_send_attempt(uuid, uuid, uuid, uuid, integer, text)",
    "public.mark_email_send_provider_contacted(uuid, uuid, uuid, uuid)",
    "public.persist_email_send_attempt_result(uuid, uuid, uuid, uuid, text, text, text, jsonb, text)",
    "public.record_email_send_reconciliation(uuid, uuid, uuid, uuid, text, text, text, jsonb)",
    "public.mark_email_send_for_review(uuid, uuid, uuid, uuid, text)",
    "public.release_email_send_attempt(uuid, uuid, uuid, uuid)",
    "public.mark_email_send_for_retry(uuid, uuid, uuid, uuid, text)",
    "public.list_recoverable_email_sends(uuid, uuid)",
    "public.mark_email_account_revocation_state(uuid, uuid, text, text, uuid, text)",
  ];
  for (const signature of serviceOnlyFunctions) {
    assert.ok(
      migration.includes(`revoke all on function ${signature} from public, anon, authenticated, service_role;`),
      `missing revoke for ${signature}`
    );
    assert.ok(
      migration.includes(`grant execute on function ${signature} to service_role, postgres;`),
      `missing service-role grant for ${signature}`
    );
  }
  assert.match(migration, /grant execute on function public\.decide_company_approval\(uuid, approval_status, jsonb\) to authenticated, postgres;/);
});

test("SQL rejects false revocation confirmation", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  assert.match(migration, /if p_state not in \('revoked', 'retry_required', 'unsupported'\)/);
  assert.match(migration, /if p_state = 'revoked' and p_provider_result not in \('revoked', 'already_invalid'\)/);
  assert.match(migration, /raise exception 'provider revocation was not confirmed'/);
  assert.match(migration, /revoked_at = case when p_state = 'revoked' then coalesce\(revoked_at, now\(\)\) else revoked_at end/);
  assert.doesNotMatch(migration, /p_state in \('pending', 'retry_required', 'revoked', 'unsupported'\)/);
});

test("email reviewer helper reuses the canonical approval authorization rule", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  assert.match(migration, /public\.user_can_review_approval\(a\.user_id, p_actor_user_id\)/);
  assert.match(migration, /reviewer_membership\.user_id = p_actor_user_id/);
  assert.match(migration, /reviewer_membership\.status = 'active'/);
});

test("accepted and uncertain persistence requires recorded provider contact", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  const persist = migration.match(
    /create or replace function public\.persist_email_send_attempt_result[\s\S]*?\$function\$;/
  );
  assert.ok(persist, "persist function not found");
  assert.match(
    persist[0],
    /if p_state in \('accepted', 'uncertain'\) and v_send\.provider_contacted_at is null then/
  );
  assert.match(persist[0], /raise exception 'provider contact was not recorded'/);
});

test("review transitions require recorded provider contact", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  const review = migration.match(
    /create or replace function public\.mark_email_send_for_review[\s\S]*?\$function\$;/
  );
  assert.ok(review, "review function not found");
  assert.match(review[0], /if v_send\.provider_contacted_at is null then/);
  assert.match(review[0], /raise exception 'provider contact was not recorded'/);
});

test("release clears only uncontacted attempts, including expired leases", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261130010000_email_security_reliability_repairs.sql", import.meta.url),
    "utf8"
  );
  const release = migration.match(
    /create or replace function public\.release_email_send_attempt[\s\S]*?\$function\$;/
  );
  assert.ok(release, "release function not found");
  assert.match(release[0], /or v_send\.provider_contacted_at is not null then/);
  assert.doesNotMatch(release[0], /execution_lease_expires_at <= now\(\)/);
});

test("email routes derive actor and company from authenticated server identity", async () => {
  const recoveryRoute = await readFile(
    new URL("../src/app/api/email/recovery/route.ts", import.meta.url),
    "utf8"
  );
  assert.match(recoveryRoute, /hasPermission\(session\.user\.role, "approvals:review"\)/);
  assert.match(recoveryRoute, /getActiveCompanyId\(supabase, session\.user\.id\)/);
  assert.match(recoveryRoute, /userId: session\.user\.id/);
  assert.match(recoveryRoute, /companyId,/);
  assert.doesNotMatch(recoveryRoute, /request\.json\(\)/);

  for (const path of ["disconnect", "revoke"]) {
    const route = await readFile(
      new URL(`../src/app/api/email/accounts/${path}/route.ts`, import.meta.url),
      "utf8"
    );
    assert.match(route, /hasPermission\(session\.user\.role, "emails:send"\)/);
    assert.match(route, /getActiveCompanyId\(supabase, session\.user\.id\)/);
    assert.match(route, /\{ userId: session\.user\.id, companyId, accountId: payload\.accountId \}/);
    assert.doesNotMatch(route, /p_provider_result|p_outcome|providerResult/);
  }
});
