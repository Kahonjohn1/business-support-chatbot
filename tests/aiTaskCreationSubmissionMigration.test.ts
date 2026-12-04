import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

const migrationPath =
  "supabase/migrations/20261203060000_ai_task_creation_submission_rpc.sql";

async function readMigration() {
  return readFile(new URL(`../${migrationPath}`, import.meta.url), "utf8");
}

test("AI task submission RPC derives identity and permits only staff, managers, and admins", async () => {
  const migration = await readMigration();

  assert.match(
    migration,
    /create or replace function public\.submit_ai_task_creation_request\([\s\S]*?security definer[\s\S]*?set search_path = ''/i
  );
  assert.match(migration, /v_user_id uuid := auth\.uid\(\)/i);
  assert.match(migration, /join public\.employee_profiles ep on ep\.id = cm\.user_id/i);
  assert.match(migration, /cm\.company_id = '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid/i);
  assert.match(migration, /v_employee_role not in \('staff', 'manager', 'admin'\)/i);
  assert.doesNotMatch(
    migration.slice(0, migration.indexOf("returns jsonb")),
    /p_(user|requester|company|role)_id/i
  );
  assert.match(
    migration,
    /grant execute on function public\.submit_ai_task_creation_request\(uuid, uuid, text, integer\)\s+to authenticated;/i
  );
});

test("submission locks and validates the owned canonical draft before making it reviewable", async () => {
  const migration = await readMigration();

  assert.match(migration, /pg_advisory_xact_lock\([\s\S]*?p_draft_id::text/i);
  assert.match(migration, /from public\.assistant_workflows w[\s\S]*?for update/i);
  assert.match(migration, /from public\.assistant_task_drafts d[\s\S]*?for update/i);
  assert.match(migration, /v_draft\.canonical_snapshot is distinct from v_expected_snapshot/i);
  assert.match(migration, /extensions\.digest\([\s\S]*?'sha256'/i);
  assert.match(migration, /p_expected_snapshot_hash/i);
  assert.match(migration, /public\.is_marque_project\(p\.id\)/i);
  assert.match(migration, /public\.can_assign_task_to\(v_draft\.assignee_id\)/i);
  assert.match(migration, /state = 'submitted'::public\.assistant_task_draft_state/i);
  assert.match(migration, /state = 'awaiting_approval'::public\.assistant_workflow_state/i);
});

test("submission creates a pending expiring approval with audit and idempotent replay, never a task", async () => {
  const migration = await readMigration();

  assert.match(migration, /'request_task_creation'/i);
  assert.match(migration, /'pending'::public\.approval_status/i);
  assert.match(migration, /v_now \+ interval '24 hours'/i);
  assert.match(migration, /'already_submitted'/i);
  assert.match(migration, /public\.record_audit_event\(/i);
  assert.match(migration, /if v_audit_id is null then/i);
  assert.doesNotMatch(migration, /insert into public\.tasks/i);
});
