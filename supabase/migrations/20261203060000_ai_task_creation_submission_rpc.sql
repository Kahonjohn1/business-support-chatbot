-- Phase 2.2B.2B: confirm a saved task draft and submit it for human approval.
-- This RPC creates a pending approval only. It never creates or executes a task.

create or replace function public.submit_ai_task_creation_request(
  p_workflow_id uuid,
  p_draft_id uuid,
  p_expected_snapshot_hash text,
  p_expected_snapshot_version integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid;
  v_employee_role text;
  v_workflow public.assistant_workflows%rowtype;
  v_draft public.assistant_task_drafts%rowtype;
  v_approval public.approvals%rowtype;
  v_existing_approval_id uuid;
  v_project_status text;
  v_expected_snapshot jsonb;
  v_expected_hash text;
  v_now timestamptz := pg_catalog.now();
  v_expires_at timestamptz;
  v_audit_id uuid;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  select cm.company_id, ep.role::text
  into v_company_id, v_employee_role
  from public.company_memberships cm
  join public.employee_profiles ep on ep.id = cm.user_id
  where cm.user_id = v_user_id
    and cm.company_id = '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid
    and cm.status = 'active'
    and ep.status = 'active'
  limit 1;

  if not found then
    raise exception 'active Marque Technologies employee membership required';
  end if;

  if v_employee_role is null or v_employee_role not in ('staff', 'manager', 'admin') then
    raise exception 'staff, manager, or admin task submission permission required';
  end if;

  if p_workflow_id is null
    or p_draft_id is null
    or p_expected_snapshot_hash is null
    or p_expected_snapshot_version is null
  then
    raise exception 'workflow, draft, snapshot hash, and version are required';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_draft_id::text, 0)
  );

  -- Read the existing approval reference without taking a row lock. If this is
  -- a retry, lock rows in the same order used by decision and execution:
  -- approval, workflow, then draft.
  select w.* into v_workflow
  from public.assistant_workflows w
  where w.id = p_workflow_id
    and w.company_id = v_company_id
    and w.requester_user_id = v_user_id;

  if not found then
    raise exception 'workflow not found';
  end if;

  v_existing_approval_id := v_workflow.approval_id;
  if v_existing_approval_id is not null then
    select a.* into v_approval
    from public.approvals a
    where a.id = v_existing_approval_id
      and a.tool_name = 'request_task_creation'
      and a.workflow_id = p_workflow_id
      and a.draft_id = p_draft_id
      and a.company_id = v_company_id
      and a.user_id = v_user_id
    for update;

    if not found then
      raise exception 'task draft approval binding is inconsistent';
    end if;
  end if;

  select w.* into v_workflow
  from public.assistant_workflows w
  where w.id = p_workflow_id
    and w.company_id = v_company_id
    and w.requester_user_id = v_user_id
  for update;

  if not found or v_workflow.approval_id is distinct from v_existing_approval_id then
    raise exception 'workflow approval changed while submitting';
  end if;

  select d.* into v_draft
  from public.assistant_task_drafts d
  where d.id = p_draft_id
    and d.workflow_id = v_workflow.id
    and d.company_id = v_company_id
    and d.requester_user_id = v_user_id
  for update;

  if not found or v_workflow.current_draft_id is distinct from p_draft_id then
    raise exception 'current task draft not found';
  end if;

  if v_draft.snapshot_version < 1
    or v_draft.snapshot_version is distinct from p_expected_snapshot_version
    or v_draft.snapshot_hash is distinct from p_expected_snapshot_hash
  then
    raise exception 'task draft snapshot changed after confirmation';
  end if;

  v_expected_snapshot := pg_catalog.jsonb_build_object(
    'snapshotVersion', v_draft.snapshot_version,
    'workflowId', v_workflow.id,
    'draftId', v_draft.id,
    'companyId', v_company_id,
    'requesterUserId', v_user_id,
    'projectId', v_draft.project_id,
    'title', v_draft.title,
    'description', v_draft.description,
    'assigneeId', v_draft.assignee_id,
    'priority', v_draft.priority,
    'dueDate', v_draft.due_date
  );

  if v_draft.canonical_snapshot is distinct from v_expected_snapshot then
    raise exception 'stored task draft snapshot is inconsistent';
  end if;

  v_expected_hash := pg_catalog.encode(
    extensions.digest(
      pg_catalog.convert_to(v_expected_snapshot::text, 'UTF8'),
      'sha256'
    ),
    'hex'
  );
  if v_draft.snapshot_hash is distinct from v_expected_hash then
    raise exception 'stored task draft snapshot hash is invalid';
  end if;

  if v_workflow.approval_id is not null then
    if v_approval.id is distinct from v_workflow.approval_id
      or v_approval.workflow_id is distinct from v_workflow.id
      or v_approval.draft_id is distinct from v_draft.id
      or v_approval.company_id is distinct from v_company_id
      or v_approval.user_id is distinct from v_user_id
    then
      raise exception 'task draft approval binding is inconsistent';
    end if;
    if v_approval.status = 'pending'::public.approval_status
      and v_approval.expires_at <= v_now
    then
      raise exception 'approval request has expired';
    end if;
    if v_approval.status = 'pending'::public.approval_status
      and v_workflow.state = 'awaiting_approval'::public.assistant_workflow_state
      and v_draft.state = 'submitted'::public.assistant_task_draft_state
    then
      return pg_catalog.jsonb_build_object(
        'status', 'already_submitted',
        'approvalId', v_approval.id,
        'approvalRef', v_approval.approval_ref,
        'expiresAt', v_approval.expires_at,
        'snapshotVersion', v_draft.snapshot_version,
        'auditEventId', null
      );
    end if;
    raise exception 'task draft is no longer available for submission';
  end if;

  if v_workflow.state <> 'draft_prepared'::public.assistant_workflow_state
    or v_draft.state <> 'draft'::public.assistant_task_draft_state
    or v_draft.submitted_at is not null
  then
    raise exception 'task draft is no longer editable or submitable';
  end if;

  select p.status::text into v_project_status
  from public.projects p
  where p.id = v_draft.project_id
    and public.is_marque_project(p.id)
  for share;

  if not found or v_project_status is distinct from 'active' then
    raise exception 'active authorised Marque project required';
  end if;

  if v_draft.assignee_id = v_user_id then
    if not public.is_active_marque_employee(v_draft.assignee_id) then
      raise exception 'assignee must be an active Marque employee';
    end if;
  elsif not public.can_assign_task_to(v_draft.assignee_id) then
    raise exception 'assignee is no longer eligible under existing task assignment rules';
  end if;

  v_expires_at := v_now + interval '24 hours';

  update public.assistant_task_drafts
  set state = 'submitted'::public.assistant_task_draft_state,
      submitted_at = v_now,
      updated_at = v_now
  where id = v_draft.id
    and workflow_id = v_workflow.id
    and company_id = v_company_id
    and requester_user_id = v_user_id
    and state = 'draft'::public.assistant_task_draft_state
    and submitted_at is null;

  if not found then
    raise exception 'task draft is no longer editable';
  end if;

  update public.assistant_workflows
  set state = 'awaiting_approval'::public.assistant_workflow_state,
      updated_at = v_now
  where id = v_workflow.id
    and company_id = v_company_id
    and requester_user_id = v_user_id
    and current_draft_id = v_draft.id
    and state = 'draft_prepared'::public.assistant_workflow_state
    and approval_id is null;

  if not found then
    raise exception 'task draft workflow is no longer submitable';
  end if;

  insert into public.approvals (
    approval_ref,
    request_id,
    conversation_id,
    task_id,
    requested_by,
    tool_name,
    raw_arguments,
    summary,
    details,
    status,
    expires_at,
    user_id,
    company_id,
    workflow_id,
    draft_id
  )
  values (
    'appr_ai_task_' || pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''),
    'ai_task_creation_' || pg_catalog.gen_random_uuid()::text,
    null,
    null,
    v_user_id,
    'request_task_creation',
    v_draft.canonical_snapshot::text,
    'Task creation request: ' || v_draft.title,
    v_draft.canonical_snapshot || pg_catalog.jsonb_build_object(
      'source', 'employee_assistant',
      'snapshotHash', v_draft.snapshot_hash
    ),
    'pending'::public.approval_status,
    v_expires_at,
    v_user_id,
    v_company_id,
    v_workflow.id,
    v_draft.id
  )
  returning * into v_approval;

  update public.assistant_workflows
  set approval_id = v_approval.id,
      updated_at = v_now
  where id = v_workflow.id
    and company_id = v_company_id
    and requester_user_id = v_user_id
    and current_draft_id = v_draft.id
    and state = 'awaiting_approval'::public.assistant_workflow_state
    and approval_id is null;

  if not found then
    raise exception 'task draft approval could not be linked to its workflow';
  end if;

  v_audit_id := public.record_audit_event(
    p_company_id => v_company_id,
    p_action => 'tool_execution',
    p_outcome => 'executed'::public.audit_outcome,
    p_request_id => v_approval.request_id,
    p_tool_name => 'request_task_creation',
    p_operation => 'submit_ai_task_creation_request',
    p_permission_allowed => true,
    p_required_permission => 'tasks:manage',
    p_approval_id => v_approval.id,
    p_details => pg_catalog.jsonb_build_object(
      'workflowId', v_workflow.id,
      'draftId', v_draft.id,
      'approvalRef', v_approval.approval_ref,
      'snapshotVersion', v_draft.snapshot_version,
      'snapshotHash', v_draft.snapshot_hash
    )
  );

  if v_audit_id is null then
    raise exception 'task draft submission audit could not be recorded';
  end if;

  return pg_catalog.jsonb_build_object(
    'status', 'submitted',
    'approvalId', v_approval.id,
    'approvalRef', v_approval.approval_ref,
    'expiresAt', v_approval.expires_at,
    'snapshotVersion', v_draft.snapshot_version,
    'auditEventId', v_audit_id
  );
end;
$function$;

alter function public.submit_ai_task_creation_request(uuid, uuid, text, integer)
  owner to postgres;
revoke all on function public.submit_ai_task_creation_request(uuid, uuid, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.submit_ai_task_creation_request(uuid, uuid, text, integer)
  to authenticated;
