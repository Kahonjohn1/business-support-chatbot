import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

const migration = await readFile(
  new URL("../supabase/migrations/20261130000000_email_accounts_and_sends.sql", import.meta.url),
  "utf8"
);
const decisionRoute = await readFile(
  new URL("../src/app/api/approvals/decisions/route.ts", import.meta.url),
  "utf8"
);
const settingsPage = await readFile(
  new URL("../src/app/(employee)/settings/page.tsx", import.meta.url),
  "utf8"
);

test("email migration stores encrypted tokens with strict company-scoped RLS", () => {
  for (const table of [
    "email_accounts",
    "email_account_permissions",
    "email_account_selections",
    "email_oauth_states",
    "email_sends",
  ]) {
    assert.match(migration, new RegExp(`create table if not exists public\\.${table}`));
    assert.match(migration, new RegExp(`alter table public\\.${table} enable row level security`));
  }
  assert.match(migration, /access_token_encrypted text not null/);
  assert.match(migration, /refresh_token_encrypted text/);
  assert.doesNotMatch(migration, /access_token text/);
  assert.doesNotMatch(migration, /grant select on public\.email_accounts to authenticated/);
  assert.match(migration, /grant select \(\s*id, company_id, provider, email_address, display_name, scope, status,/);
  assert.doesNotMatch(migration, /grant select \([^)]*access_token_encrypted[^)]*\) on public\.email_accounts/);
  assert.doesNotMatch(migration, /grant select \([^)]*refresh_token_encrypted[^)]*\) on public\.email_accounts/);
  assert.doesNotMatch(migration, /grant (all|insert|update|delete) on public\.email_accounts to authenticated/);
  assert.doesNotMatch(migration, /grant .* on public\.email_oauth_states to authenticated/);
  assert.match(migration, /email_sends_unique_approval unique \(approval_id\)/);
  assert.match(migration, /email_sends_unique_idempotency unique \(idempotency_key\)/);
  assert.match(migration, /body_sha256 text not null/);
});

test("email migration composite references match a company-first unique constraint", () => {
  const accountTable = migration.match(
    /create table if not exists public\.email_accounts \(([\s\S]*?)\n\);/
  );
  assert.ok(accountTable, "email_accounts table definition not found");
  assert.match(accountTable[1], /email_accounts_company_id_unique unique \(company_id, id\)/);
  assert.doesNotMatch(accountTable[1], /unique \(id, company_id\)/);

  const compositeReferences = migration.match(
    /references public\.email_accounts \(company_id, id\)/g
  );
  assert.ok(compositeReferences);
  assert.equal(compositeReferences.length, 3);
});

test("email send records are visible only to authorized participants and managers", () => {
  assert.doesNotMatch(migration, /create policy "Company members can read email send records"/);
  const policy = migration.match(
    /create policy "Authorized users can read email send records"[\s\S]*?\n\);/
  );
  assert.ok(policy, "authorized send-record policy not found");

  const body = policy[0];
  assert.match(body, /requested_by = auth\.uid\(\)/);
  assert.match(body, /decision_by = auth\.uid\(\)/);
  assert.match(body, /ea\.owner_user_id = auth\.uid\(\)/);
  assert.match(body, /p\.status = 'active'/);
  assert.match(body, /p\.role in \('manager', 'admin'\)/);
  assert.match(body, /m\.status = 'active'/);
  assert.match(body, /m\.role in \('owner', 'admin'\)/);
  assert.doesNotMatch(body, /m\.status = 'active'\s*\)\s*\);/);
});

