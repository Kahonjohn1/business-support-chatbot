import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

async function readMigration(path: string) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

const migrationPath =
  "supabase/migrations/20261203050000_ai_task_creation_workflow_draft_management.sql";
const approvalGuardPath =
  "supabase/migrations/20261203020000_ai_task_creation_schema_final_security_corrections.sql";

test("workflow and draft RPCs are SECURITY DEFINER with empty search paths and postgres ownership", async () => {
  const migration = await readMigration(migrationPath);

  for (const functionName of [
    "create_ai_task_creation_workflow",
    "save_ai_task_creation_draft",
  ]) {
    const definition = new RegExp(
      `create or replace function public\\.${functionName}\\([\\s\\S]*?security definer[\\s\\S]*?set search_path = ''`,
      "i"
    );
    const ownership = new RegExp(
      `alter function public\\.${functionName}\\([\\s\\S]*?owner to postgres`,
      "i"
    );
    assert.match(migration, definition, functionName);
    assert.match(migration, ownership, functionName);
  }

  assert.match(
    migration,
    /grant execute on function public\.create_ai_task_creation_workflow\(\) to authenticated;/i
  );
  assert.match(
    migration,
    /grant execute on function public\.save_ai_task_creation_draft\(uuid, uuid, text, uuid, text, text, date\)\s+to authenticated;/i
  );
  assert.doesNotMatch(migration, /grant execute[^;]*\bto\s+(?:public|anon|service_role)\b/i);
});

test("RPC identity and company scope come from the authenticated Marque membership", async () => {
  const migration = await readMigration(migrationPath);

  assert.equal((migration.match(/auth\.uid\(\)/g) ?? []).length, 2);
  assert.match(migration, /join public\.employee_profiles ep on ep\.id = cm\.user_id/);
  assert.match(migration, /cm\.company_id = '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid/);
  assert.match(migration, /cm\.status = 'active'/);
  assert.match(migration, /ep\.status = 'active'/);
  assert.match(migration, /v_employee_role not in \('viewer', 'staff', 'manager', 'admin'\)/);
  assert.doesNotMatch(migration, /p_(user|requester|company|reviewer)_id/i);
});

test("draft validation preserves project and task-assignment restrictions", async () => {
  const migration = await readMigration(migrationPath);

  assert.match(migration, /public\.is_marque_project\(p\.id\)/);
  assert.match(migration, /v_project_status is distinct from 'active'/);
  assert.match(migration, /public\.is_active_marque_employee\(p_assignee_id\)/);
  assert.match(migration, /public\.can_assign_task_to\(p_assignee_id\)/);
  assert.match(migration, /elsif not public\.can_assign_task_to/);
  assert.match(migration, /task title must be between 3 and 160/);
  assert.match(migration, /task description must be 2000 characters or fewer/);
  assert.match(migration, /p_priority not in \('low', 'medium', 'high'\)/);
  assert.doesNotMatch(migration, /insert into public\.tasks/i);
});

test("draft snapshots are server-built, SHA-256 verified, versioned and row-locked", async () => {
  const migration = await readMigration(migrationPath);

  assert.match(migration, /create extension if not exists pgcrypto with schema extensions/i);
  assert.match(migration, /to_regprocedure\('extensions\.digest\(bytea,text\)'\) is null/i);
  assert.match(migration, /extensions\.digest\([\s\S]*?'sha256'/i);
  assert.match(migration, /pg_catalog\.convert_to\(v_snapshot::text, 'UTF8'\)/);
  assert.match(migration, /v_draft\.snapshot_hash is distinct from pg_catalog\.encode/);
  assert.match(migration, /v_draft\.canonical_snapshot is distinct from pg_catalog\.jsonb_build_object/);
  assert.match(migration, /v_snapshot_version := v_draft\.snapshot_version \+ 1/);
  assert.match(migration, /from public\.assistant_workflows w[\s\S]*?for update/i);
  assert.match(migration, /from public\.assistant_task_drafts d[\s\S]*?for update/i);
  assert.match(migration, /'draftId', v_draft_id/);
  assert.match(migration, /'requesterUserId', v_user_id/);
  assert.match(migration, /'snapshotVersion', v_snapshot_version/);
});

test("workflow/draft writes remain RPC-only and cannot create approvals or tasks", async () => {
  const migration = await readMigration(migrationPath);

  assert.match(
    migration,
    /revoke insert, update on public\.assistant_workflows from authenticated;/i
  );
  assert.match(
    migration,
    /revoke insert, update on public\.assistant_task_drafts from authenticated;/i
  );
  assert.doesNotMatch(migration, /grant\s+(?:insert|update|all)[^;]*assistant_(?:workflows|task_drafts)[^;]*authenticated/i);
  assert.doesNotMatch(migration, /insert into public\.approvals/i);
  assert.doesNotMatch(migration, /insert into public\.tasks/i);
  assert.doesNotMatch(migration, /set_config\s*\(|request\.jwt\.claim|current_setting/i);
  assert.doesNotMatch(migration, /awaiting_approval|executed_task_id\s*=/i);
});

test("direct authenticated AI approval inserts remain blocked while trusted RPC inserts are permitted", async () => {
  const migration = await readMigration(approvalGuardPath);

  assert.match(
    migration,
    /and tool_name <> 'request_task_creation'/
  );
  assert.match(
    migration,
    /security invoker[\s\S]*?v_invoker_role text := current_user::text/
  );
  assert.match(
    migration,
    /if new\.tool_name = 'request_task_creation'[\s\S]*?v_invoker_role not in \('postgres', 'service_role'\)/
  );
  assert.match(
    migration,
    /request_task_creation approvals must be submitted through a trusted server flow/
  );
  assert.doesNotMatch(migration, /request\.jwt\.claim\.role/);
});
