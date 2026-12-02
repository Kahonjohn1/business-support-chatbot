import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  resolveApprovalStatus,
  type ApprovalStatus,
} from "../src/lib/employee/operationalTypes.ts";

const NOW = Date.parse("2026-12-02T00:00:00.000Z");
const EXPIRY_MIGRATION_URL = new URL(
  "../supabase/migrations/20261202000000_approval_expiry_enforcement.sql",
  import.meta.url
);

async function readExpiryMigration() {
  return readFile(EXPIRY_MIGRATION_URL, "utf8");
}

async function readExpiryFunction() {
  const migration = await readExpiryMigration();
  const marker = "create or replace function public.expire_due_approvals";
  const start = migration.indexOf(marker);
  assert.notEqual(start, -1, "expiry function is missing");
  return migration.slice(start);
}

test("pending approvals expire exactly at the expires_at boundary", () => {
  assert.equal(
    resolveApprovalStatus("pending", new Date(NOW).toISOString(), NOW),
    "expired"
  );
  assert.equal(
    resolveApprovalStatus("pending", new Date(NOW - 1).toISOString(), NOW),
    "expired"
  );
  assert.equal(
    resolveApprovalStatus("pending", new Date(NOW + 1).toISOString(), NOW),
    "pending"
  );
});

test("non-pending approval statuses are never rewritten at read time", () => {
  const past = new Date(NOW - 60_000).toISOString();
  for (const status of [
    "approved",
    "rejected",
    "executing",
    "executed",
    "expired",
    "failed",
  ] as const satisfies readonly ApprovalStatus[]) {
    assert.equal(resolveApprovalStatus(status, past, NOW), status);
  }
});

test("missing, null, and invalid expiry values leave pending unchanged", () => {
  assert.equal(resolveApprovalStatus("pending", null, NOW), "pending");
  assert.equal(resolveApprovalStatus("pending", undefined, NOW), "pending");
  assert.equal(resolveApprovalStatus("pending", "", NOW), "pending");
  assert.equal(resolveApprovalStatus("pending", "not-a-date", NOW), "pending");
});

test("every server approval read path resolves the effective status", async () => {
  const files = [
    "../src/lib/employee/reviewData.ts",
    "../src/lib/employee/workspaceData.ts",
    "../src/lib/employee/assistantToolRuntime.ts",
  ];

  for (const file of files) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.match(source, /resolveApprovalStatus/, `missing helper import/use: ${file}`);
    assert.match(
      source,
      /resolveApprovalStatus\(row\.status, row\.expires_at, now\)/,
      `missing effective status mapping: ${file}`
    );
  }
});

test("dashboard and approvals list consume the resolved status rather than stored status", async () => {
  const dashboard = await readFile(
    new URL("../src/app/(employee)/dashboard/page.tsx", import.meta.url),
    "utf8"
  );
  assert.match(dashboard, /from "@\/lib\/employee\/workspaceData"/);
  assert.match(dashboard, /approval\.status === "pending"/);

  const approvalsPage = await readFile(
    new URL("../src/app/(employee)/approvals/page.tsx", import.meta.url),
    "utf8"
  );
  assert.match(approvalsPage, /getApprovalQueue/);
  assert.match(approvalsPage, /approval\.status === "pending"/);
});

test("assistant approval filtering uses the effective status for pending and expired", async () => {
  const runtime = await readFile(
    new URL("../src/lib/employee/assistantToolRuntime.ts", import.meta.url),
    "utf8"
  );

  assert.match(runtime, /args\.status === "pending" \|\| args\.status === "expired"/);
  assert.match(runtime, /\.filter\(\(approval\) => !args\.status \|\| approval\.status === args\.status\)/);
});

