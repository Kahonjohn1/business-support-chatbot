import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";

import { buildEmailApprovalRequest } from "../src/lib/email/approval.ts";
import { emailExecutionDecisionMessage, executeApprovedEmailSend } from "../src/lib/email/execution.ts";
import { encryptSecret } from "../src/lib/email/tokens.ts";
import { sha256Text } from "../src/lib/email/validation.ts";
import type { ApprovalExecutionRow } from "../src/lib/employee/approvalExecution.ts";
import type { AssistantToolContext } from "../src/lib/employee/assistantTools.ts";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const APPROVER_ID = "33333333-3333-4333-8333-333333333333";
const REQUESTER_ID = "55555555-5555-4555-8555-555555555555";
const ACCOUNT_ID = "77777777-7777-4777-8777-777777777777";
const APPROVAL_ID = "99999999-9999-4999-8999-999999999999";
const KEY = Buffer.alloc(32, 7).toString("base64");
process.env.EMAIL_TOKEN_ENCRYPTION_KEY = KEY;

const CONFIG = {
  clientId: "client-id",
  clientSecret: "client-secret",
  redirectUri: "https://workspace.example.com/api/email/oauth/callback",
};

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

interface MockOptions {
  existingSend?: { id: string; status: string; provider_message_id: string | null } | null;
  beginError?: { message: string };
  auditError?: { message: string };
  auditFailureCall?: number;
  sendInsertError?: { message: string };
  providerContactError?: { message: string };
  persistError?: { message: string };
  completionError?: { message: string };
  completionStatus?: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function accountRow() {
  return {
    id: ACCOUNT_ID,
    company_id: COMPANY_ID,
    provider: "gmail",
    email_address: "ops@marque.example.com",
    scope: "personal",
    status: "connected",
    owner_user_id: REQUESTER_ID,
    access_token_encrypted: encryptSecret("access", KEY),
    refresh_token_encrypted: null,
    token_expires_at: "2099-01-01T00:00:00.000Z",
    token_scope: "gmail.send",
    token_type: "Bearer",
  };
}

function approvalRow(): ApprovalExecutionRow {
  const requesterContext: AssistantToolContext = {
    userId: REQUESTER_ID,
    role: "staff",
    companyId: COMPANY_ID,
    companyRole: "operator",
  };
  const draft = buildEmailApprovalRequest(
    requesterContext,
    {
      to: ["client@example.com"],
      cc: [],
      bcc: [],
      subject: "Rollup",
      body: "Hello",
      reason: "Client follow-up",
    },
    { id: ACCOUNT_ID, provider: "gmail", emailAddress: "ops@marque.example.com" },
    { approvalRef: "appr_email_test", requestId: "request_email_test" }
  );
  return {
    id: APPROVAL_ID,
    approval_ref: draft.approval_ref,
    request_id: draft.request_id,
    tool_name: draft.tool_name,
    raw_arguments: draft.raw_arguments,
    details: draft.details,
    status: "approved",
    expires_at: "2099-01-01T00:00:00.000Z",
    task_id: null,
    user_id: REQUESTER_ID,
  };
}

function makeClients(options: MockOptions = {}) {
  const calls = {
    rpc: [] as Array<{ name: string; args: Record<string, unknown> }>,
    inserts: [] as Array<Record<string, unknown>>,
    updates: [] as Array<Record<string, unknown>>,
    sessionTables: [] as string[],
  };

  let auditCallCount = 0;

  function builder(result: () => QueryResult, onInsert?: (payload: Record<string, unknown>) => void, onUpdate?: (payload: Record<string, unknown>) => void): Builder {
    const value: Builder = {
      select: () => value,
      eq: () => value,
      is: () => value,
      gte: () => value,
      maybeSingle: async () => result(),
      single: async () => result(),
      insert: (payload) => {
        calls.inserts.push(payload);
        onInsert?.(payload);
        return value;
      },
      update: (payload) => {
        calls.updates.push(payload);
        onUpdate?.(payload);
        return value;
      },
      delete: () => value,
      then: (resolve) => Promise.resolve(result()).then(resolve),
    };
    return value;
  }

  const sessionClient = {
    from: (table: string) => {
      calls.sessionTables.push(table);
      throw new Error(`Unexpected session table: ${table}`);
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.rpc.push({ name, args });
      if (name === "record_audit_event") {
        auditCallCount += 1;
        const shouldFail = Boolean(options.auditError) || options.auditFailureCall === auditCallCount;
        return shouldFail ? { data: null, error: { message: "audit unavailable" } } : { data: "audit", error: null };
      }
      if (name === "begin_company_approval_execution") {
        return options.beginError
          ? { data: null, error: options.beginError }
          : { data: { id: APPROVAL_ID, status: "executing" }, error: null };
      }
      if (name === "complete_company_approval_execution") {
        if (options.completionError) return { data: null, error: options.completionError };
        const status = options.completionStatus ?? (args.p_failure_reason ? "failed" : "executed");
        return { data: { id: APPROVAL_ID, status }, error: null };
      }
      throw new Error(`Unexpected session RPC: ${name}`);
    },
  };

  const adminClient = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.rpc.push({ name, args });
      if (name === "acquire_email_send_attempt") {
        return { data: { status: "acquired", attemptId: args.p_attempt_id }, error: null };
      }
      if (name === "mark_email_send_provider_contacted") {
        return options.providerContactError
          ? { data: null, error: options.providerContactError }
          : { data: { status: "marked" }, error: null };
      }
      if (name === "persist_email_send_attempt_result") {
        if (options.persistError) return { data: null, error: options.persistError };
        return {
          data: { status: "persisted", providerMessageId: args.p_provider_message_id ?? null },
          error: null,
        };
      }
      if (name === "release_email_send_attempt") {
        return { data: { status: "released" }, error: null };
      }
      throw new Error(`Unexpected admin RPC: ${name}`);
    },
    from: (table: string) => {
      if (table === "email_accounts") {
        return builder(() => ({ data: accountRow(), error: null }));
      }
      if (table === "email_account_permissions") {
        return builder(() => ({ data: null, error: null }));
      }
      if (table === "company_memberships") {
        const membershipBuilder = {
          select: () => membershipBuilder,
          eq: () => membershipBuilder,
          maybeSingle: async () => ({ data: { id: "membership-id" }, error: null }),
        };
        return membershipBuilder;
      }
      if (table !== "email_sends") throw new Error(`Unexpected admin table: ${table}`);
      let mode: "select" | "insert" | "update" = "select";
      return builder(
        () => {
          if (mode === "insert") {
            return options.sendInsertError
              ? { data: null, error: options.sendInsertError }
              : { data: { id: "send-1" }, error: null };
          }
          if (mode === "update") return { data: null, error: null };
          return { data: options.existingSend ?? null, error: null };
        },
        () => {
          mode = "insert";
        },
        () => {
          mode = "update";
        }
      );
    },
  };

  return {
    sessionClient: sessionClient as unknown as SupabaseClient,
    adminClient: adminClient as unknown as SupabaseClient,
    calls,
  };
}

