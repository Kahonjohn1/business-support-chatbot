-- Phase 2.2A security corrections: additive hardening for AI task-creation
-- workflow/draft foundations. No SQL execution/apply in this phase.
--
-- Corrections address:
-- 1) authenticated direct-write bypass risk on workflow/draft tables
-- 2) reviewer access scope/status/binding tightening
-- 3) workflow/draft/project/approval relationship integrity
-- 4) additive protection for AI approval binding columns
--
-- Existing approval functions/RPCs and legacy approval behavior remain unchanged.

-- -----------------------------------------------------------------------------
-- 1) Authenticated write restrictions
-- -----------------------------------------------------------------------------
-- App/server access patterns inspected: no runtime references to
-- assistant_workflows/assistant_task_drafts exist; server uses authenticated
-- session client or admin/service-role client (src/lib/supabase/server.ts,
-- src/lib/supabase/admin.ts). Mutations for these tables are intended to be
-- server-controlled in later phases, so revoking authenticated INSERT/UPDATE is
-- safe for current runtime.

revoke insert, update on public.assistant_workflows from authenticated;
revoke insert, update on public.assistant_task_drafts from authenticated;

-- Remove requester draft-mutation policies; requester/reviewer SELECT policies
-- are replaced below with tightened definitions.
drop policy if exists assistant_workflows_insert_requester on public.assistant_workflows;
drop policy if exists assistant_workflows_update_requester_draft_only on public.assistant_workflows;
drop policy if exists assistant_task_drafts_insert_requester on public.assistant_task_drafts;
drop policy if exists assistant_task_drafts_update_requester_draft_only on public.assistant_task_drafts;
drop policy if exists assistant_workflows_select_requester_or_reviewer on public.assistant_workflows;
drop policy if exists assistant_task_drafts_select_requester_or_reviewer on public.assistant_task_drafts;

-- -----------------------------------------------------------------------------
-- 2) Company-aware reviewer helper (additive; does not replace existing helper)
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

revoke all on function public.user_can_review_ai_task_creation(uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.user_can_review_ai_task_creation(uuid, uuid, uuid)
  to authenticated, postgres, service_role;

-- -----------------------------------------------------------------------------
-- 3) Relationship integrity helpers/triggers
-- -----------------------------------------------------------------------------
create or replace function public.assistant_workflow_current_draft_is_valid()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_draft_workflow_id uuid;
  v_draft_company_id uuid;
  v_draft_requester_user_id uuid;
begin
  if new.current_draft_id is null then
    return new;
  end if;

  select d.workflow_id, d.company_id, d.requester_user_id
  into v_draft_workflow_id, v_draft_company_id, v_draft_requester_user_id
  from public.assistant_task_drafts d
  where d.id = new.current_draft_id;

  if not found then
    raise exception 'assistant workflow current draft not found';
  end if;

  if v_draft_workflow_id is distinct from new.id then
    raise exception 'assistant workflow current draft must belong to the same workflow';
  end if;

  if v_draft_company_id is distinct from new.company_id then
    raise exception 'assistant workflow current draft company mismatch';
  end if;

  if v_draft_requester_user_id is distinct from new.requester_user_id then
    raise exception 'assistant workflow current draft requester mismatch';
  end if;

  return new;
end;
$function$;

create or replace function public.assistant_task_draft_project_is_valid()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_project_ok boolean;
begin
  -- Project must be in authorised Marque project scope. Current project schema has
  -- no company_id column; Marque scope is enforced by is_marque_project(), which
  -- verifies project ownership by an active Marque employee/company member.
  select exists (
    select 1
    from public.projects p
    where p.id = new.project_id
      and public.is_marque_project(p.id)
  ) into v_project_ok;

  if not coalesce(v_project_ok, false) then
    raise exception 'assistant task draft project must be an authorised Marque project';
  end if;

  return new;
end;
$function$;

create or replace function public.assistant_workflow_selected_project_is_valid()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.selected_project_id is null then
    return new;
  end if;

  if not public.is_marque_project(new.selected_project_id) then
    raise exception 'assistant workflow selected project must be an authorised Marque project';
  end if;

  return new;
end;
$function$;

create or replace function public.assistant_workflow_immutable_fields()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.id is distinct from old.id
    or new.company_id is distinct from old.company_id
    or new.requester_user_id is distinct from old.requester_user_id
    or new.created_at is distinct from old.created_at
  then
    raise exception 'assistant workflow identity fields are immutable';
  end if;

  return new;
