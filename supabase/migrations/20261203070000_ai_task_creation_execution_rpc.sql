-- Phase 2.2B.3: execute an approved AI task draft atomically.
-- This migration does not relax RLS or change legacy approval execution paths.

alter table public.assistant_task_drafts
  add column if not exists executed_task_id uuid;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.assistant_task_drafts'::regclass
      and conname = 'assistant_task_drafts_executed_task_id_fkey'
  ) then
    alter table public.assistant_task_drafts
      add constraint assistant_task_drafts_executed_task_id_fkey
      foreign key (executed_task_id) references public.tasks(id) on delete restrict;
  end if;
end
$$;

create unique index if not exists assistant_task_drafts_executed_task_id_uidx
  on public.assistant_task_drafts (executed_task_id)
  where executed_task_id is not null;

alter table public.approvals
  drop constraint if exists approvals_ai_task_creation_binding_check;

alter table public.approvals
  add constraint approvals_ai_task_creation_binding_check
  check (
    (
      tool_name = 'request_task_creation'
      and company_id is not null
      and workflow_id is not null
      and draft_id is not null
      and (
        (status = 'executed'::public.approval_status and task_id is not null)
        or
        (status <> 'executed'::public.approval_status and task_id is null)
      )
    )
    or
    (
      tool_name <> 'request_task_creation'
      and workflow_id is null
      and draft_id is null
    )
  );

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
  v_expected_snapshot jsonb;
  v_expected_hash text;
  v_is_executed boolean;
begin
  if p_approval.tool_name <> 'request_task_creation' then
    return false;
  end if;
  if p_approval.company_id is distinct from v_marque_company_id
    or p_approval.workflow_id is null
    or p_approval.draft_id is null
    or p_approval.user_id is null
  then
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

  if p_approval.user_id is distinct from v_workflow.requester_user_id
    or p_approval.user_id is distinct from v_draft.requester_user_id
    or p_approval.company_id is distinct from v_workflow.company_id
    or p_approval.company_id is distinct from v_draft.company_id
    or p_approval.workflow_id is distinct from v_draft.workflow_id
    or p_approval.draft_id is distinct from v_workflow.current_draft_id
    or p_approval.workflow_id is distinct from v_workflow.id
  then
    return false;
  end if;

  v_snapshot := v_draft.canonical_snapshot;
  if jsonb_typeof(v_snapshot) <> 'object' or v_draft.snapshot_version < 1 then
    return false;
  end if;
  v_expected_snapshot := pg_catalog.jsonb_build_object(
    'snapshotVersion', v_draft.snapshot_version,
    'workflowId', v_workflow.id,
    'draftId', v_draft.id,
    'companyId', v_draft.company_id,
    'requesterUserId', v_draft.requester_user_id,
    'projectId', v_draft.project_id,
    'title', v_draft.title,
    'description', v_draft.description,
    'assigneeId', v_draft.assignee_id,
    'priority', v_draft.priority,
    'dueDate', v_draft.due_date
  );
  if v_snapshot is distinct from v_expected_snapshot then
    return false;
  end if;

  v_expected_hash := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(v_expected_snapshot::text, 'UTF8'),
      'sha256'
    ),
    'hex'
  );
  if v_draft.snapshot_hash is distinct from v_expected_hash
    or p_approval.raw_arguments is distinct from v_snapshot::text
    or p_approval.details ->> 'snapshotHash' is distinct from v_expected_hash
  then
    return false;
  end if;

  v_is_executed := p_approval.status = 'executed'::public.approval_status;
  if v_is_executed then
    if p_approval.task_id is null
      or v_draft.executed_task_id is distinct from p_approval.task_id
      or v_workflow.executed_task_id is distinct from p_approval.task_id
      or v_draft.state <> 'executed'::public.assistant_task_draft_state
      or v_workflow.state <> 'executed'::public.assistant_workflow_state
    then
      return false;
    end if;
  elsif p_approval.task_id is not null
    or v_draft.executed_task_id is not null
    or v_workflow.executed_task_id is not null
  then
    return false;
  end if;

  if p_approval.status = 'pending'::public.approval_status then
    return v_draft.state = 'submitted'::public.assistant_task_draft_state
      and v_workflow.state = 'awaiting_approval'::public.assistant_workflow_state;
  elsif p_approval.status = 'approved'::public.approval_status then
    return v_draft.state = 'approved'::public.assistant_task_draft_state
      and v_workflow.state = 'approved'::public.assistant_workflow_state;
  elsif p_approval.status = 'rejected'::public.approval_status then
    return v_draft.state = 'rejected'::public.assistant_task_draft_state
      and v_workflow.state = 'rejected'::public.assistant_workflow_state;
  elsif p_approval.status = 'expired'::public.approval_status then
    return v_draft.state in (
        'submitted'::public.assistant_task_draft_state,
        'expired'::public.assistant_task_draft_state
      )
      and v_workflow.state in (
        'awaiting_approval'::public.assistant_workflow_state,
        'expired'::public.assistant_workflow_state
      );
  elsif p_approval.status = 'executing'::public.approval_status then
    return v_draft.state = 'executing'::public.assistant_task_draft_state
      and v_workflow.state = 'executing'::public.assistant_workflow_state;
  elsif p_approval.status = 'failed'::public.approval_status then
    return v_draft.state = 'failed'::public.assistant_task_draft_state
      and v_workflow.state = 'failed'::public.assistant_workflow_state;
  end if;

  return v_is_executed;
