import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

async function read(rel: string) {
  return readFile(new URL(`../${rel}`, import.meta.url), "utf8");
}

test("Phase 2.2B.1a migration adds AI ownership validator and reuses AI trigger/helper names", async () => {
  const migration = await read(
    "supabase/migrations/20261203030000_ai_task_creation_approval_ownership_reviewer_validation.sql"
  );

  assert.match(migration, /create or replace function public\.approval_ai_task_creation_ownership_valid\(/);
  assert.match(migration, /p_approval\.tool_name <> 'request_task_creation'/);
  assert.match(migration, /task_id is not null/);
  assert.match(migration, /v_marque_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid/);
  assert.match(migration, /v_workflow\.current_draft_id/);
  assert.match(migration, /v_draft\.submitted_at is null/);
  assert.match(migration, /v_draft\.state <> 'submitted'::public\.assistant_task_draft_state/);
  assert.match(migration, /v_workflow\.state <> 'awaiting_approval'::public\.assistant_workflow_state/);
  assert.match(migration, /snapshot_hash/);
  assert.match(migration, /snapshot_version/);

  // Reuse existing Phase 2.2A function/trigger names; no duplicate trigger name.
  assert.match(migration, /create or replace function public\.protect_ai_task_creation_approval_bindings\(/);
  assert.match(migration, /create or replace trigger approvals_protect_resources/);
  assert.match(migration, /create or replace function public\.user_can_review_ai_task_creation\(/);
  assert.match(migration, /create or replace function public\.user_can_review_ai_task_creation_approval\(/);
});

test("AI ownership path is separate and legacy approval_resources_owned_by remains unchanged", async () => {
  const foundations = await read("supabase/migrations/20261128020000_recover_approval_audit_foundations.sql");
  const migration = await read(
    "supabase/migrations/20261203030000_ai_task_creation_approval_ownership_reviewer_validation.sql"
  );

  assert.match(foundations, /create or replace function public\.approval_resources_owned_by\(p_user_id uuid, p_conversation_id uuid, p_task_id uuid\)/);
  assert.doesNotMatch(migration, /create or replace function public\.approval_resources_owned_by\(p_user_id uuid, p_conversation_id uuid, p_task_id uuid\)/);
  assert.match(migration, /-- Legacy path unchanged for task-status\/email approvals\./);
  assert.match(migration, /if not public\.approval_resources_owned_by\(/);
  assert.match(migration, /if new\.tool_name = 'request_task_creation' or \(tg_op = 'UPDATE' and old\.tool_name = 'request_task_creation'\) then/);
});

test("protect_approval_resources AI branch covers binding fields and blocks tool_name escape", async () => {
  const migration = await read(
    "supabase/migrations/20261203030000_ai_task_creation_approval_ownership_reviewer_validation.sql"
  );

  assert.match(
    migration,
    /before insert or update of user_id, company_id, workflow_id, draft_id, conversation_id, task_id, tool_name[\s\S]*?approvals_protect_resources/
  );
  assert.match(migration, /old\.tool_name = 'request_task_creation'/);
  assert.match(migration, /request_task_creation approval tool_name is immutable/);
  assert.match(migration, /request_task_creation approval binding fields are immutable/);
  assert.match(migration, /request_task_creation approval cannot reference task before execution/);
});

test("AI reviewer helper keeps legacy helper unchanged and enforces auth identity/requester/company/role rules", async () => {
  const legacy = await read("supabase/migrations/20261129000000_secure_cross_employee_approval_authorization.sql");
  const migration = await read(
    "supabase/migrations/20261203030000_ai_task_creation_approval_ownership_reviewer_validation.sql"
  );

  assert.match(legacy, /create or replace function public\.user_can_review_approval\(/);
  assert.doesNotMatch(migration, /create or replace function public\.user_can_review_approval\(/);
  assert.match(migration, /p_owner_user_id <> p_reviewer_user_id/);
  assert.match(migration, /reviewer_profile\.role::text in \('manager', 'admin'\)/);
  assert.match(migration, /reviewer_membership\.company_id = p_company_id/);
  assert.match(migration, /owner_membership\.company_id = p_company_id/);
  assert.match(migration, /if auth\.uid\(\) is not null and p_reviewer_user_id is distinct from auth\.uid\(\) then/);
  assert.match(migration, /grant execute on function public\.user_can_review_ai_task_creation\(uuid, uuid, uuid\)\s+to authenticated, postgres, service_role;/);
});

test("Phase 2.2A protections remain present and no decision/execution RPCs are modified", async () => {
  const migration = await read(
    "supabase/migrations/20261203030000_ai_task_creation_approval_ownership_reviewer_validation.sql"
  );
  const foundations = await read("supabase/migrations/20261128020000_recover_approval_audit_foundations.sql");

  assert.match(foundations, /create trigger approvals_protect_resources before insert or update of user_id, conversation_id, task_id/);
  assert.match(migration, /No decision\/begin\/complete RPC, route, execution, direct task creation, or chatbot changes\./);
  for (const fn of [
    "decide_company_approval",
    "begin_company_approval_execution",
    "complete_company_approval_execution",
  ]) {
    assert.equal(migration.includes(`create or replace function public.${fn}(`), false, `unexpected RPC modification: ${fn}`);
  }
  assert.doesNotMatch(migration, /drop trigger if exists approvals_protect_ai_task_creation_approval_bindings/);
});