test("email account RLS matches active app authorization and hides token columns", () => {
  const accountPolicy = migration.match(
    /create policy "Users can read authorised email accounts"[\s\S]*?\n\);/
  );
  assert.ok(accountPolicy, "email account policy not found");
  assert.match(accountPolicy[0], /ep\.status = 'active'/);
  assert.match(accountPolicy[0], /p\.company_id = email_accounts\.company_id/);
  assert.match(accountPolicy[0], /m2\.role in \('owner', 'admin'\)/);
  assert.match(accountPolicy[0], /owner_user_id = auth\.uid\(\)/);

  const permissionPolicy = migration.match(
    /create policy "Users can read their email account permissions"[\s\S]*?\n\);/
  );
  assert.ok(permissionPolicy, "email account permission policy not found");
  assert.match(permissionPolicy[0], /ep\.status = 'active'/);
  assert.match(permissionPolicy[0], /user_id = auth\.uid\(\)/);
  assert.doesNotMatch(permissionPolicy[0], /created_by = auth\.uid\(\)/);

  const selectionPolicy = migration.match(
    /create policy "Users can read their email account selection"[\s\S]*?\n\);/
  );
  assert.ok(selectionPolicy, "email account selection policy not found");
  assert.match(selectionPolicy[0], /ep\.status = 'active'/);
});

test("email migration validates enum labels and grants only explicit privileges", () => {
  for (const label of [
    "email_account_status",
    "email_account_scope",
    "email_send_status",
  ]) {
    assert.match(migration, new RegExp(`unexpected ${label} enum labels`));
  }
  for (const table of [
    "email_accounts",
    "email_account_permissions",
    "email_account_selections",
    "email_oauth_states",
    "email_sends",
  ]) {
    assert.match(
      migration,
      new RegExp(`revoke all on public\\.${table} from public, anon, authenticated`)
    );
    assert.match(migration, new RegExp(`grant all on public\\.${table} to service_role`));
  }
  assert.match(
    migration,
    /revoke all on type public\.email_account_status from public, anon/
  );
  assert.match(
    migration,
    /grant usage on type public\.email_account_status, public\.email_account_scope, public\.email_send_status to authenticated, service_role/
  );
});

test("email migration repairs partial application and allows approval deletion", () => {
  assert.match(migration, /This migration is rerunnable/);
  assert.match(migration, /drop constraint if exists email_accounts_id_company_unique/);
  assert.match(migration, /add constraint email_accounts_company_id_unique unique \(company_id, id\)/);
  assert.match(migration, /add column if not exists redirect_to text not null default '\/settings'/);
  assert.match(migration, /alter column approval_id drop not null/);
  assert.match(
    migration,
    /foreign key \(approval_id\) references public\.approvals\(id\) on delete set null/
  );
  assert.doesNotMatch(
    migration,
    /approval_id uuid not null references public\.approvals\(id\) on delete restrict/
  );
});

test("approval decision route fails closed on conflicting decisions and reports accepted delivery accurately", () => {
  assert.match(decisionRoute, /"decided", "already_decided"/);
  assert.match(decisionRoute, /auditEventId/);
  assert.match(decisionRoute, /emailExecutionDecisionMessage\(execution\)/);
  assert.doesNotMatch(decisionRoute, /decisionAuditRecorded/);
  assert.doesNotMatch(decisionRoute, /the email was not sent\./);
});

test("approval decision route dispatches email executions through the secure engine", () => {
  assert.match(decisionRoute, /approval_company_id_for_reviewer/);
  assert.match(decisionRoute, /decide_company_approval/);
  assert.match(decisionRoute, /approval\.tool_name === "send_email"/);
  assert.match(decisionRoute, /executeApprovedEmailSend/);
  assert.match(decisionRoute, /executeApprovedTaskStatusChange/);
  assert.match(decisionRoute, /createAdminClient\(\)/);
  assert.doesNotMatch(decisionRoute, /service_role/);
});

test("account settings reads only public account DTOs and permission flags", () => {
  assert.match(settingsPage, /listEmailAccounts/);
  assert.match(settingsPage, /isEmailProviderConfigured/);
  assert.match(settingsPage, /hasPermission\(user\.role, "emails:send"\)/);
  assert.match(settingsPage, /hasPermission\(user\.role, "emails:share"\)/);
  assert.doesNotMatch(settingsPage, /access_token_encrypted/);
  assert.doesNotMatch(settingsPage, /clientSecret/);
});