function context(): AssistantToolContext {
  return { userId: APPROVER_ID, role: "manager", companyId: COMPANY_ID, companyRole: "admin" };
}

test("approved email send executes once through a confirmed provider response", async () => {
  const { sessionClient, adminClient, calls } = makeClients();
  let fetchCalls = 0;
  const result = await executeApprovedEmailSend(
    sessionClient,
    adminClient,
    context(),
    approvalRow(),
    {
      config: CONFIG,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return jsonResponse({ id: "gmail-message-1" });
      }) as typeof fetch,
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.executed, true);
  assert.equal(result.deliveryState, "accepted");
  assert.equal(fetchCalls, 1);
  assert.equal(calls.inserts.length, 1);
  assert.equal(calls.inserts[0].status, "not_sent");
  const persistence = calls.rpc.find((call) => call.name === "persist_email_send_attempt_result");
  assert.equal(persistence?.args.p_state, "accepted");
  assert.equal(persistence?.args.p_provider_message_id, "gmail-message-1");
  const completion = calls.rpc.find((call) => call.name === "complete_company_approval_execution");
  assert.equal(completion?.args.p_failure_reason, null);
  const executionResult = completion?.args.p_execution_result as Record<string, unknown> | undefined;
  assert.ok(executionResult);
  assert.equal("from" in executionResult, false);
  assert.equal("subject" in executionResult, false);
  assert.equal(executionResult.bodySha256, sha256Text("Hello"));
});