test("corrective migration restores expiry and decision metadata in the decision RPC", async () => {
  const migration = await readFile(
    new URL(
      "../supabase/migrations/20261202000000_approval_expiry_enforcement.sql",
      import.meta.url
    ),
    "utf8"
  );

  assert.match(migration, /create or replace function public\.decide_company_approval\(/);
  assert.match(migration, /if now\(\) >= v_approval\.expires_at then\s*raise exception 'approval request has expired'/);
  assert.match(migration, /decision_by = v_user_id::text/);
  assert.match(migration, /decision_by_user_id = v_user_id/);
  assert.match(migration, /decision_at = now\(\)/);
  assert.doesNotMatch(migration, /needs_changes/);
  assert.doesNotMatch(migration, /drop trigger/i);
});

test("expiry sweep only operates on the Marque Technologies company", async () => {
  const migration = await readExpiryMigration();
  const expiry = await readExpiryFunction();

  assert.match(migration, /drop function if exists public\.expire_due_approvals\(integer\);/);
  assert.match(
    migration,
    /create or replace function public\.expire_due_approvals\(\s*p_company_id uuid,\s*p_limit integer default 100\s*\)/
  );
  assert.match(
    expiry,
    /v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;/
  );
  assert.match(
    expiry,
    /if p_company_id is distinct from v_company_id then\s*raise exception 'only the Marque company can be managed'/
  );
  assert.match(expiry, /where c\.id = v_company_id\s*\) then\s*raise exception 'Marque company record not found'/);
  assert.match(migration, /language plpgsql\s*security definer\s*set search_path = ''/);
  assert.match(migration, /alter function public\.expire_due_approvals\(uuid, integer\) owner to postgres;/);
  assert.match(
    migration,
    /revoke all on function public\.expire_due_approvals\(uuid, integer\) from public, anon, authenticated, service_role;/
  );
  assert.match(
    migration,
    /grant execute on function public\.expire_due_approvals\(uuid, integer\) to service_role, postgres;/
  );
  assert.doesNotMatch(expiry, /company_id = p_company_id/);
  assert.doesNotMatch(expiry, /p_company_id,\s*null,/);
});

test("expiry sweep attributes approvals and audits to Marque Technologies", async () => {
  const expiry = await readExpiryFunction();

  assert.match(
    expiry,
    /join public\.company_memberships m\s*on m\.user_id = a\.user_id\s*and m\.company_id = v_company_id\s*where a\.status = 'pending'::public\.approval_status/
  );
  assert.doesNotMatch(expiry, /m\.status = 'active'/);
  assert.match(expiry, /insert into public\.audit_events \(/);
  assert.match(expiry, /values \(\s*v_company_id,\s*null,/);
  assert.match(expiry, /'tool_dispatch',\s*'denied'::public\.audit_outcome,\s*v_approval\.id,\s*'approval_expired'/);
  assert.match(expiry, /'companyId', v_company_id/);
  assert.match(expiry, /'status', 'expired',\s*'companyId', v_company_id/);
  assert.match(expiry, /returning id into v_audit_id;/);
  assert.match(expiry, /'auditEventId', v_audit_id/);
  assert.doesNotMatch(expiry, /record_audit_event/);
  assert.doesNotMatch(expiry, /approval_company_id_for_reviewer/);
  assert.doesNotMatch(expiry, /limit 1/);
});

test("expiry sweep ignores non-expired and non-pending approvals", async () => {
  const expiry = await readExpiryFunction();

  assert.match(expiry, /a\.status = 'pending'::public\.approval_status/);
  assert.match(expiry, /a\.decision_by is null/);
  assert.match(expiry, /a\.expires_at <= now\(\)/);
  assert.match(expiry, /order by a\.expires_at asc\s*limit p_limit\s*for update of a skip locked/);
});

test("expiry audit failure rolls back the approval status update", async () => {
  const expiry = await readExpiryFunction();
  const updateIndex = expiry.indexOf("update public.approvals a");
  const insertIndex = expiry.indexOf("insert into public.audit_events");
  const guardIndex = expiry.indexOf("if v_audit_id is null");

  assert.ok(updateIndex >= 0, "approval update is missing");
  assert.ok(insertIndex > updateIndex, "audit insert must follow the update");
  assert.ok(guardIndex > insertIndex, "audit result must be checked before commit");
  assert.match(
    expiry,
    /if v_audit_id is null then\s*raise exception 'approval expiry audit event could not be recorded'/
  );
  assert.doesNotMatch(expiry, /exception\s+when/i);
});

test("expiry sweep prevents duplicate status changes and audit events", async () => {
  const expiry = await readExpiryFunction();

  assert.match(
    expiry,
    /where a\.id = v_approval\.id\s*and a\.status = 'pending'::public\.approval_status\s*and a\.decision_by is null\s*and a\.expires_at <= now\(\)/
  );
  assert.match(expiry, /if not found then\s*continue;/);
  assert.match(expiry, /set status = 'expired'::public\.approval_status/);
  assert.match(expiry, /decision_by = 'system'/);
  assert.match(expiry, /decision_at = now\(\)/);
  assert.doesNotMatch(expiry, /delete\s+from\s+public\.approvals/i);
  assert.doesNotMatch(expiry, /cron\.schedule/i);
  assert.doesNotMatch(expiry, /pg_cron/i);
});