end;
$function$;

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
begin
  if not v_is_ai_tool and not v_was_ai_tool then
    return new;
  end if;

  if v_was_ai_tool and new.tool_name is distinct from old.tool_name then
    raise exception 'request_task_creation approval tool_name is immutable';
  end if;
  if new.company_id is null or new.workflow_id is null or new.draft_id is null or new.user_id is null then
    raise exception 'request_task_creation approval binding is invalid';
  end if;

  if tg_op = 'UPDATE' then
    if new.company_id is distinct from old.company_id
      or new.workflow_id is distinct from old.workflow_id
      or new.draft_id is distinct from old.draft_id
      or new.user_id is distinct from old.user_id
    then
      raise exception 'request_task_creation approval binding fields are immutable';
    end if;

    if old.task_id is not null and new.task_id is distinct from old.task_id then
      raise exception 'request_task_creation task linkage is immutable';
    end if;
    if old.task_id is null and new.task_id is not null then
      if old.status <> 'executing'::public.approval_status
        or new.status <> 'executed'::public.approval_status
        or not public.user_can_review_ai_task_creation(
          new.company_id,
          new.user_id,
          auth.uid()
        )
      then
        raise exception 'request_task_creation task linkage requires an authorised execution';
      end if;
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
    or new.company_id is distinct from v_workflow.company_id
    or new.company_id is distinct from v_draft.company_id
    or new.user_id is distinct from v_workflow.requester_user_id
    or new.user_id is distinct from v_draft.requester_user_id
  then
    raise exception 'request_task_creation approval binding mismatch';
  end if;
  if not public.approval_ai_task_creation_ownership_valid(new) then
    raise exception 'request_task_creation approval ownership validation failed';
  end if;

  return new;
end;
$function$;

create or replace function public.protect_approval_identity()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.approval_ref is distinct from old.approval_ref
    or new.request_id is distinct from old.request_id
    or new.tool_name is distinct from old.tool_name
    or new.raw_arguments is distinct from old.raw_arguments
    or new.summary is distinct from old.summary
    or new.details is distinct from old.details
    or new.created_at is distinct from old.created_at
    or new.expires_at is distinct from old.expires_at
  then
    raise exception 'approval request fields cannot be changed';
  end if;

  if new.requested_by is distinct from old.requested_by
    and not (
      new.requested_by is null
      and old.requested_by is not null
      and current_user::text not in ('anon', 'authenticated')
      and auth.uid() is null
    )
  then
    raise exception 'approval request fields cannot be changed';
  end if;

  if new.conversation_id is distinct from old.conversation_id
    and not (
      new.conversation_id is null
      and old.conversation_id is not null
      and new.task_id is not distinct from old.task_id
    )
  then
    raise exception 'approval request fields cannot be changed';
  end if;

  if new.task_id is distinct from old.task_id
    and not (
      old.tool_name = 'request_task_creation'
      and old.task_id is null
      and new.task_id is not null
      and old.status = 'executing'::public.approval_status
      and new.status = 'executed'::public.approval_status
    )
  then
    raise exception 'approval request fields cannot be changed';
  end if;

  if old.decision_by is not null and new.decision_by is distinct from old.decision_by then
    raise exception 'approval decision text cannot be changed';
  end if;

  return new;