test("an approved email approval past expires_at is never sent", async () => {
  const { sessionClient, adminClient, calls } = makeClients();
  const result = await executeApprovedEmailSend(sessionClient, adminClient, context(), {
    ...approvalRow(),
    expires_at: new Date(Date.now() - 1_000).toISOString(),
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.approvalStatus, "expired");
  assert.equal(result.errorCode, "approval_expired");
  assert.equal(result.executed, false);
  assert.deepEqual(calls.inserts, []);
  assert.equal(
    calls.rpc.some((call) => call.name === "begin_company_approval_execution"),
    false
  );
});

test("pending, rejected, and expired email approvals are never sent", async () => {
  for (const status of ["pending", "rejected", "expired"] as const) {
    const { sessionClient, adminClient, calls } = makeClients();
    const result = await executeApprovedEmailSend(sessionClient, adminClient, context(), {
      ...approvalRow(),
      status,
    });

    assert.equal(result.ok, false);
    assert.equal(result.executed, false);
    assert.deepEqual(calls.inserts, []);
    assert.equal(
      calls.rpc.some((call) => call.name === "begin_company_approval_execution"),
      false
    );
  }
});

test("uncertain provider response is recorded and never retried", async () => {
  const { sessionClient, adminClient, calls } = makeClients();
  let fetchCalls = 0;
  const result = await executeApprovedEmailSend(
    sessionClient,
    adminClient,
    context(),
    approvalRow(),
    {
      config: CONFIG,
      fetchImpl: (async () => {
        fetchCalls += 1;
        throw new Error("network down");
      }) as typeof fetch,
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "email_delivery_uncertain");
  assert.equal(fetchCalls, 1);
  const persistence = calls.rpc.find((call) => call.name === "persist_email_send_attempt_result");
  assert.equal(persistence?.args.p_state, "uncertain");
  const completion = calls.rpc.find((call) => call.name === "complete_company_approval_execution");
  assert.match(String(completion?.args.p_failure_reason ?? ""), /not confirmed/);
});

test("tampered approval details stop execution before the begin RPC", async () => {
  const { sessionClient, adminClient, calls } = makeClients();
  const row = approvalRow();
  row.details = { ...(row.details as Record<string, unknown>), subject: "Changed" };

  const result = await executeApprovedEmailSend(sessionClient, adminClient, context(), row, {
    config: CONFIG,
    fetchImpl: (async () => jsonResponse({ id: "should-not-happen" })) as typeof fetch,
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "invalid_approval_payload");
  assert.equal(calls.rpc.some((call) => call.name === "begin_company_approval_execution"), false);
  assert.equal(calls.inserts.length, 0);
});

test("an existing send record blocks a second delivery", async () => {
  const { sessionClient, adminClient, calls } = makeClients({
    existingSend: { id: "existing-send", status: "accepted", provider_message_id: "gmail-message-1" },
  });
  let fetchCalls = 0;

  const result = await executeApprovedEmailSend(
    sessionClient,
    adminClient,
    context(),
    approvalRow(),
    {
      config: CONFIG,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return jsonResponse({ id: "duplicate" });
      }) as typeof fetch,
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.skipped, true);
  assert.equal(fetchCalls, 0);
  assert.equal(calls.rpc.some((call) => call.name === "begin_company_approval_execution"), false);
});

test("an audit write failure blocks execution before the provider call", async () => {
  const { sessionClient, adminClient, calls } = makeClients({ auditError: { message: "audit unavailable" } });
  let fetchCalls = 0;
  const result = await executeApprovedEmailSend(
    sessionClient,
    adminClient,
    context(),
    approvalRow(),
    {
      config: CONFIG,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return jsonResponse({ id: "should-not-happen" });
      }) as typeof fetch,
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "audit_write_failed");
  assert.equal(fetchCalls, 0);
  assert.equal(calls.rpc.some((call) => call.name === "begin_company_approval_execution"), false);
  assert.equal(calls.inserts.length, 0);
});

test("a failed provider-contact marker prevents any provider call", async () => {
  const { sessionClient, adminClient, calls } = makeClients({
    providerContactError: { message: "marker unavailable" },
  });
  let fetchCalls = 0;
  const result = await executeApprovedEmailSend(
    sessionClient,
    adminClient,
    context(),
    approvalRow(),
    {
      config: CONFIG,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return jsonResponse({ id: "should-not-happen" });
      }) as typeof fetch,
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "provider_contact_marker_failed");
  assert.equal(fetchCalls, 0);
  assert.equal(
    calls.rpc.some((call) => call.name === "mark_email_send_provider_contacted"),
    true
  );
  assert.equal(calls.rpc.some((call) => call.name === "complete_company_approval_execution"), true);
});

