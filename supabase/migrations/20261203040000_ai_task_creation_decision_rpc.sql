-- Phase 2.2B.1b: secure AI task-creation approval decisions.
-- Additive only. No SQL execution/apply. No route/runtime/execution changes.
--
-- Extends decide_company_approval(uuid, approval_status, jsonb) with an explicit
-- AI request_task_creation branch while preserving legacy behavior.
--
-- Also applies a narrow additive correction to AI ownership/binding validation so
-- post-decision approval/workflow/draft states remain valid for approved/rejected
-- review outcomes without allowing task execution or weakening requester/reviewer/
-- binding checks. Execution-time task linkage is intentionally deferred.

-- -----------------------------------------------------------------------------
-- Narrow additive correction: status-aware AI ownership validation
-- -----------------------------------------------------------------------------
-- Conflict addressed:
-- 2.2B.1a ownership_valid required draft submitted + workflow awaiting_approval and
-- approval task_id null for all AI approvals. That is correct for pending review,
-- but blocks valid decision updates (approved/rejected) and later legitimate state
-- transitions. This correction keeps strict checks and only allows states that are
-- consistent with the approval row status. It does NOT permit task execution,
-- task_id linkage, or direct task creation.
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
  v_status public.approval_status;
begin
  if p_approval.tool_name <> 'request_task_creation' then
    return false;
  end if;

  v_status := p_approval.status;

  -- Pre-task execution invariant for AI task creation approvals. Execution-phase
  -- task linkage requires a dedicated additive execution migration; decision phase
  -- must not set or require task_id.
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

  -- Draft must be submitted (non-draft lifecycle) for reviewable/decided AI approvals.
  if v_draft.submitted_at is null then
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

  -- Status-aware workflow/draft state consistency. Narrowly permits decision-phase
  -- states; does not permit execution outcomes.
  if v_status = 'pending'::public.approval_status then
    if v_draft.state <> 'submitted'::public.assistant_task_draft_state then return false; end if;
    if v_workflow.state <> 'awaiting_approval'::public.assistant_workflow_state then return false; end if;
  elsif v_status = 'approved'::public.approval_status then
    if v_draft.state not in ('submitted'::public.assistant_task_draft_state, 'approved'::public.assistant_task_draft_state) then return false; end if;
    if v_workflow.state not in ('awaiting_approval'::public.assistant_workflow_state, 'approved'::public.assistant_workflow_state) then return false; end if;
  elsif v_status = 'rejected'::public.approval_status then
    if v_draft.state <> 'rejected'::public.assistant_task_draft_state then return false; end if;
    if v_workflow.state <> 'rejected'::public.assistant_workflow_state then return false; end if;
  elsif v_status = 'expired'::public.approval_status then
    if v_draft.state not in ('submitted'::public.assistant_task_draft_state, 'expired'::public.assistant_task_draft_state) then return false; end if;
    if v_workflow.state not in ('awaiting_approval'::public.assistant_workflow_state, 'expired'::public.assistant_workflow_state) then return false; end if;
  elsif v_status in ('executing'::public.approval_status, 'executed'::public.approval_status, 'failed'::public.approval_status) then
    -- Execution states are outside 2.2B.1b decision scope. Keep conservative:
    -- allow only exact matching states; task_id remains forbidden here.
    if v_status = 'executing'::public.approval_status then
      if v_draft.state not in ('approved'::public.assistant_task_draft_state, 'submitted'::public.assistant_task_draft_state) then return false; end if;
      if v_workflow.state not in ('executing'::public.assistant_workflow_state, 'approved'::public.assistant_workflow_state) then return false; end if;
    elsif v_status = 'executed'::public.approval_status then
      if v_draft.state <> 'executed'::public.assistant_task_draft_state then return false; end if;
      if v_workflow.state <> 'executed'::public.assistant_workflow_state then return false; end if;
    elsif v_status = 'failed'::public.approval_status then
      if v_draft.state <> 'failed'::public.assistant_task_draft_state then return false; end if;
      if v_workflow.state <> 'failed'::public.assistant_workflow_state then return false; end if;
    end if;
  else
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
-- decide_company_approval: explicit AI request_task_creation branch
-- -----------------------------------------------------------------------------
-- Preserves signature, return shape, legacy behavior, locks, expiry, audit, and
-- idempotency/conflict semantics. AI branch records decision only; no task insert,
-- no execution RPCs, no executed workflow/draft/task_id.
create or replace function public.decide_company_approval(
  p_approval_id uuid,
  p_decision public.approval_status,
  p_details jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_approval public.approvals%rowtype;
  v_workflow public.assistant_workflows%rowtype;
  v_draft public.assistant_task_drafts%rowtype;
  v_company_id uuid;
  v_audit_id uuid;
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_audit_details jsonb;
  v_audit_action text;
  v_audit_outcome public.audit_outcome;
  v_error_code text;
  v_is_ai boolean;
  v_decision_at timestamptz;
  v_decision_by text;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  if p_decision is null
    or p_decision not in (
      'approved'::public.approval_status,
      'rejected'::public.approval_status
    )
  then
    raise exception 'decision must be approved or rejected';
  end if;

  if jsonb_typeof(v_details) <> 'object' then
    raise exception 'approval decision details must be a json object';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_approval_id::text, 0));

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval not found';
  end if;

  v_is_ai := v_approval.tool_name = 'request_task_creation';

  -- ---------------------------------------------------------------------------
  -- AI branch: request_task_creation
  -- ---------------------------------------------------------------------------
  if v_is_ai then
    -- Authenticated reviewer identity only; never trust client-supplied reviewer/company IDs.
    if v_approval.user_id = v_user_id then
      raise exception 'self approval is not allowed';
    end if;

    if not public.approval_ai_task_creation_ownership_valid(v_approval) then
      raise exception 'approval not found';
    end if;

    if not public.user_can_review_ai_task_creation_approval(v_approval.id, v_user_id) then
      raise exception 'approval review is not allowed';
    end if;

    -- Lock and validate linked workflow/draft are current and reviewable.
    select w.* into v_workflow
    from public.assistant_workflows w
    where w.id = v_approval.workflow_id
    for update;
    if not found then
      raise exception 'approval not found';
    end if;

    select d.* into v_draft
    from public.assistant_task_drafts d
    where d.id = v_approval.draft_id
    for update;
    if not found then
      raise exception 'approval not found';
    end if;

    if v_approval.company_id is distinct from v_workflow.company_id
      or v_approval.company_id is distinct from v_draft.company_id
      or v_approval.workflow_id is distinct from v_draft.workflow_id
      or v_approval.draft_id is distinct from v_workflow.current_draft_id
      or v_approval.user_id is distinct from v_workflow.requester_user_id
      or v_approval.user_id is distinct from v_draft.requester_user_id
    then
      raise exception 'approval not found';
    end if;

    v_company_id := v_approval.company_id;
    if v_company_id is null then
      raise exception 'approval company context could not be resolved';
    end if;

    -- The approval row is locked before workflow and draft rows. Check binding
    -- state again after those locks, then return idempotently for completed
    -- decisions before requiring the pending-review workflow state.
    if not public.approval_ai_task_creation_ownership_valid(v_approval) then
      raise exception 'approval not found';
    end if;

    if v_approval.status = p_decision then
      return jsonb_build_object(
        'status', 'already_decided',
        'decision', v_approval.status,
        'approval', to_jsonb(v_approval),
        'auditEventId', null
      );
    end if;

    if v_approval.status <> 'pending'::public.approval_status then
      return jsonb_build_object(
        'status', 'conflict',
        'decision', v_approval.status,
        'approval', to_jsonb(v_approval),
        'auditEventId', null
      );
    end if;

    if v_draft.submitted_at is null
      or v_draft.state <> 'submitted'::public.assistant_task_draft_state
      or v_workflow.state <> 'awaiting_approval'::public.assistant_workflow_state
    then
      raise exception 'approval request is not reviewable';
    end if;

    if now() >= v_approval.expires_at then
      raise exception 'approval request has expired';
    end if;

    -- Audit contract: use existing allowed action/outcome combinations.
    if p_decision = 'approved'::public.approval_status then
      v_audit_action := 'tool_execution';
      v_audit_outcome := 'executed'::public.audit_outcome;
    else
      v_audit_action := 'tool_dispatch';
      v_audit_outcome := 'denied'::public.audit_outcome;
      v_error_code := 'approval_' || p_decision::text;
    end if;

    v_audit_details := v_details || jsonb_build_object(
      'approvalId', v_approval.id,
      'decision', p_decision::text,
      'toolName', v_approval.tool_name,
      'requesterUserId', v_approval.user_id,
      'companyId', v_company_id,
      'workflowId', v_approval.workflow_id,
      'draftId', v_approval.draft_id,
      'reviewerUserId', v_user_id
    );

    v_audit_id := public.record_audit_event(
      p_company_id => v_company_id,
      p_action => v_audit_action,
      p_outcome => v_audit_outcome,
      p_request_id => v_approval.request_id,
      p_tool_name => v_approval.tool_name,
      p_operation => v_approval.tool_name,
      p_approval_id => v_approval.id,
      p_error_code => v_error_code,
      p_details => v_audit_details
    );

    if v_audit_id is null then
      raise exception 'approval audit event could not be recorded';
    end if;

    v_decision_at := now();
    v_decision_by := v_user_id::text;

    update public.approvals
    set status = p_decision,
        decision_by = v_decision_by,
        decision_by_user_id = v_user_id,
        decision_at = v_decision_at,
        updated_at = now()
    where id = v_approval.id
      and status = 'pending'::public.approval_status;

    if not found then
      raise exception 'approval request is no longer pending';
    end if;

    -- Decision only: move workflow/draft to approved/rejected (no execution, no task).
    if p_decision = 'approved'::public.approval_status then
      update public.assistant_task_drafts
      set state = 'approved'::public.assistant_task_draft_state,
          updated_at = now()
      where id = v_approval.draft_id
        and workflow_id = v_approval.workflow_id
        and company_id = v_approval.company_id
        and requester_user_id = v_approval.user_id
        and state = 'submitted'::public.assistant_task_draft_state;

      update public.assistant_workflows
      set state = 'approved'::public.assistant_workflow_state,
          approval_id = v_approval.id,
          updated_at = now()
      where id = v_approval.workflow_id
        and company_id = v_approval.company_id
        and requester_user_id = v_approval.user_id
        and current_draft_id = v_approval.draft_id
        and state = 'awaiting_approval'::public.assistant_workflow_state;
    else
      update public.assistant_task_drafts
      set state = 'rejected'::public.assistant_task_draft_state,
          updated_at = now()
      where id = v_approval.draft_id
        and workflow_id = v_approval.workflow_id
        and company_id = v_approval.company_id
        and requester_user_id = v_approval.user_id
        and state = 'submitted'::public.assistant_task_draft_state;

      update public.assistant_workflows
      set state = 'rejected'::public.assistant_workflow_state,
          approval_id = v_approval.id,
          failure_code = null,
          failure_reason = null,
          updated_at = now()
      where id = v_approval.workflow_id
        and company_id = v_approval.company_id
        and requester_user_id = v_approval.user_id
        and current_draft_id = v_approval.draft_id
        and state = 'awaiting_approval'::public.assistant_workflow_state;
    end if;

    -- Explicit safety assertions: decision must not create or execute a task.
    if exists (
      select 1 from public.approvals a
      where a.id = v_approval.id and a.task_id is not null
    ) then
      raise exception 'ai task creation decision must not set task_id';
    end if;
    if exists (
      select 1 from public.assistant_workflows w
      where w.id = v_approval.workflow_id and w.executed_task_id is not null
    ) then
      raise exception 'ai task creation decision must not set executed_task_id';
    end if;
    if exists (
      select 1 from public.assistant_workflows w
      where w.id = v_approval.workflow_id and w.state in ('executing'::public.assistant_workflow_state, 'executed'::public.assistant_workflow_state)
    ) then
      raise exception 'ai task creation decision must not execute workflow';
    end if;
    if exists (
      select 1 from public.assistant_task_drafts d
      where d.id = v_approval.draft_id and d.state = 'executed'::public.assistant_task_draft_state
    ) then
      raise exception 'ai task creation decision must not execute draft';
    end if;

    select a.* into v_approval
    from public.approvals a
    where a.id = p_approval_id;

    return jsonb_build_object(
      'status', 'decided',
      'decision', p_decision::text,
      'approval', to_jsonb(v_approval),
      'auditEventId', v_audit_id
    );
  end if;

  -- ---------------------------------------------------------------------------
  -- Legacy branch: preserve existing behavior exactly (task-status/email/etc.)
  -- ---------------------------------------------------------------------------
  if v_approval.user_id = v_user_id then
    raise exception 'self approval is not allowed';
  end if;

  if not public.approval_resources_owned_by(
    v_approval.user_id,
    v_approval.conversation_id,
    v_approval.task_id
  ) then
    raise exception 'approval not found';
  end if;

  if not public.user_can_review_approval(v_approval.user_id, v_user_id) then
    raise exception 'approval review is not allowed';
  end if;

  v_company_id := public.approval_company_id_for_reviewer(v_approval.id);
  if v_company_id is null then
    raise exception 'approval company context could not be resolved';
  end if;

  if v_approval.status = p_decision then
    return jsonb_build_object(
      'status', 'already_decided',
      'decision', v_approval.status,
      'approval', to_jsonb(v_approval),
      'auditEventId', null
    );
  end if;

  if v_approval.status <> 'pending' then
    return jsonb_build_object(
      'status', 'conflict',
      'decision', v_approval.status,
      'approval', to_jsonb(v_approval),
      'auditEventId', null
    );
  end if;

  if now() >= v_approval.expires_at then
    raise exception 'approval request has expired';
  end if;

  if p_decision = 'approved' then
    v_audit_action := 'tool_execution';
    v_audit_outcome := 'executed';
  else
    v_audit_action := 'tool_dispatch';
    v_audit_outcome := 'denied';
    v_error_code := 'approval_' || p_decision::text;
  end if;

  v_audit_details := v_details || jsonb_build_object(
    'approvalId', v_approval.id,
    'decision', p_decision::text,
    'toolName', v_approval.tool_name,
    'requesterUserId', v_approval.user_id
  );

  v_audit_id := public.record_audit_event(
    p_company_id => v_company_id,
    p_action => v_audit_action,
    p_outcome => v_audit_outcome,
    p_request_id => v_approval.request_id,
    p_tool_name => v_approval.tool_name,
    p_operation => v_approval.tool_name,
    p_approval_id => v_approval.id,
    p_error_code => v_error_code,
    p_details => v_audit_details
  );

  if v_audit_id is null then
    raise exception 'approval audit event could not be recorded';
  end if;

  update public.approvals
  set status = p_decision,
      decision_by = v_user_id::text,
      decision_by_user_id = v_user_id,
      decision_at = now(),
      updated_at = now()
  where id = v_approval.id;

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id;

  return jsonb_build_object(
    'status', 'decided',
    'decision', p_decision::text,
    'approval', to_jsonb(v_approval),
    'auditEventId', v_audit_id
  );
end;
$function$;

alter function public.decide_company_approval(uuid, approval_status, jsonb) owner to postgres;
revoke all on function public.decide_company_approval(uuid, approval_status, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.decide_company_approval(uuid, approval_status, jsonb) to authenticated, postgres;
