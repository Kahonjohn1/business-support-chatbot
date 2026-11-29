import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

const migrationUrl = new URL(
  "../supabase/migrations/20261129000000_secure_cross_employee_approval_authorization.sql",
  import.meta.url
);

async function migrationSql(): Promise<string> {
  return readFile(migrationUrl, "utf8");
}

test("cross-employee approval migration adds company-scoped reviewer helper", async () => {
  const migration = await migrationSql();

  assert.match(migration, /create or replace function public\.user_can_review_approval\(/);
  assert.match(migration, /p_owner_user_id <> p_reviewer_user_id/);
  assert.match(migration, /reviewer_profile\.role::text in \('manager', 'admin'\)/);
  assert.doesNotMatch(migration, /reviewer_membership\.role::text in/);
  assert.match(migration, /reviewer_membership\.company_id = owner_membership\.company_id/);
  assert.match(migration, /owner_membership\.status = 'active'/);
  assert.match(migration, /reviewer_membership\.status = 'active'/);
  assert.match(migration, /reviewer_profile\.status = 'active'/);
});

test("cross-employee approval migration resolves audit company from the approval owner", async () => {
  const migration = await migrationSql();

  assert.match(migration, /create or replace function public\.approval_company_id_for_reviewer\(/);
  assert.match(migration, /owner_membership\.user_id = a\.user_id/);
  assert.match(migration, /reviewer_membership\.company_id = owner_membership\.company_id/);
  assert.match(migration, /a\.user_id <> auth\.uid\(\)/);
  assert.doesNotMatch(migration, /reviewer_membership\.role::text in/);
});

test("cross-employee approval migration restores own-or-company-reviewer read access", async () => {
  const migration = await migrationSql();

  assert.match(migration, /drop policy if exists approvals_select on public\.approvals/);
  assert.match(migration, /create policy approvals_select/);
  assert.match(migration, /user_id = auth\.uid\(\)/);
  assert.match(
    migration,
    /public\.user_can_review_approval\(user_id, auth\.uid\(\)\)/
  );
});

test("cross-employee approval migration secures decisions and records the approver", async () => {
  const migration = await migrationSql();

  assert.match(migration, /create or replace function public\.decide_company_approval\(/);
  assert.match(migration, /approval requester cannot decide own request/);
  assert.match(migration, /approval review permission required/);
  assert.match(migration, /pg_advisory_xact_lock\(hashtextextended\(p_approval_id::text, 0\)\)/);
  assert.match(migration, /decision_by_user_id = v_user_id/);
  assert.match(migration, /decision_at = now\(\)/);
  assert.match(migration, /approval_resources_owned_by\(/);
});

test("cross-employee approval migration secures begin and complete execution RPCs", async () => {
  const migration = await migrationSql();

  for (const functionName of [
    "begin_company_approval_execution",
    "complete_company_approval_execution",
  ]) {
    assert.ok(
      migration.includes(`create or replace function public.${functionName}(`),
      `missing function: ${functionName}`
    );
  }

  assert.match(migration, /approval requester cannot execute own request/);
  assert.match(migration, /approval execution is already in progress/);
  assert.match(
    migration,
    /if v_approval\.status = 'approved' then\s*if now\(\) >= v_approval\.expires_at then/
  );
  assert.equal(migration.match(/approval review permission required/g)?.length, 3);
  assert.equal(migration.match(/pg_advisory_xact_lock/g)?.length, 3);
});

test("cross-employee approval migration disables legacy self-approval RPCs", async () => {
  const migration = await migrationSql();

  for (const signature of [
    "decide_approval(uuid, approval_status)",
    "begin_approval_execution(uuid)",
    "complete_approval_execution(uuid, jsonb, text)",
  ]) {
    assert.ok(
      migration.includes(`revoke execute on function public.${signature} from public, anon, authenticated, service_role;`),
      `missing revoke: ${signature}`
    );
  }

  assert.match(migration, /grant execute on function public\.decide_company_approval\(uuid, approval_status\) to authenticated, postgres;/);
  assert.match(migration, /grant execute on function public\.begin_company_approval_execution\(uuid\) to authenticated, postgres;/);
  assert.match(migration, /grant execute on function public\.complete_company_approval_execution\(uuid, jsonb, text\) to authenticated, postgres;/);
  assert.doesNotMatch(migration, /grant execute on function public\.decide_approval\(uuid, approval_status\) to authenticated/);
});