end;
$function$;

create or replace function public.assistant_task_draft_immutable_fields()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.id is distinct from old.id
    or new.workflow_id is distinct from old.workflow_id
    or new.company_id is distinct from old.company_id
    or new.requester_user_id is distinct from old.requester_user_id
    or new.created_at is distinct from old.created_at
  then
    raise exception 'assistant task draft identity fields are immutable';
  end if;

  return new;
end;
$function$;

create or replace function public.protect_ai_task_creation_approval_bindings()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_workflow_company_id uuid;
  v_workflow_requester_user_id uuid;
  v_workflow_current_draft_id uuid;
  v_draft_workflow_id uuid;
  v_draft_company_id uuid;
  v_draft_requester_user_id uuid;
begin
  if new.tool_name <> 'request_task_creation' then
    return new;
  end if;

  -- Keep pre-execution rule in this phase; do not relax task_id rule.
  if new.company_id is null or new.workflow_id is null or new.draft_id is null or new.task_id is not null then
    raise exception 'request_task_creation approval binding is invalid';
  end if;

  if tg_op = 'UPDATE' then
    if new.company_id is distinct from old.company_id
      or new.workflow_id is distinct from old.workflow_id
      or new.draft_id is distinct from old.draft_id
    then
      raise exception 'request_task_creation approval binding fields are immutable';
    end if;
  end if;

  select w.company_id, w.requester_user_id, w.current_draft_id
  into v_workflow_company_id, v_workflow_requester_user_id, v_workflow_current_draft_id
  from public.assistant_workflows w
  where w.id = new.workflow_id;

  if not found then
    raise exception 'request_task_creation approval workflow not found';
  end if;

  select d.workflow_id, d.company_id, d.requester_user_id
  into v_draft_workflow_id, v_draft_company_id, v_draft_requester_user_id
  from public.assistant_task_drafts d
  where d.id = new.draft_id;

  if not found then
    raise exception 'request_task_creation approval draft not found';
  end if;

  if v_draft_workflow_id is distinct from new.workflow_id then
    raise exception 'request_task_creation approval draft/workflow mismatch';
  end if;

  if v_workflow_current_draft_id is distinct from new.draft_id then
    raise exception 'request_task_creation approval must reference workflow current draft';
  end if;

  if new.company_id is distinct from v_workflow_company_id
    or new.company_id is distinct from v_draft_company_id
  then
    raise exception 'request_task_creation approval company mismatch';
  end if;

  if new.user_id is distinct from v_workflow_requester_user_id
    or new.user_id is distinct from v_draft_requester_user_id
  then
    raise exception 'request_task_creation approval requester mismatch';
  end if;

  return new;
end;
$function$;

revoke all on function public.assistant_workflow_current_draft_is_valid() from public, anon, authenticated, service_role;
revoke all on function public.assistant_task_draft_project_is_valid() from public, anon, authenticated, service_role;
revoke all on function public.assistant_workflow_selected_project_is_valid() from public, anon, authenticated, service_role;
revoke all on function public.assistant_workflow_immutable_fields() from public, anon, authenticated, service_role;
revoke all on function public.assistant_task_draft_immutable_fields() from public, anon, authenticated, service_role;
revoke all on function public.protect_ai_task_creation_approval_bindings() from public, anon, authenticated, service_role;
grant execute on function public.assistant_workflow_current_draft_is_valid() to postgres, service_role;
grant execute on function public.assistant_task_draft_project_is_valid() to postgres, service_role;
grant execute on function public.assistant_workflow_selected_project_is_valid() to postgres, service_role;
grant execute on function public.assistant_workflow_immutable_fields() to postgres, service_role;
grant execute on function public.assistant_task_draft_immutable_fields() to postgres, service_role;
grant execute on function public.protect_ai_task_creation_approval_bindings() to postgres, service_role;

