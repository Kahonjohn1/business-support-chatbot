-- Phase 2.2B.2A: trusted workflow and task-draft management.
-- No approval submission or task execution is performed in this phase.

create schema if not exists extensions authorization postgres;
create extension if not exists pgcrypto with schema extensions;

do $$
begin
  if pg_catalog.to_regprocedure('extensions.digest(bytea,text)') is null then
    raise exception 'pgcrypto digest(bytea,text) must be available in the extensions schema';
  end if;
end;
$$;

-- Keep workflow and draft mutations behind the trusted functions below.
revoke insert, update on public.assistant_workflows from authenticated;
revoke insert, update on public.assistant_task_drafts from authenticated;

create or replace function public.create_ai_task_creation_workflow()
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid;
  v_employee_role text;
  v_workflow_id uuid;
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

  if v_employee_role not in ('viewer', 'staff', 'manager', 'admin') then
    raise exception 'workspace access required';
  end if;

  insert into public.assistant_workflows (
    company_id,
    requester_user_id,
    state,
    missing_information,
    known_information
  )
  values (
    v_company_id,
    v_user_id,
    'requested'::public.assistant_workflow_state,
    '{}'::jsonb,
    '{}'::jsonb
  )
  returning id into v_workflow_id;

  return v_workflow_id;
end;
$function$;

alter function public.create_ai_task_creation_workflow() owner to postgres;
revoke all on function public.create_ai_task_creation_workflow()
  from public, anon, authenticated, service_role;
grant execute on function public.create_ai_task_creation_workflow() to authenticated;

