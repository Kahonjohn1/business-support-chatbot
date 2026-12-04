import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

const migrationPath =
  "supabase/migrations/20261203070000_ai_task_creation_execution_rpc.sql";

async function readMigration() {
  return readFile(new URL(`../${migrationPath}`, import.meta.url), "utf8");
}

test("execution RPC is a narrowly granted SECURITY DEFINER function using authenticated identity", async () => {
  const migration = await readMigration();

  assert.match(
    migration,
    /create or replace function public\.execute_approved_ai_task_creation\([\s\S]*?security definer[\s\S]*?set search_path = ''/i
  );
  assert.match(migration, /v_executor_id uuid := auth\.uid\(\)/i);
  assert.match(migration, /join public\.employee_profiles ep on ep\.id = cm\.user_id/i);
  assert.match(migration, /v_executor_role not in \('manager', 'admin'\)/i);
  assert.match(
    migration,
    /grant execute on function public\.execute_approved_ai_task_creation\(uuid\)\s+to authenticated;/i
  );
  assert.doesNotMatch(migration, /create policy|drop policy|enable row level security/i);
});

test("execution locks and rejects duplicate, expired, rejected, and unapproved requests", async () => {
  const migration = await readMigration();

  assert.match(migration, /pg_advisory_xact_lock\([\s\S]*?p_approval_id::text/i);
  assert.match(migration, /from public\.approvals a[\s\S]*?for update/i);
  assert.match(migration, /from public\.assistant_workflows w[\s\S]*?for update/i);
  assert.match(migration, /from public\.assistant_task_drafts d[\s\S]*?for update/i);
  assert.match(migration, /v_approval\.status = 'executed'::public\.approval_status/);
  assert.match(migration, /'status', 'already_executed'/);
  assert.match(migration, /v_approval\.status = 'rejected'::public\.approval_status/);
  assert.match(migration, /'status', 'rejected'/);
  assert.match(migration, /v_approval\.status = 'expired'::public\.approval_status/);
  assert.match(migration, /now\(\) >= v_approval\.expires_at/);
  assert.match(migration, /'status', 'expired'/);
  assert.match(migration, /'status', 'not_approved'/);
});

test("execution revalidates approval ownership, company, project, requester, and assignee", async () => {
  const migration = await readMigration();

  assert.match(migration, /approval_ai_task_creation_ownership_valid\(v_approval\)/);
  assert.match(migration, /v_approval\.company_id is distinct from v_executor_company_id/);
  assert.match(migration, /user_can_review_ai_task_creation_approval\(v_approval\.id, v_executor_id\)/);
  assert.match(migration, /v_approval\.user_id = v_executor_id/);
  assert.match(migration, /join public\.company_memberships cm on cm\.user_id = ep\.id/);
  assert.match(migration, /v_requester_role not in \('staff', 'manager', 'admin'\)/);
  assert.match(migration, /public\.is_marque_project\(p\.id\)/);
  assert.match(migration, /v_workflow\.selected_project_id is distinct from v_draft\.project_id/);
  assert.match(migration, /public\.is_active_marque_employee\(v_draft\.assignee_id\)/);
  assert.match(
    migration,
    /v_draft\.assignee_id <> v_approval\.user_id[\s\S]*?not public\.is_marque_manager_admin\(v_approval\.user_id\)/
  );
});

test("task creation and all workflow links share the guarded transaction and audit outcome", async () => {
  const migration = await readMigration();

  assert.match(migration, /update public\.assistant_task_drafts[\s\S]*?state = 'executing'/);
  assert.match(migration, /update public\.assistant_workflows[\s\S]*?state = 'executing'/);
  assert.match(migration, /update public\.approvals[\s\S]*?status = 'executing'/);
  assert.match(migration, /begin\s+if v_failure_code is not null then[\s\S]*?insert into public\.tasks/i);
  assert.match(migration, /returning \* into v_task/i);
  assert.match(migration, /v_task\.project_id is distinct from v_draft\.project_id/);
  assert.match(migration, /v_task\.task_code is distinct from v_task_code/);
  assert.match(migration, /v_task\.created_by is distinct from v_executor_id/);
  assert.match(migration, /set state = 'executed'::public\.assistant_task_draft_state/i);
  assert.match(migration, /set state = 'executed'::public\.assistant_workflow_state/i);
  assert.match(migration, /set status = 'executed'::public\.approval_status/i);
  assert.match(migration, /public\.record_audit_event\(/i);
  assert.match(migration, /exception\s+when others then/i);
  assert.match(migration, /set status = 'failed'::public\.approval_status/i);
  assert.match(migration, /'taskCreated', false/i);
});

test("execution validates the exact draft priority set before casting and inserting a task", async () => {
  const migration = await readMigration();

  const validationIndex = migration.search(
    /if v_draft\.priority is null\s+or v_draft\.priority not in \('low', 'medium', 'high'\)\s+then\s+v_failure_code := 'invalid_task_priority';\s+end if;/i
  );
  assert.notEqual(validationIndex, -1);

  const failureGuard = migration.indexOf(
    "raise exception 'approved task failed execution validation';"
  );
  const taskInsert = migration.indexOf("insert into public.tasks");
  assert.ok(validationIndex < failureGuard);
  assert.ok(failureGuard < taskInsert);

  assert.match(migration, /'The approved task priority is invalid\.'/);
  assert.match(migration, /v_draft\.priority::public\.task_priority/);
  assert.match(migration, /'taskCreated', false/i);
});
