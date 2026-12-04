import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

async function readMigration(name: string) {
  return readFile(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8");
}

async function readSource(path: string) {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

function functionBody(source: string, signature: string) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `function not found: ${signature}`);
  const end = source.indexOf("$function$;", start);
  assert.notEqual(end, -1, `function body not terminated: ${signature}`);
  return source.slice(start, end);
}

test("authenticated direct AI approval inserts stay blocked while the validated definer RPC can insert", async () => {
  const security = await readMigration(
    "20261203020000_ai_task_creation_schema_final_security_corrections.sql"
  );
  const submission = await readMigration("20261203060000_ai_task_creation_submission_rpc.sql");

  const trigger = functionBody(
    security,
    "create or replace function public.prevent_authenticated_ai_task_creation_approval_insert"
  );
  assert.match(trigger, /security invoker/i);
  assert.match(trigger, /current_user::text/i);
  assert.match(trigger, /v_invoker_role not in \('postgres', 'service_role'\)/i);
  assert.doesNotMatch(trigger, /request\.jwt\.claim\.role/i);
  assert.match(
    submission,
    /create or replace function public\.submit_ai_task_creation_request\([\s\S]*?security definer[\s\S]*?auth\.uid\(\)/i
  );
  assert.match(submission, /insert into public\.approvals/i);
});

test("ordered migrations remove the obsolete two-argument overload and retain the guarded three-argument caller", async () => {
  const original = await readMigration(
    "20261129000000_secure_cross_employee_approval_authorization.sql"
  );
  const repair = await readMigration("20261130010000_email_security_reliability_repairs.sql");
  const aiDecision = await readMigration("20261203040000_ai_task_creation_decision_rpc.sql");
  const route = await readSource("src/app/api/approvals/decisions/route.ts");

  assert.match(
    original,
    /create or replace function public\.decide_company_approval\(\s*p_approval_id uuid,\s*p_decision approval_status\s*\)/
  );
  assert.match(
    original,
    /grant execute on function public\.decide_company_approval\(uuid, approval_status\) to authenticated, postgres;/
  );
  assert.match(repair, /drop function if exists public\.decide_company_approval\(uuid, approval_status\);/);
  assert.match(
    aiDecision,
    /create or replace function public\.decide_company_approval\(\s*p_approval_id uuid,\s*p_decision public\.approval_status,\s*p_details jsonb default/
  );
  assert.doesNotMatch(
    aiDecision,
    /create or replace function public\.decide_company_approval\(\s*p_approval_id uuid,\s*p_decision public\.approval_status\s*\)/
  );
  assert.match(route, /rpc\("decide_company_approval",\s*\{[\s\S]*?p_details:/);
});

test("AI decision retries return idempotently only after reviewer and binding checks", async () => {
  const migration = await readMigration("20261203040000_ai_task_creation_decision_rpc.sql");
  const decision = functionBody(
    migration,
    "create or replace function public.decide_company_approval("
  );
  const aiStart = decision.indexOf("-- AI branch: request_task_creation");
  const legacyStart = decision.indexOf("-- Legacy branch: preserve existing behavior");
  assert.ok(aiStart >= 0 && legacyStart > aiStart);
  const ai = decision.slice(aiStart, legacyStart);
  const selfApprovalCheck = ai.indexOf("v_approval.user_id = v_user_id");
  const reviewerCheck = ai.indexOf("user_can_review_ai_task_creation_approval");
  const lockedBindingCheck = ai.indexOf("approval_ai_task_creation_ownership_valid(v_approval)", reviewerCheck + 1);
  const alreadyDecided = ai.indexOf("if v_approval.status = p_decision then");
  const conflict = ai.indexOf("if v_approval.status <> 'pending'::public.approval_status then");
  const reviewableState = ai.indexOf("if v_draft.submitted_at is null");

  assert.ok(selfApprovalCheck >= 0 && selfApprovalCheck < alreadyDecided);
  assert.ok(reviewerCheck >= 0 && reviewerCheck < alreadyDecided);
  assert.ok(lockedBindingCheck >= 0 && lockedBindingCheck < alreadyDecided);
  assert.ok(alreadyDecided < conflict);
  assert.ok(conflict < reviewableState);
  assert.match(ai, /approval request is not reviewable/);
});

test("AI submission, decision, and execution acquire row locks in approval-workflow-draft order", async () => {
  const submissionMigration = await readMigration(
    "20261203060000_ai_task_creation_submission_rpc.sql"
  );
  const decisionMigration = await readMigration(
    "20261203040000_ai_task_creation_decision_rpc.sql"
  );
  const executionMigration = await readMigration(
    "20261203070000_ai_task_creation_execution_rpc.sql"
  );
  const submission = functionBody(
    submissionMigration,
    "create or replace function public.submit_ai_task_creation_request("
  );
  const decision = functionBody(
    decisionMigration,
    "create or replace function public.decide_company_approval("
  );
  const execution = functionBody(
    executionMigration,
    "create or replace function public.execute_approved_ai_task_creation("
  );

  const submissionApprovalLock = submission.indexOf("select a.* into v_approval");
  const submissionWorkflowLock = submission.indexOf(
    "select w.* into v_workflow",
    submission.indexOf("v_existing_approval_id := v_workflow.approval_id")
  );
  const submissionDraftLock = submission.indexOf("select d.* into v_draft");
  assert.ok(submissionApprovalLock >= 0);
  assert.ok(submissionApprovalLock < submissionWorkflowLock);
  assert.ok(submissionWorkflowLock < submissionDraftLock);
  assert.match(
    submission.slice(submissionApprovalLock, submissionWorkflowLock),
    /for update/i
  );
  assert.match(submission.slice(submissionWorkflowLock, submissionDraftLock), /for update/i);
  assert.match(submission.slice(submissionDraftLock), /for update/i);

  const decisionApprovalLock = decision.indexOf("select a.* into v_approval");
  const decisionWorkflowLock = decision.indexOf("select w.* into v_workflow");
  const decisionDraftLock = decision.indexOf("select d.* into v_draft");
  assert.ok(decisionApprovalLock < decisionWorkflowLock);
  assert.ok(decisionWorkflowLock < decisionDraftLock);

  const executionApprovalLock = execution.indexOf("select a.* into v_approval");
  const executionWorkflowLock = execution.indexOf("select w.* into v_workflow");
  const executionDraftLock = execution.indexOf("select d.* into v_draft");
  assert.ok(executionApprovalLock < executionWorkflowLock);
  assert.ok(executionWorkflowLock < executionDraftLock);
});
