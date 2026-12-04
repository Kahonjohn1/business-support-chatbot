-- Phase 2.2B.1a: AI task-creation approval ownership and reviewer validation.
-- Additive only. No SQL execution/apply. No decision/execution/runtime route changes.
--
-- Preserves legacy task-status/email approval behavior. Reuses/strengthens
-- Phase 2.2A AI binding and reviewer helpers where possible.

-- -----------------------------------------------------------------------------
-- AI ownership validation (separate from legacy approval_resources_owned_by)
-- -----------------------------------------------------------------------------
create or replace function public.approval_ai_task_creation_ownership_valid(
  p_approval public.approvals
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_marque_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_workflow public.assistant_workflows%rowtype;
  v_draft public.assistant_task_drafts%rowtype;
  v_snapshot jsonb;
begin
  if p_approval.tool_name <> 'request_task_creation' then
    return false;
  end if;

  -- Pre-task execution invariant for AI task creation approvals.
  if p_approval.task_id is not null then
    return false;
  end if;

  if p_approval.company_id is null
    or p_approval.workflow_id is null
    or p_approval.draft_id is null
    or p_approval.user_id is null
  then
    return false;
  end if;

  -- Fixed Marque Technologies company scope (existing single-company assumption).
  if p_approval.company_id is distinct from v_marque_company_id then
    return false;
  end if;

  select * into v_workflow
  from public.assistant_workflows w
  where w.id = p_approval.workflow_id;
  if not found then
    return false;
  end if;

  select * into v_draft
  from public.assistant_task_drafts d
  where d.id = p_approval.draft_id;
  if not found then
    return false;
  end if;

  -- Requester/company/workflow/draft binding integrity.
  if p_approval.user_id is distinct from v_workflow.requester_user_id
    or p_approval.user_id is distinct from v_draft.requester_user_id
  then
    return false;
  end if;

  if p_approval.company_id is distinct from v_workflow.company_id
    or p_approval.company_id is distinct from v_draft.company_id
  then
    return false;
  end if;

  if p_approval.workflow_id is distinct from v_draft.workflow_id
    or v_workflow.id is distinct from v_draft.workflow_id
  then
    return false;
  end if;

  if p_approval.draft_id is distinct from v_workflow.current_draft_id
    or v_draft.id is distinct from v_workflow.current_draft_id
  then
    return false;
  end if;

  -- Draft must be submitted and reviewable for an outstanding approval.
  if v_draft.submitted_at is null then
    return false;
  end if;
  if v_draft.state <> 'submitted'::public.assistant_task_draft_state then
    return false;
  end if;

  -- Workflow must be in the correct state for an outstanding approval.
  if v_workflow.state <> 'awaiting_approval'::public.assistant_workflow_state then
    return false;
  end if;

  -- Submitted canonical snapshot/version/hash consistency.
  v_snapshot := v_draft.canonical_snapshot;
  if jsonb_typeof(v_snapshot) <> 'object' then
    return false;
  end if;
  if v_draft.snapshot_version < 1 then
    return false;
  end if;
  if v_draft.snapshot_hash is null or char_length(btrim(v_draft.snapshot_hash)) = 0 then
    return false;
  end if;
  -- Snapshot must represent the same draft identity and task fields.
  if (v_snapshot ->> 'workflowId') is distinct from v_draft.workflow_id::text
    or (v_snapshot ->> 'draftId') is distinct from v_draft.id::text
    or (v_snapshot ->> 'companyId') is distinct from v_draft.company_id::text
    or (v_snapshot ->> 'requesterUserId') is distinct from v_draft.requester_user_id::text
    or (v_snapshot ->> 'projectId') is distinct from v_draft.project_id::text
    or (v_snapshot ->> 'assigneeId') is distinct from v_draft.assignee_id::text
    or (v_snapshot ->> 'title') is distinct from v_draft.title
    or (v_snapshot ->> 'description') is distinct from v_draft.description
    or (v_snapshot ->> 'priority') is distinct from v_draft.priority
  then
    return false;
  end if;
  -- dueDate must be JSON null when the draft has no due date,
  -- otherwise it must match the draft's YYYY-MM-DD value.
  if (
    (
      v_draft.due_date is null
      and not (
        (v_snapshot ? 'dueDate')
        and jsonb_typeof(v_snapshot -> 'dueDate') = 'null'
      )
    )
    or
    (
      v_draft.due_date is not null
      and (v_snapshot ->> 'dueDate') is distinct from
          to_char(v_draft.due_date, 'YYYY-MM-DD')
    )
  ) then
    return false;
  end if;

  return true;
end;
$function$;

revoke all on function public.approval_ai_task_creation_ownership_valid(public.approvals)
  from public, anon, authenticated, service_role;
grant execute on function public.approval_ai_task_creation_ownership_valid(public.approvals)
  to postgres, service_role;

-- -----------------------------------------------------------------------------
-- Strengthen AI approval binding trigger (reuse existing trigger name/function)
-- -----------------------------------------------------------------------------
create or replace function public.protect_ai_task_creation_approval_bindings()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_workflow public.assistant_workflows%rowtype;
  v_draft public.assistant_task_drafts%rowtype;
  v_is_ai_tool boolean := (new.tool_name = 'request_task_creation');
  v_was_ai_tool boolean := (tg_op = 'UPDATE' and old.tool_name = 'request_task_creation');
  v_marque_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
begin
  -- Protect any insert/update that is or was an AI task-creation approval.
  if not v_is_ai_tool and not v_was_ai_tool then
    return new;
  end if;

  -- Existing AI approvals cannot escape protections by changing tool_name.
  if v_was_ai_tool and new.tool_name is distinct from old.tool_name then
    raise exception 'request_task_creation approval tool_name is immutable';
  end if;

  -- Pre-execution invariant: no task exists before task execution phase.
  if new.task_id is not null then
    raise exception 'request_task_creation approval cannot reference task before execution';
  end if;

  if new.company_id is null or new.workflow_id is null or new.draft_id is null or new.user_id is null then
    raise exception 'request_task_creation approval binding is invalid';
  end if;

  if new.company_id is distinct from v_marque_company_id then
    raise exception 'request_task_creation approval company must be Marque Technologies';
  end if;

  if tg_op = 'UPDATE' then
    if new.company_id is distinct from old.company_id
      or new.workflow_id is distinct from old.workflow_id
      or new.draft_id is distinct from old.draft_id
      or new.user_id is distinct from old.user_id
    then
      raise exception 'request_task_creation approval binding fields are immutable';
    end if;
  end if;

  select * into v_workflow
  from public.assistant_workflows w
  where w.id = new.workflow_id;
  if not found then
    raise exception 'request_task_creation approval workflow not found';
  end if;

  select * into v_draft
  from public.assistant_task_drafts d
  where d.id = new.draft_id;
  if not found then
    raise exception 'request_task_creation approval draft not found';
  end if;

  if v_draft.workflow_id is distinct from new.workflow_id
    or v_workflow.current_draft_id is distinct from new.draft_id
  then
    raise exception 'request_task_creation approval draft/workflow mismatch';
  end if;

  if new.company_id is distinct from v_workflow.company_id
    or new.company_id is distinct from v_draft.company_id
  then
    raise exception 'request_task_creation approval company mismatch';
  end if;

  if new.user_id is distinct from v_workflow.requester_user_id
    or new.user_id is distinct from v_draft.requester_user_id
  then
    raise exception 'request_task_creation approval requester mismatch';
  end if;

  -- Ownership/state/snapshot checks for reviewable AI approvals.
  if not public.approval_ai_task_creation_ownership_valid(new) then
    raise exception 'request_task_creation approval ownership validation failed';
  end if;

  return new;
end;
$function$;

-- -----------------------------------------------------------------------------
-- Extend protect_approval_resources with explicit AI-only branch
-- -----------------------------------------------------------------------------
create or replace function public.protect_approval_resources()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  -- AI task-creation approvals: separate ownership path; no task/conversation required.
  if new.tool_name = 'request_task_creation' or (tg_op = 'UPDATE' and old.tool_name = 'request_task_creation') then
    if not public.approval_ai_task_creation_ownership_valid(new) then
      raise exception 'approval resources must belong to the authenticated owner';
    end if;
    return new;
  end if;

  -- Legacy path unchanged for task-status/email approvals.
  if not public.approval_resources_owned_by(
    new.user_id,
    new.conversation_id,
    new.task_id
  ) then
    raise exception 'approval resources must belong to the authenticated owner';
  end if;

  return new;
end;
$function$;

-- Expand trigger event coverage for approval resource protection. CREATE OR REPLACE
-- TRIGGER avoids dropping the existing protection object.
create or replace trigger approvals_protect_resources
  before insert or update of user_id, company_id, workflow_id, draft_id, conversation_id, task_id, tool_name
  on public.approvals
  for each row execute function public.protect_approval_resources();

-- -----------------------------------------------------------------------------
-- Reviewer validation (reuse existing helper + additive binding-aware helper)
-- -----------------------------------------------------------------------------
create or replace function public.user_can_review_ai_task_creation(
  p_company_id uuid,
  p_owner_user_id uuid,
  p_reviewer_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select p_company_id is not null
    and p_owner_user_id is not null
    and p_reviewer_user_id is not null
    and p_owner_user_id <> p_reviewer_user_id
    -- Existing reviewer eligibility: active Manager/Admin employee profile.
    and exists (
      select 1
      from public.employee_profiles reviewer_profile
      where reviewer_profile.id = p_reviewer_user_id
        and reviewer_profile.status = 'active'
        and reviewer_profile.role::text in ('manager', 'admin')
    )
    -- Exact company membership for reviewer.
    and exists (
      select 1
      from public.company_memberships reviewer_membership
      where reviewer_membership.company_id = p_company_id
        and reviewer_membership.user_id = p_reviewer_user_id
        and reviewer_membership.status = 'active'
    )
    -- Requester belongs to same exact company.
    and exists (
      select 1
      from public.company_memberships owner_membership
      where owner_membership.company_id = p_company_id
        and owner_membership.user_id = p_owner_user_id
        and owner_membership.status = 'active'
    );
$function$;

-- Additive binding-aware reviewer check for AI task-creation approvals.
-- Uses authenticated reviewer identity by default; server-side callers may pass explicit reviewer id.
create or replace function public.user_can_review_ai_task_creation_approval(
  p_approval_id uuid,
  p_reviewer_user_id uuid default auth.uid()
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  v_approval public.approvals%rowtype;
begin
  if p_approval_id is null or p_reviewer_user_id is null then
    return false;
  end if;

  select * into v_approval
  from public.approvals a
  where a.id = p_approval_id;
  if not found then
    return false;
  end if;

  if v_approval.tool_name <> 'request_task_creation' then
    return false;
  end if;

  if not public.approval_ai_task_creation_ownership_valid(v_approval) then
    return false;
  end if;

  -- Do not accept client-supplied identity as authoritative for authenticated callers.
  if auth.uid() is not null and p_reviewer_user_id is distinct from auth.uid() then
    return false;
  end if;

  return public.user_can_review_ai_task_creation(
    v_approval.company_id,
    v_approval.user_id,
    p_reviewer_user_id
  );
end;
$function$;

revoke all on function public.user_can_review_ai_task_creation(uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.user_can_review_ai_task_creation(uuid, uuid, uuid)
  to authenticated, postgres, service_role;

revoke all on function public.user_can_review_ai_task_creation_approval(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.user_can_review_ai_task_creation_approval(uuid, uuid)
  to authenticated, postgres, service_role;

-- -----------------------------------------------------------------------------
-- Compatibility notes
-- -----------------------------------------------------------------------------
-- - approval_resources_owned_by unchanged (legacy task-status/email path).
-- - protect_approval_resources retains legacy path; adds AI-only branch.
-- - approvals_protect_resources trigger event coverage expanded (CREATE OR REPLACE TRIGGER).
-- - protect_ai_task_creation_approval_bindings reused/strengthened; trigger unchanged.
-- - user_can_review_approval unchanged.
-- - No decision/begin/complete RPC, route, execution, direct task creation, or chatbot changes.
