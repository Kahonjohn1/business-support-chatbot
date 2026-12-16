import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { listMyRequests } from "../src/lib/employee/myRequests.ts";

function createFakeSupabase() {
  const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
  const dataByTable: Record<string, unknown> = {
    approvals: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        approval_ref: "appr_ai_task_1",
        tool_name: "request_task_creation",
        summary: "Create a task",
        status: "executed",
        created_at: "2026-01-02T00:00:00.000Z",
        expires_at: "2026-01-03T00:00:00.000Z",
        decision_by: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        decision_by_user_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        decision_at: "2026-01-02T12:00:00.000Z",
        execution_started_at: "2026-01-02T12:01:00.000Z",
        execution_completed_at: "2026-01-02T12:02:00.000Z",
        execution_result: { taskCode: "TASK-12345678" },
        failure_reason: null,
        task_id: "22222222-2222-4222-8222-222222222222",
      },
    ],
    employee_profiles: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", full_name: "Dana Reviewer" }],
    profiles: [],
  };

  function builder(table: string) {
    const q: any = {
      select(cols: string) { calls.push({ table, op: "select", args: [cols] }); return q; },
      eq(col: string, value: unknown) { calls.push({ table, op: "eq", args: [col, value] }); return q; },
      or(filter: string) { calls.push({ table, op: "or", args: [filter] }); return q; },
      order(col: string, opts: unknown) { calls.push({ table, op: "order", args: [col, opts] }); return q; },
      limit(n: number) { calls.push({ table, op: "limit", args: [n] }); return q; },
      in(col: string, values: unknown[]) { calls.push({ table, op: "in", args: [col, values] }); return Promise.resolve({ data: dataByTable[table] ?? [], error: null }); },
      then(resolve: any, reject: any) {
        return Promise.resolve({ data: dataByTable[table] ?? [], error: null }).then(resolve, reject);
      },
    };
    return q;
  }

  return {
    calls,
    from(table: string) { calls.push({ table, op: "from", args: [table] }); return builder(table); },
  };
}

test("listMyRequests filters approvals to the requester and derived company", async () => {
  const supabase = createFakeSupabase();
  const result = await listMyRequests(
    supabase as never,
    "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
  );

  assert.deepEqual(
    supabase.calls.filter((call) => call.table === "approvals"),
    [
      { table: "approvals", op: "from", args: ["approvals"] },
      { table: "approvals", op: "select", args: ["id, approval_ref, tool_name, summary, status, created_at, expires_at, decision_by, decision_by_user_id, decision_at, execution_started_at, execution_completed_at, execution_result, failure_reason, task_id"] },
      { table: "approvals", op: "eq", args: ["user_id", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] },
      { table: "approvals", op: "or", args: ["company_id.eq.cccccccc-cccc-4ccc-8ccc-cccccccccccc,company_id.is.null"] },
      { table: "approvals", op: "order", args: ["created_at", { ascending: false }] },
      { table: "approvals", op: "limit", args: [100] },
    ]
  );
  assert.equal(result.requests.length, 1);
  assert.equal(result.requests[0].requestType, "Request Task Creation");
  assert.equal(result.requests[0].approvalStatus, "executed");
  assert.equal(result.requests[0].decisionBy, "Dana Reviewer");
  assert.equal(result.requests[0].executionStatusLabel, "Execution completed");
  assert.match(result.requests[0].resultDetails ?? "", /TASK-12345678/);
});

test("listMyRequests returns empty results for invalid identity inputs", async () => {
  const supabase = createFakeSupabase();
  const result = await listMyRequests(supabase as never, "bad-user", "bad-company");
  assert.deepEqual(result, { requests: [] });
  assert.deepEqual(supabase.calls, []);
});

test("requests API requires session and active company membership and does not use service-role access", async () => {
  const route = await readFile(new URL("../src/app/api/employee/requests/route.ts", import.meta.url), "utf8");

  assert.match(route, /getEmployeeSession\(\)/);
  assert.match(route, /Employee authentication is required/);
  assert.match(route, /getActiveCompanyId\(supabase, session\.user\.id\)/);
  assert.match(route, /Active company membership is required/);
  assert.match(route, /listMyRequests\(supabase, session\.user\.id, companyId\)/);
  assert.match(route, /"Cache-Control": "no-store"/);
  assert.doesNotMatch(route, /createAdminClient|service_role|SUPABASE_SERVICE_ROLE_KEY/);
});

test("requester scoping cannot be widened to reviewers or other employees", async () => {
  const source = await readFile(new URL("../src/lib/employee/myRequests.ts", import.meta.url), "utf8");

  assert.match(source, /\.eq\("user_id", userId\)/);
  assert.match(source, /\.or\(`company_id\.eq\.\$\{companyId\},company_id\.is\.null`\)/);
  assert.doesNotMatch(source, /createAdminClient|service_role|SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(source, /user_can_review_approval|requested_by_user_id/);
});

test("requests page and navigation expose My Requests in the employee workspace", async () => {
  const page = await readFile(new URL("../src/app/(employee)/requests/page.tsx", import.meta.url), "utf8");
  const nav = await readFile(new URL("../src/lib/employee/navigation.ts", import.meta.url), "utf8");
  const workspace = await readFile(new URL("../src/components/employee/RequestsWorkspace.tsx", import.meta.url), "utf8");

  assert.match(page, /requireEmployee\(\)/);
  assert.match(page, /My requests & results/);
  assert.match(nav, /href: "\/requests"/);
  assert.match(nav, /label: "My Requests"/);
  assert.match(workspace, /Loading submitted requests/);
  assert.match(workspace, /No requests yet/);
  assert.match(workspace, /Could not load requests/);
  assert.match(workspace, /Reviewer decision/);
  assert.match(workspace, /Execution status/);
});
