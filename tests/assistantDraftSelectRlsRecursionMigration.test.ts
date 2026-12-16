import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

async function read(rel: string) {
  return readFile(new URL(`../${rel}`, import.meta.url), "utf8");
}

test("workflow/draft SELECT recursion fix migration exists as the next additive migration", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  assert.match(migration, /Fix mutual RLS recursion \(PostgreSQL 42P17\)/);
  assert.match(migration, /assistant_workflows_select_requester_or_reviewer/);
  assert.match(migration, /assistant_task_drafts_select_requester_or_reviewer/);
  assert.match(migration, /No SQL executed\/applied by this change\./);
});

test("recursion fix uses narrowly scoped SECURITY DEFINER helpers with row_security off and no writes", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  for (const fn of [
    "assistant_workflow_reviewer_select_allowed",
    "assistant_task_draft_reviewer_select_allowed",
  ]) {
    assert.match(migration, new RegExp(`create or replace function public\\.${fn}\\(`));
    assert.match(migration, /security definer/);
    assert.match(migration, /set search_path = ''/);
    assert.match(migration, /set row_security = off/);
  }

  // Read-only helpers only (ignore comments).
  const sqlOnly = migration.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(sqlOnly, /\b(insert|update|delete|truncate|alter|drop table|grant\s+all)\b/i);
  // Policy recreation uses DROP POLICY/CREATE POLICY only (expected DDL).
  assert.match(migration, /drop policy if exists assistant_workflows_select_requester_or_reviewer/);
  assert.match(migration, /drop policy if exists assistant_task_drafts_select_requester_or_reviewer/);
});

test("helper privileges are narrowly scoped (authenticated execute only)", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  for (const fn of [
    "assistant_workflow_reviewer_select_allowed",
    "assistant_task_draft_reviewer_select_allowed",
  ]) {
    assert.match(
      migration,
      new RegExp(
        `revoke all on function public\\.${fn}\\(uuid, uuid, uuid, uuid, uuid\\)\\s+from public, anon, authenticated, service_role;`
      )
    );
    assert.match(
      migration,
      new RegExp(
        `grant execute on function public\\.${fn}\\(uuid, uuid, uuid, uuid, uuid\\)\\s+to authenticated;`
      )
    );
  }

  // No broad grants.
  assert.doesNotMatch(migration, /grant execute[\s\S]*?to\s+anon/);
  assert.doesNotMatch(migration, /grant execute[\s\S]*?to\s+public/);
});

test("requester SELECT access remains self-only and active same-company membership is mandatory", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  // Both recreated policies keep outer active-membership gate and requester self-check.
  const policyBlocks = migration.match(/create policy[\s\S]*?;\n/g) ?? [];
  const selectPolicies = policyBlocks.filter((b) => b.includes("for select"));
  assert.equal(selectPolicies.length, 2, "expected exactly two recreated SELECT policies");

  for (const block of selectPolicies) {
    assert.match(block, /public\.user_has_active_company_membership\(company_id, auth\.uid\(\)\)/);
    assert.match(block, /requester_user_id = auth\.uid\(\)/);
  }
});

test("reviewer authorization remains based on existing AI task-creation reviewer check and approval binding", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  // Existing reviewer check preserved.
  assert.match(
    migration,
    /public\.user_can_review_ai_task_creation\(a\.company_id, a\.user_id, p_reviewer_user_id\)/
  );
  assert.doesNotMatch(migration, /user_can_review_approval\(/);
  // Reviewer identity cannot be spoofed when helper is called directly.
  assert.match(migration, /p_reviewer_user_id = auth\.uid\(\)/);

  // Request-task-creation binding and status gate preserved.
  for (const required of [
    "a.tool_name = 'request_task_creation'",
    "a.status in ('pending', 'approved', 'executing', 'executed')",
    "d.submitted_at is not null",
    "w.current_draft_id = p_draft_id",
    "a.draft_id = p_current_draft_id",
  ]) {
    assert.match(migration, new RegExp(required.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }

  // Company/requester/workflow/draft binding preserved in both helpers.
  assert.match(migration, /a\.company_id = p_company_id/);
  assert.match(migration, /a\.company_id = d\.company_id/);
  assert.match(migration, /a\.company_id = w\.company_id/);
  assert.match(migration, /a\.user_id = p_requester_user_id/);
  assert.match(migration, /a\.user_id = d\.requester_user_id/);
  assert.match(migration, /a\.user_id = w\.requester_user_id/);
  assert.match(migration, /d\.workflow_id = p_workflow_id/);
  assert.match(migration, /w\.id = p_workflow_id/);
});

test("task draft helper checks submitted draft and current-draft binding (no non-submitted reviewer leakage)", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  // The draft helper must enforce submitted/current-draft constraints itself because
  // it runs as SECURITY DEFINER and is the reviewer-branch gate.
  const draftFnStart = migration.indexOf("create or replace function public.assistant_task_draft_reviewer_select_allowed");
  const draftFnEnd = migration.indexOf("comment on function public.assistant_task_draft_reviewer_select_allowed");
  assert.ok(draftFnStart >= 0 && draftFnEnd > draftFnStart);
  const draftFn = migration.slice(draftFnStart, draftFnEnd);

  assert.match(draftFn, /w\.current_draft_id = p_draft_id/);
  assert.match(draftFn, /d\.submitted_at is not null/);
  assert.match(draftFn, /a\.draft_id = p_draft_id/);
  assert.match(draftFn, /a\.workflow_id = p_workflow_id/);
});

test("workflow helper checks submitted current draft binding (no unrelated/non-current draft leakage)", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  const wfFnStart = migration.indexOf("create or replace function public.assistant_workflow_reviewer_select_allowed");
  const wfFnEnd = migration.indexOf("comment on function public.assistant_workflow_reviewer_select_allowed");
  assert.ok(wfFnStart >= 0 && wfFnEnd > wfFnStart);
  const wfFn = migration.slice(wfFnStart, wfFnEnd);

  assert.match(wfFn, /a\.draft_id = p_current_draft_id/);
  assert.match(wfFn, /d\.submitted_at is not null/);
  assert.match(wfFn, /d\.workflow_id = p_workflow_id/);
  assert.match(wfFn, /a\.workflow_id = p_workflow_id/);
});

test("INSERT/UPDATE policies and unrelated approval/execution surfaces are not modified", async () => {
  const migration = await read(
    "supabase/migrations/20261210000000_fix_assistant_workflow_draft_select_rls_recursion.sql"
  );

  // Only the two SELECT policies are recreated.
  assert.doesNotMatch(migration, /assistant_task_drafts_insert_/);
  assert.doesNotMatch(migration, /assistant_task_drafts_update_/);
  assert.doesNotMatch(migration, /assistant_workflows_insert_/);
  assert.doesNotMatch(migration, /assistant_workflows_update_/);

  for (const forbidden of [
    "protect_approval_resources",
    "decide_company_approval",
    "begin_company_approval_execution",
    "complete_company_approval_execution",
    "approval_ai_task_creation_ownership_valid",
    "protect_ai_task_creation_approval_bindings",
    "create policy assistant_task_drafts_insert",
    "create policy assistant_task_drafts_update",
    "create policy assistant_workflows_insert",
    "create policy assistant_workflows_update",
  ]) {
    assert.equal(migration.includes(forbidden), false, `unexpected change surface: ${forbidden}`);
  }
});
