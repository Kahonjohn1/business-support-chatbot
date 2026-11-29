import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

const migrationUrl = new URL(
  "../supabase/migrations/20261128020000_recover_approval_audit_foundations.sql",
  import.meta.url
);

async function migrationSql(): Promise<string> {
  return readFile(migrationUrl, "utf8");
}

test("approval recovery migration restores remote enum contracts", async () => {
  const migration = await migrationSql();

  assert.match(migration, /create type public\.approval_status as enum/);
  assert.ok(migration.includes("''pending'', ''approved'', ''rejected'', ''executing'', ''executed'', ''expired'', ''failed''"));
  assert.match(migration, /create type public\.audit_outcome as enum/);
  assert.ok(migration.includes("''permitted'', ''denied'', ''pending_approval'', ''approved'', ''rejected'', ''executing'', ''executed'', ''failed''"));
  assert.match(migration, /create type public\.company_role as enum/);
});

test("approval recovery migration restores approval and audit tables", async () => {
  const migration = await migrationSql();

  assert.match(migration, /create table if not exists public\.approvals \(/);
  for (const column of [
    "approval_ref text not null",
    "request_id text not null",
    "tool_name text not null",
    "details jsonb not null default '{}'::jsonb",
    "status public.approval_status not null default 'pending'::public.approval_status",
    "expires_at timestamptz not null",
    "decision_by_user_id uuid",
    "execution_result jsonb",
    "failure_reason text",
    "user_id uuid not null"
  ]) {
    assert.ok(migration.includes(column), `missing approvals column: ${column}`);
  }

  assert.match(migration, /create table if not exists public\.audit_events \(/);
  for (const column of [
    "company_id uuid not null",
    "action text not null",
    "outcome public.audit_outcome not null",
    "permission_allowed boolean",
    "approval_id uuid",
    "duration_ms integer",
    "occurred_at timestamptz not null default now()"
  ]) {
    assert.ok(migration.includes(column), `missing audit_events column: ${column}`);
  }

  assert.match(migration, /constraint approvals_approval_ref_key unique \(approval_ref\)/);
  assert.match(migration, /constraint approvals_requester_owner_check check/);
  assert.match(migration, /constraint audit_events_approval_fkey foreign key/);
  assert.match(migration, /constraint audit_events_duration_nonnegative check/);
});

test("approval recovery migration restores lookup indexes", async () => {
  const migration = await migrationSql();

  for (const index of [
    "approvals_user_pending_expiry_idx",
    "approvals_user_request_idx",
    "approvals_user_status_idx",
    "audit_events_company_action_idx",
    "audit_events_company_approval_idx",
    "audit_events_company_occurred_idx",
    "audit_events_company_outcome_idx",
    "audit_events_company_user_idx",
    "audit_events_request_idx"
  ]) {
    assert.match(migration, new RegExp(`create index if not exists ${index} on public\\.`));
  }
});

test("approval recovery migration restores approval and audit functions", async () => {
  const migration = await migrationSql();

  for (const signature of [
    "public.approval_resources_owned_by(p_user_id uuid, p_conversation_id uuid, p_task_id uuid)",
    "public.decide_approval(p_approval_id uuid, p_decision approval_status)",
    "public.begin_approval_execution(p_approval_id uuid)",
    "public.complete_approval_execution(p_approval_id uuid, p_execution_result jsonb, p_failure_reason text default null::text)",
    "public.expire_approval(p_approval_id uuid)",
    "public.record_audit_event(p_company_id uuid, p_action text, p_outcome audit_outcome",
    "public.sanitize_audit_details(p_details jsonb)",
    "public.validate_approval_transition()"
  ]) {
    const escaped = signature.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(migration, new RegExp(`create or replace function ${escaped}`));
  }

  assert.match(migration, /security definer/);
  assert.match(migration, /set search_path = ''/);
  assert.match(migration, /audit events are append-only/);
  assert.match(migration, /approval request fields cannot be changed/);
});

test("approval recovery migration restores RLS, triggers, and least-privilege grants", async () => {
  const migration = await migrationSql();

  assert.match(migration, /alter table public\.approvals enable row level security/);
  assert.match(migration, /alter table public\.audit_events enable row level security/);
  assert.match(migration, /create policy approvals_insert/);
  assert.match(migration, /create policy approvals_select/);
  assert.match(migration, /create policy audit_events_select/);
  assert.match(migration, /create trigger approvals_validate_transition/);
  assert.match(migration, /create trigger audit_events_protect_append_only/);
  assert.match(migration, /create trigger audit_events_protect_truncate/);
  assert.match(migration, /grant execute on function public\.decide_approval\(uuid, approval_status\) to authenticated, postgres;/);
  assert.match(migration, /grant execute on function public\.record_audit_event\(uuid, text, audit_outcome/);
  assert.match(migration, /grant select, insert on public\.approvals to authenticated;/);
  assert.match(migration, /grant select on public\.audit_events to authenticated;/);
  assert.doesNotMatch(migration, /grant all on table public\.approvals/);
  assert.doesNotMatch(migration, /grant all on table public\.audit_events/);
});