test("approved email send reads tokens only through the admin client", async () => {
  const { sessionClient, adminClient, calls } = makeClients();
  const result = await executeApprovedEmailSend(sessionClient, adminClient, context(), approvalRow(), {
    config: CONFIG,
    fetchImpl: (async () => jsonResponse({ id: "gmail-message-1" })) as typeof fetch,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls.sessionTables, []);
});

test("send-record insertion failure is audited before completion", async () => {
  const { sessionClient, adminClient, calls } = makeClients({
    sendInsertError: { message: "insert unavailable" },
  });
  let fetchCalls = 0;
  const result = await executeApprovedEmailSend(
    sessionClient,
    adminClient,
    context(),
    approvalRow(),
    {
      config: CONFIG,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return jsonResponse({ id: "should-not-happen" });
      }) as typeof fetch,
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "email_send_record_failed");
  assert.equal(fetchCalls, 0);
  assert.ok(
    calls.rpc.some(
      (call) => call.name === "record_audit_event" && call.args.p_error_code === "email_send_record_failed"
    )
  );
  const completion = calls.rpc.find((call) => call.name === "complete_company_approval_execution");
  assert.match(String(completion?.args.p_failure_reason ?? ""), /could not be recorded/);
});

test("accepted delivery is not marked complete when persistence fails", async () => {
  const { sessionClient, adminClient, calls } = makeClients({ persistError: { message: "persist unavailable" } });
  let fetchCalls = 0;
  const result = await executeApprovedEmailSend(sessionClient, adminClient, context(), approvalRow(), {
    config: CONFIG,
    fetchImpl: (async () => {
      fetchCalls += 1;
      return jsonResponse({ id: "gmail-message-1" });
    }) as typeof fetch,
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "email_send_record_update_failed");
  assert.equal(result.deliveryState, "accepted");
  assert.equal(result.reconciliationRequired, true);
  assert.equal(result.providerMessageId, "gmail-message-1");
  assert.equal(fetchCalls, 1);
  assert.equal(calls.rpc.some((call) => call.name === "complete_company_approval_execution"), false);
});

test("completion RPC status is verified after provider acceptance", async () => {
  const { sessionClient, adminClient } = makeClients({ completionStatus: "executing" });
  const result = await executeApprovedEmailSend(sessionClient, adminClient, context(), approvalRow(), {
    config: CONFIG,
    fetchImpl: (async () => jsonResponse({ id: "gmail-message-1" })) as typeof fetch,
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "approval_execution_completion_failed");
  assert.equal(result.deliveryState, "accepted");
  assert.match(
    emailExecutionDecisionMessage(result),
    /provider accepted the email, but final verification could not be recorded/
  );
});

test("final audit failure after provider acceptance preserves delivery state", async () => {
  const { sessionClient, adminClient } = makeClients({ auditFailureCall: 2 });
  const result = await executeApprovedEmailSend(sessionClient, adminClient, context(), approvalRow(), {
    config: CONFIG,
    fetchImpl: (async () => jsonResponse({ id: "gmail-message-1" })) as typeof fetch,
  });

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "audit_write_failed");
  assert.equal(result.deliveryState, "accepted");
  assert.match(
    emailExecutionDecisionMessage(result),
    /provider accepted the email, but final verification could not be recorded/
  );
});

test("execution decision messages never claim non-delivery after acceptance or uncertainty", () => {
  assert.equal(
    emailExecutionDecisionMessage({
      ok: false,
      executed: false,
      skipped: false,
      message: "failed",
      deliveryState: "accepted",
    }),
    "Approval approved. The provider accepted the email, but final verification could not be recorded."
  );
  assert.equal(
    emailExecutionDecisionMessage({
      ok: false,
      executed: false,
      skipped: false,
      message: "failed",
      deliveryState: "uncertain",
    }),
    "Approval approved, but delivery could not be confirmed and was not retried."
  );
  assert.equal(
    emailExecutionDecisionMessage({
      ok: false,
      executed: false,
      skipped: false,
      message: "failed",
    }),
    "Approval approved, but the email was not sent."
  );
});

test("email execution uses the secure approval RPCs and auditable result fields", async () => {
  const source = await readFile(new URL("../src/lib/email/execution.ts", import.meta.url), "utf8");
  assert.match(source, /begin_company_approval_execution/);
  assert.match(source, /complete_company_approval_execution/);
  assert.match(source, /toolName: "send_email"/);
  assert.match(source, /email_delivery_uncertain/);
  assert.match(source, /row\.user_id/);
  assert.match(source, /hasActiveCompanyMembership/);
  assert.match(source, /getAuthorizedEmailAccount\(admin/);
  assert.match(source, /mark_email_send_provider_contacted/);
  assert.match(source, /acquireAttempt\(admin, context/);
  assert.match(source, /persistAttempt\(admin, context/);
  assert.match(source, /releaseAttempt\(admin, context/);
  assert.ok(
    source.indexOf("markProviderContacted(admin, context") < source.indexOf("adapter.sendEmail"),
    "provider contact must be recorded before the provider can be called"
  );
  assert.match(source, /status === expectedStatus/);
  assert.match(source, /bodySha256: payload\.bodySha256/);
  assert.doesNotMatch(source, /refreshToken\)/);
  assert.doesNotMatch(source, /console\.log/);
});

test("decision route recovers only already-approved send_email approvals and preserves auth/early-return guards", async () => {
  const source = await readFile(new URL("../src/app/api/approvals/decisions/route.ts", import.meta.url), "utf8");

  assert.match(source, /isSameOriginRequest\(request\)/);
  assert.match(source, /getEmployeeSession\(\)/);
  assert.match(source, /hasPermission\(session\.user\.role, "approvals:review"\)/);
  assert.match(source, /approval_company_id_for_reviewer/);
  assert.match(
    source,
    /const recoverableEmailApproval =\s*approval\.tool_name === "send_email" &&\s*payload\.decision === "approved" &&\s*approval\.status === "approved";/
  );
  assert.match(
    source,
    /if \(\s*decisionResult\.status === "already_decided" &&\s*!\(isAiTaskCreationApproval && payload\.decision === "approved"\) &&\s*!recoverableEmailApproval\s*\)\s*\{\s*return NextResponse\.json\(response\);\s*\}/
  );
});

test("executeApprovedEmailSend never re-executes executed, failed, executing, expired, or rejected approvals", async () => {
  for (const status of ["executed", "failed", "executing", "expired", "rejected"] as const) {
    const { sessionClient, adminClient, calls } = makeClients();
    let fetchCalled = false;
    const outcome = await executeApprovedEmailSend(
      sessionClient,
      adminClient,
      context(),
      { ...approvalRow(), status },
      {
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error("provider should not be called");
        },
      }
    );

    assert.equal(fetchCalled, false, `status ${status} must not call provider`);
    assert.equal(
      calls.rpc.some((call) => call.name === "begin_company_approval_execution"),
      false,
      `status ${status} must not begin execution`
    );
    assert.equal(outcome.executed, false, `status ${status} must not execute`);
  }
});
