import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { listMyDrafts, readDraftListErrorDiagnostics } from "../src/lib/employee/myDrafts.ts";

function createFakeSupabase() {
  const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
  const dataByTable: Record<string, unknown> = {
    assistant_task_drafts: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        project_id: "22222222-2222-4222-8222-222222222222",
        title: "Draft task",
        assignee_id: "33333333-3333-4333-8333-333333333333",
        state: "draft",
        created_at: "2026-01-02T00:00:00.000Z",
      },
    ],
    assistant_project_creation_drafts: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        name: "Draft project",
        project_code: "PRJ-1",
        state: "prepared",
        created_at: "2026-01-03T00:00:00.000Z",
      },
    ],
    projects: [{ id: "22222222-2222-4222-8222-222222222222", name: "Project One", project_code: "P-1" }],
    employee_profiles: [{ id: "33333333-3333-4333-8333-333333333333", full_name: "Alex Employee" }],
  };

  function builder(table: string) {
    const record = { table, filters: [] as unknown[], inFilters: [] as unknown[], select: "", order: "" };
    const q: any = {
      select(cols: string) { record.select = cols; calls.push({ table, op: "select", args: [cols] }); return q; },
      eq(col: string, value: unknown) { record.filters.push([col, value]); calls.push({ table, op: "eq", args: [col, value] }); return q; },
      order(col: string, opts: unknown) { record.order = col; calls.push({ table, op: "order", args: [col, opts] }); return q; },
      limit(n: number) { calls.push({ table, op: "limit", args: [n] }); return q; },
      in(col: string, values: unknown[]) { record.inFilters.push([col, values]); calls.push({ table, op: "in", args: [col, values] }); return Promise.resolve({ data: dataByTable[table] ?? [], error: null }); },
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

test("listMyDrafts scopes task and project draft reads to the signed-in employee and company", async () => {
  const supabase = createFakeSupabase();
  const result = await listMyDrafts(
    supabase as never,
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  );

  assert.deepEqual(
    supabase.calls.filter((c) => c.op === "eq"),
    [
      { table: "assistant_task_drafts", op: "eq", args: ["company_id", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] },
      { table: "assistant_task_drafts", op: "eq", args: ["requester_user_id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] },
      { table: "assistant_project_creation_drafts", op: "eq", args: ["company_id", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"] },
      { table: "assistant_project_creation_drafts", op: "eq", args: ["requester_user_id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] },
    ]
  );
  assert.equal(result.taskDrafts.length, 1);
  assert.equal(result.taskDrafts[0].title, "Draft task");
  assert.equal(result.taskDrafts[0].projectName, "Project One");
  assert.equal(result.taskDrafts[0].assigneeName, "Alex Employee");
  assert.equal(result.projectDrafts[0].name, "Draft project");
  assert.equal(result.projectDrafts[0].projectCode, "PRJ-1");
});

test("listMyDrafts returns empty results for invalid identity inputs", async () => {
  const supabase = createFakeSupabase();
  const result = await listMyDrafts(supabase as never, "bad", "also-bad");
  assert.deepEqual(result, { taskDrafts: [], projectDrafts: [] });
  assert.deepEqual(supabase.calls, []);
});

test("listMyDrafts preserves original project draft Supabase diagnostics and logs them server-side", async () => {
  const supabase = {
    from(table: string) {
      const q: any = {
        select() { return q; },
        eq() { return q; },
        order() { return q; },
        limit() { return q; },
        in() { return Promise.resolve({ data: [], error: null }); },
        then(resolve: any, reject: any) {
          if (table === "assistant_project_creation_drafts") {
            return Promise.resolve({
              data: null,
              error: { code: "42501", message: "permission denied for table assistant_project_creation_drafts", details: "denied", hint: "check grants" },
            }).then(resolve, reject);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };
      return q;
    },
  };

  const logged: unknown[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };

  try {
    await assert.rejects(
      () => listMyDrafts(supabase as never, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
      (error: unknown) => {
        assert.equal((error as Error).message, "Unable to load project drafts");
        assert.deepEqual(readDraftListErrorDiagnostics(error), {
          code: "42501",
          message: "permission denied for table assistant_project_creation_drafts",
          details: "denied",
          hint: "check grants",
        });
        return true;
      }
    );

    // Simulate route logging path without exposing details to the browser.
    const thrown = await listMyDrafts(supabase as never, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb").catch((e: unknown) => e);
    const diagnostics = readDraftListErrorDiagnostics(thrown);
    console.error("[employee_drafts] list failed", diagnostics);
    const routeLog = logged.find((entry) => Array.isArray(entry) && entry[0] === "[employee_drafts] list failed") as unknown[] | undefined;
    assert.deepEqual(routeLog?.[1], {
      code: "42501",
      message: "permission denied for table assistant_project_creation_drafts",
      details: "denied",
      hint: "check grants",
    });
    assert.doesNotMatch(JSON.stringify(routeLog), /aaaaaaaa-aaaa|bbbbbbbb-bbbb|supabase|token|cookie/i);
  } finally {
    console.error = originalError;
  }
});

test("listMyDrafts preserves original task draft Supabase diagnostics and logs them server-side", async () => {
  const supabase = {
    from(table: string) {
      const q: any = {
        select() { return q; },
        eq() { return q; },
        order() { return q; },
        limit() { return q; },
        in() { return Promise.resolve({ data: [], error: null }); },
        then(resolve: any, reject: any) {
          if (table === "assistant_task_drafts") {
            return Promise.resolve({
              data: null,
              error: { code: "PGRST301", message: "JWT role missing", details: null, hint: "authenticate" },
            }).then(resolve, reject);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };
      return q;
    },
  };

  await assert.rejects(
    () => listMyDrafts(supabase as never, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
    (error: unknown) => {
      assert.equal((error as Error).message, "Unable to load task drafts");
      assert.deepEqual(readDraftListErrorDiagnostics(error), {
        code: "PGRST301",
        message: "JWT role missing",
        details: null,
        hint: "authenticate",
      });
      return true;
    }
  );
});

test("drafts API route requires session and active company membership and does not use service-role access", async () => {
  const route = await readFile(new URL("../src/app/api/employee/drafts/route.ts", import.meta.url), "utf8");

  assert.match(route, /getEmployeeSession\(\)/);
  assert.match(route, /Employee authentication is required/);
  assert.match(route, /getActiveCompanyId\(supabase, session\.user\.id\)/);
  assert.match(route, /Active company membership is required/);
  assert.match(route, /listMyDrafts\(supabase, session\.user\.id, companyId\)/);
  assert.match(route, /"Cache-Control": "no-store"/);
  assert.doesNotMatch(route, /createAdminClient|service_role|SUPABASE_SERVICE_ROLE_KEY/);
});

test("drafts page and navigation expose My Drafts in the employee workspace", async () => {
  const page = await readFile(new URL("../src/app/(employee)/drafts/page.tsx", import.meta.url), "utf8");
  const nav = await readFile(new URL("../src/lib/employee/navigation.ts", import.meta.url), "utf8");
  const workspace = await readFile(new URL("../src/components/employee/DraftsWorkspace.tsx", import.meta.url), "utf8");

  assert.match(page, /requireEmployee\(\)/);
  assert.match(page, /My drafts/);
  assert.match(nav, /href: "\/drafts"/);
  assert.match(nav, /label: "My Drafts"/);
  assert.match(workspace, /Loading task drafts/);
  assert.match(workspace, /No task drafts yet/);
  assert.match(workspace, /Could not load drafts/);
  assert.match(workspace, /No project drafts yet/);
});

test("project draft migration grants requester-only authenticated select access", async () => {
  const migration = await readFile(
    new URL("../supabase/migrations/20261209000000_project_creation_draft_select_rls.sql", import.meta.url),
    "utf8"
  );

  assert.match(migration, /grant select on table public\.assistant_project_creation_drafts to authenticated;/);
  assert.match(migration, /create policy assistant_project_creation_drafts_select_requester/);
  assert.match(migration, /for select/);
  assert.match(migration, /requester_user_id = auth\.uid\(\)/);
  assert.match(migration, /public\.user_has_active_company_membership\(company_id, auth\.uid\(\)\)/);
  assert.doesNotMatch(migration, /\bfor insert\b|\bfor update\b|\bfor delete\b|to service_role|user_can_review/);
});
