import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

const migrationPath = "supabase/migrations/20261204000000_employee_notifications.sql";

async function readMigration() {
  return readFile(new URL(`../${migrationPath}`, import.meta.url), "utf8");
}

test("the RLS membership helper is caller-scoped and executable by authenticated users", async () => {
  const membershipMigration = await readFile(
    new URL(
      "../supabase/migrations/20261128020000_recover_approval_audit_foundations.sql",
      import.meta.url
    ),
    "utf8"
  );

  assert.match(
    membershipMigration,
    /function public\.has_active_company_membership\(p_company_id uuid\)[\s\S]*?user_has_active_company_membership\(p_company_id, auth\.uid\(\)\)/i
  );
  assert.match(
    membershipMigration,
    /grant execute on function public\.has_active_company_membership\(uuid\) to authenticated, postgres/i
  );
});

test("notifications are company-scoped, deduplicated and readable only by their active recipient", async () => {
  const migration = await readMigration();

  assert.match(migration, /create table public\.employee_notifications/i);
  assert.match(migration, /company_id uuid not null references public\.companies/i);
  assert.match(migration, /recipient_user_id uuid not null references auth\.users/i);
  assert.match(migration, /resource_type is not null[\s\S]*?resource_id is not null/i);
  assert.match(
    migration,
    /unique \(company_id, recipient_user_id, dedupe_key\)/i
  );
  assert.match(migration, /alter table public\.employee_notifications enable row level security/i);
  assert.match(
    migration,
    /recipient_user_id = \(select auth\.uid\(\)\)[\s\S]*?has_active_company_membership\(company_id\)/i
  );
  assert.match(migration, /grant select on table public\.employee_notifications to authenticated/i);
  assert.match(
    migration,
    /revoke all on table public\.employee_notifications\s+from public, anon, authenticated, service_role/i
  );
  assert.doesNotMatch(migration, /grant (insert|update|all).*employee_notifications/i);
  assert.match(migration, /where read_at is null/i);
});

test("mark-as-read RPC derives the caller and cannot update another recipient's row", async () => {
  const migration = await readMigration();

  assert.match(
    migration,
    /function public\.mark_employee_notification_read\(p_notification_id uuid\)[\s\S]*?security definer[\s\S]*?set search_path = ''/i
  );
  assert.match(migration, /v_user_id uuid := auth\.uid\(\)/i);
  assert.match(migration, /n\.recipient_user_id = v_user_id/i);
  assert.match(migration, /user_has_active_company_membership\(n\.company_id, v_user_id\)/i);
  assert.match(
    migration,
    /grant execute on function public\.mark_employee_notification_read\(uuid\)\s+to authenticated, postgres/i
  );
  assert.doesNotMatch(
    migration,
    /grant update on table public\.employee_notifications/i
  );
});

test("pending requests notify only eligible same-company reviewers other than the requester", async () => {
  const migration = await readMigration();

  assert.match(
    migration,
    /new\.tool_name is distinct from 'request_task_creation'[\s\S]*?new\.status::text <> 'pending'/i
  );
  assert.match(migration, /join public\.employee_profiles ep on ep\.id = cm\.user_id/i);
  assert.match(migration, /cm\.company_id = new\.company_id/i);
  assert.match(migration, /cm\.status = 'active'/i);
  assert.match(migration, /ep\.status = 'active'/i);
  assert.match(migration, /ep\.role::text in \('manager', 'admin'\)/i);
  assert.match(migration, /cm\.user_id <> new\.user_id/i);
  assert.match(migration, /public\.user_can_review_ai_task_creation\(/i);
  assert.match(migration, /on conflict \(company_id, recipient_user_id, dedupe_key\) do nothing/i);
});

test("only successful AI approval transitions notify requesters and task recipients", async () => {
  const migration = await readMigration();

  assert.match(
    migration,
    /old\.status::text = 'pending'[\s\S]*?new\.status::text in \('approved', 'rejected'\)/i
  );
  assert.match(migration, /'ai_task_approved'/i);
  assert.match(migration, /'ai_task_rejected'/i);
  assert.match(
    migration,
    /old\.status::text = 'executing'[\s\S]*?new\.status::text = 'executed'[\s\S]*?new\.task_id is not null/i
  );
  assert.match(migration, /d\.executed_task_id = new\.task_id/i);
  assert.match(migration, /w\.executed_task_id = new\.task_id/i);
  assert.match(migration, /select new\.user_id as user_id\s+union\s+select v_assignee_id/i);
  assert.doesNotMatch(migration, /new\.status::text = 'failed'/i);
  assert.match(
    migration,
    /after update of status, task_id on public\.approvals/i
  );
  assert.match(migration, /after insert on public\.approvals/i);
});