create or replace function public.save_ai_task_creation_draft(
  p_workflow_id uuid,
  p_project_id uuid,
  p_title text,
  p_assignee_id uuid,
  p_priority text,
  p_description text default '',
  p_due_date date default null
)
returns public.assistant_task_drafts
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
  v_project_status text;
  v_description text := coalesce(p_description, '');
  v_snapshot jsonb;
  v_expected_snapshot jsonb;
  v_snapshot_version integer;
  v_draft_id uuid;
  v_snapshot_hash text;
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

  if v_employee_role not in ('viewer', 'staff', 'manager', 'admin') then
    raise exception 'workspace access required';
  end if;

  if p_workflow_id is null or p_project_id is null or p_assignee_id is null then
    raise exception 'workflow, project and assignee are required';
  end if;
  if p_title is null or pg_catalog.char_length(pg_catalog.btrim(p_title)) not between 3 and 160 then
    raise exception 'task title must be between 3 and 160 characters';
  end if;
  if pg_catalog.char_length(v_description) > 2000 then
    raise exception 'task description must be 2000 characters or fewer';
  end if;
  if p_priority is null or p_priority not in ('low', 'medium', 'high') then
    raise exception 'valid task priority required';
  end if;

  select w.* into v_workflow
  from public.assistant_workflows w
  where w.id = p_workflow_id
    and w.company_id = v_company_id
    and w.requester_user_id = v_user_id
  for update;

  if not found then
    raise exception 'workflow not found';
  end if;

  if v_workflow.approval_id is not null or v_workflow.executed_task_id is not null then
    raise exception 'workflow is no longer editable';
  end if;
  if v_workflow.state not in (
    'requested'::public.assistant_workflow_state,
    'awaiting_information'::public.assistant_workflow_state,
    'projects_searched'::public.assistant_workflow_state,
    'project_resolved'::public.assistant_workflow_state,
    'status_checked'::public.assistant_workflow_state,
    'draft_prepared'::public.assistant_workflow_state
  ) then
    raise exception 'workflow state does not allow draft preparation';
  end if;

  if v_workflow.current_draft_id is null and v_workflow.state = 'draft_prepared' then
    raise exception 'workflow draft binding is inconsistent';
  end if;
  if v_workflow.current_draft_id is not null and v_workflow.state <> 'draft_prepared' then
    raise exception 'workflow draft binding is inconsistent';
  end if;

  select p.status::text into v_project_status
  from public.projects p
  where p.id = p_project_id
    and public.is_marque_project(p.id)
  for share;

  if not found or v_project_status is distinct from 'active' then
    raise exception 'active authorised Marque project required';
  end if;

  if p_assignee_id = v_user_id then
    if not public.is_active_marque_employee(p_assignee_id) then
      raise exception 'assignee must be an active Marque employee';
    end if;
  elsif not public.can_assign_task_to(p_assignee_id) then
    raise exception 'assignee is not eligible under existing task assignment rules';
  end if;

  if v_workflow.current_draft_id is null then
    v_draft_id := pg_catalog.gen_random_uuid();
    v_snapshot_version := 1;
    v_snapshot := pg_catalog.jsonb_build_object(
      'snapshotVersion', v_snapshot_version,
      'workflowId', v_workflow.id,
      'draftId', v_draft_id,
      'companyId', v_company_id,
      'requesterUserId', v_user_id,
      'projectId', p_project_id,
      'title', pg_catalog.btrim(p_title),
      'description', pg_catalog.btrim(v_description),
      'assigneeId', p_assignee_id,
      'priority', p_priority,
      'dueDate', p_due_date
    );
    v_snapshot_hash := pg_catalog.encode(
      extensions.digest(
        pg_catalog.convert_to(v_snapshot::text, 'UTF8'),
        'sha256'
      ),
      'hex'
    );

    insert into public.assistant_task_drafts (
      id,
      workflow_id,
      company_id,
      requester_user_id,
      project_id,
      title,
      description,
      assignee_id,
      priority,
      due_date,
      state,
      canonical_snapshot,
      snapshot_hash,
      snapshot_version,
      submitted_at
    )
    values (
      v_draft_id,
      v_workflow.id,
      v_company_id,
      v_user_id,
      p_project_id,
      pg_catalog.btrim(p_title),
      pg_catalog.btrim(v_description),
      p_assignee_id,
      p_priority,
      p_due_date,
      'draft'::public.assistant_task_draft_state,
      v_snapshot,
      v_snapshot_hash,
      v_snapshot_version,
      null
    )
    returning * into v_draft;
  else
    select d.* into v_draft
    from public.assistant_task_drafts d
    where d.id = v_workflow.current_draft_id
      and d.workflow_id = v_workflow.id
      and d.company_id = v_company_id
      and d.requester_user_id = v_user_id
    for update;

    if not found then
      raise exception 'current draft binding is invalid';
    end if;
    if v_draft.state <> 'draft'::public.assistant_task_draft_state
      or v_draft.submitted_at is not null
    then
      raise exception 'draft is no longer editable';
    end if;
    if v_draft.snapshot_version < 1
      or v_draft.canonical_snapshot is distinct from pg_catalog.jsonb_build_object(
        'snapshotVersion', v_draft.snapshot_version,
        'workflowId', v_draft.workflow_id,
        'draftId', v_draft.id,
        'companyId', v_draft.company_id,
        'requesterUserId', v_draft.requester_user_id,
        'projectId', v_draft.project_id,
        'title', v_draft.title,
        'description', v_draft.description,
        'assigneeId', v_draft.assignee_id,
        'priority', v_draft.priority,
        'dueDate', v_draft.due_date
      )
    then
      raise exception 'stored draft snapshot is inconsistent';
    end if;
    if v_draft.snapshot_hash is distinct from pg_catalog.encode(
      extensions.digest(
        pg_catalog.convert_to(v_draft.canonical_snapshot::text, 'UTF8'),
        'sha256'
      ),
      'hex'
    ) then
      raise exception 'stored draft snapshot hash is invalid';
    end if;
    if v_draft.snapshot_version = 2147483647 then
      raise exception 'draft snapshot version limit reached';
    end if;

    v_snapshot_version := v_draft.snapshot_version + 1;
    v_snapshot := pg_catalog.jsonb_build_object(
      'snapshotVersion', v_snapshot_version,
      'workflowId', v_workflow.id,
      'draftId', v_draft.id,
      'companyId', v_company_id,
      'requesterUserId', v_user_id,
      'projectId', p_project_id,
      'title', pg_catalog.btrim(p_title),
      'description', pg_catalog.btrim(v_description),
      'assigneeId', p_assignee_id,
      'priority', p_priority,
      'dueDate', p_due_date
    );
    v_snapshot_hash := pg_catalog.encode(
      extensions.digest(
        pg_catalog.convert_to(v_snapshot::text, 'UTF8'),
        'sha256'
      ),
      'hex'
    );

    update public.assistant_task_drafts d
    set project_id = p_project_id,
        title = pg_catalog.btrim(p_title),
        description = pg_catalog.btrim(v_description),
        assignee_id = p_assignee_id,
        priority = p_priority,
        due_date = p_due_date,
        canonical_snapshot = v_snapshot,
        snapshot_hash = v_snapshot_hash,
        snapshot_version = v_snapshot_version,
        updated_at = pg_catalog.now()
    where d.id = v_draft.id
    returning * into v_draft;
  end if;

  update public.assistant_workflows w
  set selected_project_id = p_project_id,
      current_draft_id = v_draft.id,
      state = 'draft_prepared'::public.assistant_workflow_state,
      updated_at = pg_catalog.now()
  where w.id = v_workflow.id
    and w.company_id = v_company_id
    and w.requester_user_id = v_user_id;

  if not found then
    raise exception 'workflow draft could not be saved';
  end if;

  return v_draft;
end;
$function$;

alter function public.save_ai_task_creation_draft(uuid, uuid, text, uuid, text, text, date)
  owner to postgres;
revoke all on function public.save_ai_task_creation_draft(uuid, uuid, text, uuid, text, text, date)
  from public, anon, authenticated, service_role;
grant execute on function public.save_ai_task_creation_draft(uuid, uuid, text, uuid, text, text, date)
  to authenticated;