end;
$function$;

create or replace function public.execute_approved_ai_task_creation(
  p_approval_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_executor_id uuid := auth.uid();
  v_executor_company_id uuid;
  v_executor_role text;
  v_requester_role text;
  v_approval public.approvals%rowtype;
  v_workflow public.assistant_workflows%rowtype;
  v_draft public.assistant_task_drafts%rowtype;
  v_project_status text;
  v_task public.tasks%rowtype;
  v_task_code text;
  v_expected_snapshot jsonb;
  v_expected_hash text;
  v_failure_code text;
  v_failure_reason text;
  v_audit_id uuid;
  v_now timestamptz := pg_catalog.now();
begin
  if v_executor_id is null then
    raise exception 'authentication required';
  end if;
  if p_approval_id is null then
    raise exception 'approval id is required';
  end if;

  select cm.company_id, ep.role::text
  into v_executor_company_id, v_executor_role
  from public.company_memberships cm
  join public.employee_profiles ep on ep.id = cm.user_id
  where cm.user_id = v_executor_id
    and cm.company_id = '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid
    and cm.status = 'active'
    and ep.status = 'active'
  limit 1;
  if not found
    or v_executor_role is null
    or v_executor_role not in ('manager', 'admin')
  then
    raise exception 'approval review permission required';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_approval_id::text, 0)
  );

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;
  if not found or v_approval.tool_name <> 'request_task_creation' then
    raise exception 'AI task-creation approval not found';
  end if;
  if v_approval.company_id is distinct from v_executor_company_id
    or not public.approval_ai_task_creation_ownership_valid(v_approval)
  then
    raise exception 'AI task-creation approval binding is invalid';
  end if;
  if v_approval.user_id = v_executor_id
    or not public.user_can_review_ai_task_creation_approval(v_approval.id, v_executor_id)
  then
    raise exception 'approval review permission required; self approval is not allowed';
  end if;

  select w.* into v_workflow
  from public.assistant_workflows w
  where w.id = v_approval.workflow_id
    and w.company_id = v_approval.company_id
    and w.requester_user_id = v_approval.user_id
    and w.approval_id = v_approval.id
    and w.current_draft_id = v_approval.draft_id
  for update;
  if not found then
    raise exception 'AI task-creation workflow binding is invalid';
  end if;

  select d.* into v_draft
  from public.assistant_task_drafts d
  where d.id = v_approval.draft_id
    and d.workflow_id = v_workflow.id
    and d.company_id = v_approval.company_id
    and d.requester_user_id = v_approval.user_id
  for update;
  if not found then
    raise exception 'AI task-creation draft binding is invalid';
  end if;

  if v_approval.status = 'executed'::public.approval_status then
    select t.* into v_task
    from public.tasks t
    where t.id = v_approval.task_id;
    if not found or v_task.id is distinct from v_workflow.executed_task_id then
      raise exception 'executed approval task linkage is inconsistent';
    end if;
    return pg_catalog.jsonb_build_object(
      'status', 'already_executed',
      'approvalStatus', 'executed',
      'taskId', v_approval.task_id,
      'taskCode', v_task.task_code,
      'auditEventId', v_approval.execution_result ->> 'auditEventId',
      'verified', true
    );
  end if;

  if v_approval.status = 'rejected'::public.approval_status then
    v_audit_id := public.record_audit_event(
      p_company_id => v_approval.company_id,
      p_action => 'tool_dispatch',
      p_outcome => 'denied'::public.audit_outcome,
      p_request_id => v_approval.request_id,
      p_tool_name => v_approval.tool_name,
      p_operation => 'execute_ai_task_creation',
      p_approval_id => v_approval.id,
      p_error_code => 'approval_rejected',
      p_details => pg_catalog.jsonb_build_object('draftId', v_approval.draft_id)
    );
    if v_audit_id is null then
      raise exception 'AI task-creation rejection audit could not be recorded';
    end if;
    return pg_catalog.jsonb_build_object(
      'status', 'rejected',
      'approvalStatus', 'rejected',
      'taskId', null,
      'auditEventId', v_audit_id
    );
  end if;

  if v_approval.status = 'expired'::public.approval_status
    or pg_catalog.now() >= v_approval.expires_at
  then
    v_audit_id := public.record_audit_event(
      p_company_id => v_approval.company_id,
      p_action => 'tool_dispatch',
      p_outcome => 'denied'::public.audit_outcome,
      p_request_id => v_approval.request_id,
      p_tool_name => v_approval.tool_name,
      p_operation => 'execute_ai_task_creation',
      p_approval_id => v_approval.id,
      p_error_code => 'approval_expired',
      p_details => pg_catalog.jsonb_build_object('draftId', v_approval.draft_id)
    );
    if v_audit_id is null then
      raise exception 'AI task-creation expiry audit could not be recorded';
    end if;
    return pg_catalog.jsonb_build_object(
      'status', 'expired',
      'approvalStatus', v_approval.status,
      'taskId', null,
      'auditEventId', v_audit_id
    );
  end if;

  if v_approval.status <> 'approved'::public.approval_status then
    v_audit_id := public.record_audit_event(
      p_company_id => v_approval.company_id,
      p_action => 'tool_dispatch',
      p_outcome => 'denied'::public.audit_outcome,
      p_request_id => v_approval.request_id,
      p_tool_name => v_approval.tool_name,
      p_operation => 'execute_ai_task_creation',
      p_approval_id => v_approval.id,
      p_error_code => 'approval_not_approved',
      p_details => pg_catalog.jsonb_build_object('draftId', v_approval.draft_id)
    );
    if v_audit_id is null then
      raise exception 'AI task-creation decision audit could not be recorded';
    end if;
    return pg_catalog.jsonb_build_object(
      'status', 'not_approved',
      'approvalStatus', v_approval.status,
      'taskId', null,
      'auditEventId', v_audit_id
    );
  end if;

  if v_workflow.state <> 'approved'::public.assistant_workflow_state
    or v_draft.state <> 'approved'::public.assistant_task_draft_state
    or v_draft.submitted_at is null
    or v_draft.executed_task_id is not null
    or v_workflow.executed_task_id is not null
    or v_approval.task_id is not null
  then
    raise exception 'AI task-creation approval is not executable';
  end if;

  v_expected_snapshot := pg_catalog.jsonb_build_object(
    'snapshotVersion', v_draft.snapshot_version,
    'workflowId', v_workflow.id,
    'draftId', v_draft.id,
    'companyId', v_approval.company_id,
    'requesterUserId', v_approval.user_id,
    'projectId', v_draft.project_id,
    'title', v_draft.title,
    'description', v_draft.description,
    'assigneeId', v_draft.assignee_id,
    'priority', v_draft.priority,
    'dueDate', v_draft.due_date
  );
  v_expected_hash := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(v_expected_snapshot::text, 'UTF8'),
      'sha256'
    ),
    'hex'
  );
  if v_draft.canonical_snapshot is distinct from v_expected_snapshot
    or v_draft.snapshot_hash is distinct from v_expected_hash
    or v_approval.raw_arguments is distinct from v_expected_snapshot::text
    or v_approval.details ->> 'snapshotHash' is distinct from v_expected_hash
  then
    raise exception 'AI task-creation approval snapshot is invalid';
  end if;

  select ep.role::text into v_requester_role
  from public.employee_profiles ep
  join public.company_memberships cm on cm.user_id = ep.id
  where ep.id = v_approval.user_id
    and ep.status = 'active'
    and cm.company_id = v_approval.company_id
    and cm.status = 'active'
  limit 1;
  if not found or v_requester_role not in ('staff', 'manager', 'admin') then
    v_failure_code := 'requester_not_eligible';
  end if;

  select p.status::text into v_project_status
  from public.projects p
  where p.id = v_draft.project_id
    and public.is_marque_project(p.id)
  for share;
  if not found
    or v_project_status is distinct from 'active'
    or v_workflow.selected_project_id is distinct from v_draft.project_id
  then
    v_failure_code := 'project_not_active_or_authorized';
  end if;

  if not public.is_active_marque_employee(v_draft.assignee_id)
    or (
      v_draft.assignee_id <> v_approval.user_id
      and not public.is_marque_manager_admin(v_approval.user_id)
    )
  then
    v_failure_code := 'assignee_not_eligible';
  end if;

  if v_draft.priority is null
    or v_draft.priority not in ('low', 'medium', 'high')
  then
    v_failure_code := 'invalid_task_priority';
  end if;

  update public.assistant_task_drafts
  set state = 'executing'::public.assistant_task_draft_state,
      updated_at = v_now
  where id = v_draft.id
    and state = 'approved'::public.assistant_task_draft_state
    and executed_task_id is null;
  if not found then
    raise exception 'AI task-creation draft changed before execution';
  end if;

  update public.assistant_workflows
  set state = 'executing'::public.assistant_workflow_state,
      updated_at = v_now
  where id = v_workflow.id
    and state = 'approved'::public.assistant_workflow_state
    and executed_task_id is null;
  if not found then
    raise exception 'AI task-creation workflow changed before execution';
  end if;

  update public.approvals
  set status = 'executing'::public.approval_status,
      execution_started_at = v_now,
      updated_at = v_now
  where id = v_approval.id
    and status = 'approved'::public.approval_status
    and task_id is null;
  if not found then
    raise exception 'AI task-creation approval changed before execution';
  end if;

  begin
    if v_failure_code is not null then
      raise exception 'approved task failed execution validation';
    end if;

    v_task_code := 'TASK-' || pg_catalog.upper(
      pg_catalog.substr(
        pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''),
        1,
        8
      )
    );

    insert into public.tasks (
      task_code,
      title,
      description,
      project_id,
      status,
      priority,
      assignee_id,
      user_id,
      created_by,
      due_date
    )
    values (
      v_task_code,
      v_draft.title,
      v_draft.description,
      v_draft.project_id,
      'todo'::public.task_status,
      v_draft.priority::public.task_priority,
      v_draft.assignee_id,
      v_executor_id,
      v_executor_id,
      v_draft.due_date
    )
    returning * into v_task;

    select t.* into v_task
    from public.tasks t
    where t.id = v_task.id
    for update;
    if not found
      or v_task.project_id is distinct from v_draft.project_id
      or v_task.title is distinct from v_draft.title
      or v_task.description is distinct from v_draft.description
      or v_task.assignee_id is distinct from v_draft.assignee_id
      or v_task.priority::text is distinct from v_draft.priority
      or v_task.due_date is distinct from v_draft.due_date
      or v_task.task_code is distinct from v_task_code
      or v_task.status is distinct from 'todo'::public.task_status
      or v_task.user_id is distinct from v_executor_id
      or v_task.created_by is distinct from v_executor_id
    then
      raise exception 'created task does not match the approved draft';
    end if;

    update public.assistant_task_drafts
    set state = 'executed'::public.assistant_task_draft_state,
        executed_task_id = v_task.id,
        updated_at = pg_catalog.now()
    where id = v_draft.id
      and state = 'executing'::public.assistant_task_draft_state
      and executed_task_id is null;
    if not found then
      raise exception 'task draft execution link could not be saved';
    end if;

    update public.assistant_workflows
    set state = 'executed'::public.assistant_workflow_state,
        executed_task_id = v_task.id,
        updated_at = pg_catalog.now()
    where id = v_workflow.id
      and state = 'executing'::public.assistant_workflow_state
      and executed_task_id is null;
    if not found then
      raise exception 'task workflow execution link could not be saved';
    end if;

    v_audit_id := public.record_audit_event(
      p_company_id => v_approval.company_id,
      p_action => 'tool_execution',
      p_outcome => 'executed'::public.audit_outcome,
      p_request_id => v_approval.request_id,
      p_tool_name => v_approval.tool_name,
      p_operation => 'execute_ai_task_creation',
      p_approval_id => v_approval.id,
      p_details => pg_catalog.jsonb_build_object(
        'workflowId', v_workflow.id,
        'draftId', v_draft.id,
        'taskId', v_task.id,
        'taskCode', v_task.task_code,
        'projectId', v_draft.project_id,
        'snapshotVersion', v_draft.snapshot_version,
        'snapshotHash', v_draft.snapshot_hash,
        'verified', true
      )
    );
    if v_audit_id is null then
      raise exception 'AI task-creation execution audit could not be recorded';
    end if;

    update public.approvals
    set status = 'executed'::public.approval_status,
        task_id = v_task.id,
        execution_completed_at = pg_catalog.now(),
        execution_result = pg_catalog.jsonb_build_object(
          'verified', true,
          'taskId', v_task.id,
          'taskCode', v_task.task_code,
          'workflowId', v_workflow.id,
          'draftId', v_draft.id,
          'auditEventId', v_audit_id
        ),
        updated_at = pg_catalog.now()
    where id = v_approval.id
      and status = 'executing'::public.approval_status
      and task_id is null;
    if not found then
      raise exception 'approval execution result could not be saved';
    end if;

    return pg_catalog.jsonb_build_object(
      'status', 'executed',
      'approvalStatus', 'executed',
      'taskId', v_task.id,
      'taskCode', v_task.task_code,
      'auditEventId', v_audit_id,
      'verified', true
    );
  exception
    when others then
      if v_failure_code is null then
        v_failure_code := 'task_creation_failed';
      end if;
      if v_failure_code = 'requester_not_eligible' then
        v_failure_reason := 'The requester is no longer eligible to create this task.';
      elsif v_failure_code = 'project_not_active_or_authorized' then
        v_failure_reason := 'The approved project is no longer active or authorised.';
      elsif v_failure_code = 'assignee_not_eligible' then
        v_failure_reason := 'The approved assignee is no longer eligible for this task.';
      elsif v_failure_code = 'invalid_task_priority' then
        v_failure_reason := 'The approved task priority is invalid.';
      else
        v_failure_reason := 'The approved task could not be created.';
      end if;

      update public.assistant_task_drafts
      set state = 'failed'::public.assistant_task_draft_state,
          updated_at = pg_catalog.now()
      where id = v_draft.id
        and state = 'executing'::public.assistant_task_draft_state
        and executed_task_id is null;

      update public.assistant_workflows
      set state = 'failed'::public.assistant_workflow_state,
          failure_code = v_failure_code,
          failure_reason = v_failure_reason,
          updated_at = pg_catalog.now()
      where id = v_workflow.id
        and state = 'executing'::public.assistant_workflow_state
        and executed_task_id is null;

      v_audit_id := public.record_audit_event(
        p_company_id => v_approval.company_id,
        p_action => 'tool_execution',
        p_outcome => 'failed'::public.audit_outcome,
        p_request_id => v_approval.request_id,
        p_tool_name => v_approval.tool_name,
        p_operation => 'execute_ai_task_creation',
        p_approval_id => v_approval.id,
        p_error_code => v_failure_code,
        p_details => pg_catalog.jsonb_build_object(
          'workflowId', v_workflow.id,
          'draftId', v_draft.id,
          'snapshotVersion', v_draft.snapshot_version,
          'snapshotHash', v_draft.snapshot_hash,
          'taskCreated', false
        )
      );
      if v_audit_id is null then
        raise exception 'AI task-creation failure audit could not be recorded';
      end if;

      update public.approvals
      set status = 'failed'::public.approval_status,
          task_id = null,
          execution_completed_at = pg_catalog.now(),
          execution_result = pg_catalog.jsonb_build_object(
            'verified', false,
            'taskCreated', false,
            'errorCode', v_failure_code,
            'auditEventId', v_audit_id
          ),
          failure_reason = v_failure_reason,
          updated_at = pg_catalog.now()
      where id = v_approval.id
        and status = 'executing'::public.approval_status
        and task_id is null;
      if not found then
        raise exception 'AI task-creation failure state could not be saved';
      end if;

      return pg_catalog.jsonb_build_object(
        'status', 'failed',
        'approvalStatus', 'failed',
        'taskId', null,
        'errorCode', v_failure_code,
        'message', v_failure_reason,
        'auditEventId', v_audit_id,
        'verified', false
      );
  end;
end;
$function$;

alter function public.approval_ai_task_creation_ownership_valid(public.approvals)
  owner to postgres;
alter function public.protect_ai_task_creation_approval_bindings()
  owner to postgres;
alter function public.protect_approval_identity()
  owner to postgres;
alter function public.execute_approved_ai_task_creation(uuid)
  owner to postgres;

revoke all on function public.approval_ai_task_creation_ownership_valid(public.approvals)
  from public, anon, authenticated, service_role;
revoke all on function public.protect_ai_task_creation_approval_bindings()
  from public, anon, authenticated, service_role;
revoke all on function public.protect_approval_identity()
  from public, anon, authenticated, service_role;
revoke all on function public.execute_approved_ai_task_creation(uuid)
  from public, anon, authenticated, service_role;

grant execute on function public.approval_ai_task_creation_ownership_valid(public.approvals)
  to postgres, service_role;
grant execute on function public.protect_ai_task_creation_approval_bindings()
  to postgres, service_role;
grant execute on function public.protect_approval_identity()
  to postgres, service_role;
grant execute on function public.execute_approved_ai_task_creation(uuid)
  to authenticated;