do $$
begin
  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.assistant_workflows'::regclass
      and tgname = 'assistant_workflows_validate_current_draft'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_workflows_validate_current_draft
      before insert or update of current_draft_id, company_id, requester_user_id
      on public.assistant_workflows
      for each row execute function public.assistant_workflow_current_draft_is_valid()
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.assistant_workflows'::regclass
      and tgname = 'assistant_workflows_validate_selected_project'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_workflows_validate_selected_project
      before insert or update of selected_project_id
      on public.assistant_workflows
      for each row execute function public.assistant_workflow_selected_project_is_valid()
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.assistant_workflows'::regclass
      and tgname = 'assistant_workflows_immutable_fields'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_workflows_immutable_fields
      before update on public.assistant_workflows
      for each row execute function public.assistant_workflow_immutable_fields()
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.assistant_task_drafts'::regclass
      and tgname = 'assistant_task_drafts_validate_project'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_task_drafts_validate_project
      before insert or update of project_id, company_id
      on public.assistant_task_drafts
      for each row execute function public.assistant_task_draft_project_is_valid()
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.assistant_task_drafts'::regclass
      and tgname = 'assistant_task_drafts_immutable_fields'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_task_drafts_immutable_fields
      before update on public.assistant_task_drafts
      for each row execute function public.assistant_task_draft_immutable_fields()
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.approvals'::regclass
      and tgname = 'approvals_protect_ai_task_creation_bindings'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger approvals_protect_ai_task_creation_bindings
      before insert or update of company_id, workflow_id, draft_id, user_id, tool_name, task_id
      on public.approvals
      for each row execute function public.protect_ai_task_creation_approval_bindings()
    $ddl$;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 4) Tightened reviewer/requester SELECT policies
-- -----------------------------------------------------------------------------
-- Reviewer visibility is intentionally limited to submitted drafts/workflows with
-- an AI task-creation approval in pending/approved/executing/executed state.
-- pending: active review required. approved/executing/executed: intentional
-- authorised review/history visibility for auditability and follow-up.
-- rejected/expired/failed are excluded to avoid accidental exposure of ineligible
-- or terminal non-authorised-history records by default; this can be revisited in
-- a later product decision with explicit policy changes.

create policy assistant_workflows_select_requester_or_reviewer
on public.assistant_workflows
as permissive
for select
to authenticated
using (
  public.user_has_active_company_membership(company_id, auth.uid())
  and (
    requester_user_id = auth.uid()
    or exists (
      select 1
      from public.approvals a
      join public.assistant_task_drafts d
        on d.id = a.draft_id
       and d.workflow_id = assistant_workflows.id
      where a.tool_name = 'request_task_creation'
        and a.workflow_id = assistant_workflows.id
        and a.draft_id = assistant_workflows.current_draft_id
        and a.draft_id = d.id
        and a.company_id = assistant_workflows.company_id
        and a.company_id = d.company_id
        and a.user_id = assistant_workflows.requester_user_id
        and a.user_id = d.requester_user_id
        and d.workflow_id = assistant_workflows.id
        and d.company_id = assistant_workflows.company_id
        and d.requester_user_id = assistant_workflows.requester_user_id
        and d.submitted_at is not null
        and a.status in ('pending', 'approved', 'executing', 'executed')
        and public.user_can_review_ai_task_creation(a.company_id, a.user_id, auth.uid())
    )
  )
);

create policy assistant_task_drafts_select_requester_or_reviewer
on public.assistant_task_drafts
as permissive
for select
to authenticated
using (
  public.user_has_active_company_membership(company_id, auth.uid())
  and (
    requester_user_id = auth.uid()
    or exists (
      select 1
      from public.approvals a
      join public.assistant_workflows w
        on w.id = a.workflow_id
       and w.id = assistant_task_drafts.workflow_id
      where a.tool_name = 'request_task_creation'
        and a.draft_id = assistant_task_drafts.id
        and a.workflow_id = assistant_task_drafts.workflow_id
        and a.company_id = assistant_task_drafts.company_id
        and a.company_id = w.company_id
        and a.user_id = assistant_task_drafts.requester_user_id
        and a.user_id = w.requester_user_id
        and w.current_draft_id = assistant_task_drafts.id
        and assistant_task_drafts.submitted_at is not null
        and a.status in ('pending', 'approved', 'executing', 'executed')
        and public.user_can_review_ai_task_creation(a.company_id, a.user_id, auth.uid())
    )
  )
);

-- -----------------------------------------------------------------------------
-- Compatibility notes
-- -----------------------------------------------------------------------------
-- - Does not modify: approval_resources_owned_by, protect_approval_identity,
--   protect_approval_resources, validate_approval_transition,
--   decide_company_approval, begin_company_approval_execution,
--   complete_company_approval_execution.
-- - Does not relax approvals_ai_task_creation_binding_check task_id IS NULL rule.
-- - Adds additive approval binding trigger only for request_task_creation rows.
-- - No SQL executed/applied; no runtime code changes.
