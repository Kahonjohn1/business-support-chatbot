import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

// Static migration assertions only. No SQL executed/applied; no DB integration tests run.

async function read(rel: string) {
  return readFile(new URL(`../${rel}`, import.meta.url), "utf8");
}

async function decisionMigration() {
  return read("supabase/migrations/20261203040000_ai_task_creation_decision_rpc.sql");
}

test("2.2B.1b: decide_company_approval keeps signature and legacy checks", async () => {
  const migration = await decisionMigration();
  assert.match(migration, /create or replace function public\.decide_company_approval\([\s\S]*?p_approval_id uuid,[\s\S]*?p_decision public\.approval_status,[\s\S]*?p_details jsonb default '\{\}'::jsonb[\s\S]*?\)/);
  assert.match(migration, /alter function public\.decide_company_approval\(uuid, approval_status, jsonb\) owner to postgres;/);
  assert.match(migration, /revoke all on function public\.decide_company_approval\(uuid, approval_status, jsonb\) from public, anon, authenticated, service_role;/);
  assert.match(migration, /grant execute on function public\.decide_company_approval\(uuid, approval_status, jsonb\) to authenticated, postgres;/);
  // Legacy branch preserved
  assert.match(migration, /Legacy branch: preserve existing behavior exactly/);
  assert.match(migration, /approval_resources_owned_by\(/);
  assert.match(migration, /user_can_review_approval\(v_approval\.user_id, v_user_id\)/);
  assert.match(migration, /approval_company_id_for_reviewer\(v_approval\.id\)/);
});

test("2.2B.1b: AI branch gates on auth, ownership, reviewer, binding, state, expiry", async () => {
  const m = await decisionMigration();
  assert.match(m, /v_is_ai := v_approval\.tool_name = 'request_task_creation';/);
  assert.match(m, /v_user_id uuid := auth\.uid\(\);/);
  assert.match(m, /self approval is not allowed/);
  assert.match(m, /approval_ai_task_creation_ownership_valid\(v_approval\)/);
  assert.match(m, /user_can_review_ai_task_creation_approval\(v_approval\.id, v_user_id\)/);
  // binding/current draft/requester/company checks
  assert.match(m, /v_approval\.draft_id is distinct from v_workflow\.current_draft_id/);
  assert.match(m, /v_approval\.user_id is distinct from v_workflow\.requester_user_id/);
  assert.match(m, /v_approval\.company_id is distinct from v_workflow\.company_id/);
  // reviewable state
  assert.match(m, /v_draft\.state <> 'submitted'::public\.assistant_task_draft_state/);
  assert.match(m, /v_workflow\.state <> 'awaiting_approval'::public\.assistant_workflow_state/);
  // expiry
  assert.match(m, /now\(\) >= v_approval\.expires_at/);
  assert.match(m, /approval request has expired/);
  // no client identity trust: function does not read reviewer/company from p_details for authz
  assert.doesNotMatch(m, /p_details\s*->>\s*'reviewer/);
  assert.doesNotMatch(m, /p_details\s*->>\s*'companyId'/);
});

test("2.2B.1b: AI decision is decision-only and cannot execute/create task", async () => {
  const m = await decisionMigration();
  assert.doesNotMatch(m, /insert into public\.tasks/);
  assert.doesNotMatch(m, /begin_company_approval_execution/);
  assert.doesNotMatch(m, /complete_company_approval_execution/);
  assert.doesNotMatch(m, /createMarqueTask/);
  assert.match(m, /ai task creation decision must not set task_id/);
  assert.match(m, /ai task creation decision must not set executed_task_id/);
  assert.match(m, /ai task creation decision must not execute workflow/);
  assert.match(m, /ai task creation decision must not execute draft/);
  // approved/rejected transitions only
  assert.match(m, /state = 'approved'::public\.assistant_task_draft_state/);
  assert.match(m, /state = 'approved'::public\.assistant_workflow_state/);
  assert.match(m, /state = 'rejected'::public\.assistant_task_draft_state/);
  assert.match(m, /state = 'rejected'::public\.assistant_workflow_state/);
  // no executed/executing set
  assert.doesNotMatch(m, /set state = 'executed'::public\.assistant_workflow_state/);
  assert.doesNotMatch(m, /set state = 'executing'::public\.assistant_workflow_state/);
});

test("2.2B.1b: preserves locking, idempotency/conflict, audit contract", async () => {
  const m = await decisionMigration();
  assert.match(m, /pg_advisory_xact_lock\(hashtextextended\(p_approval_id::text, 0\)\)/);
  assert.match(m, /for update/);
  assert.match(m, /'status', 'already_decided'/);
  assert.match(m, /'status', 'conflict'/);
  assert.match(m, /public\.record_audit_event\(/);
  assert.match(m, /v_audit_action := 'tool_execution';/);
  assert.match(m, /v_audit_outcome := 'executed'::public\.audit_outcome;/);
  assert.match(m, /v_audit_action := 'tool_dispatch';/);
  assert.match(m, /v_audit_outcome := 'denied'::public\.audit_outcome;/);
  assert.match(m, /'reviewerUserId', v_user_id/);
  assert.match(m, /'companyId', v_company_id/);
});

test("2.2B.1b: narrow ownership correction is status-aware and still blocks task_id", async () => {
  const m = await decisionMigration();
  assert.match(m, /v_status := p_approval\.status;/);
  assert.match(m, /if p_approval\.task_id is not null then[\s\S]*?return false;/);
  assert.match(m, /v_status = 'approved'::public\.approval_status/);
  assert.match(m, /v_status = 'rejected'::public\.approval_status/);
  // allows approved decision states but not execution
  assert.match(m, /v_draft\.state not in \('submitted'::public\.assistant_task_draft_state, 'approved'::public\.assistant_task_draft_state\)/);
  assert.match(m, /Execution-phase[\s\S]*?task linkage requires a dedicated additive execution migration/);
});

test("2.2B.1b: legacy decision behavior remains for non-AI approvals", async () => {
  const m = await decisionMigration();
  // legacy branch still does the same update shape
  assert.match(m, /update public\.approvals[\s\S]*?set status = p_decision,[\s\S]*?decision_by = v_user_id::text,[\s\S]*?decision_by_user_id = v_user_id,[\s\S]*?decision_at = now\(\),[\s\S]*?updated_at = now\(\)[\s\S]*?where id = v_approval\.id;/);
  // legacy branch uses existing audit detail keys
  assert.match(m, /v_audit_details := v_details \|\| jsonb_build_object\([\s\S]*?'approvalId', v_approval\.id,[\s\S]*?'decision', p_decision::text,[\s\S]*?'toolName', v_approval\.tool_name,[\s\S]*?'requesterUserId', v_approval\.user_id[\s\S]*?\);/);
});
