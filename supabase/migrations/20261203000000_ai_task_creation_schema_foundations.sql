-- Phase 2.2A: additive schema foundations for AI Business Assistant task creation.
--
-- Scope: workflow/draft persistence and approval binding columns only.
-- This migration does not extend approval ownership/execution RPCs, does not
-- change application runtime behavior, and must not be applied automatically.

-- Workflow state enum used by assistant_workflows.state.
do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'assistant_workflow_state'
  ) then
    execute $enum$
      create type public.assistant_workflow_state as enum (
        'requested',
        'awaiting_information',
        'projects_searched',
        'project_resolved',
        'status_checked',
        'draft_prepared',
        'awaiting_approval',
        'approved',
        'rejected',
        'executing',
        'executed',
        'expired',
        'failed',
        'cancelled'
      )
    $enum$;
  end if;

  if (
    select array_agg(e.enumlabel::text order by e.enumsortorder)
    from pg_enum e
    join pg_type t on t.oid = e.enumtypid
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'assistant_workflow_state'
  ) is distinct from array[
    'requested',
    'awaiting_information',
    'projects_searched',
    'project_resolved',
    'status_checked',
    'draft_prepared',
    'awaiting_approval',
    'approved',
    'rejected',
    'executing',
    'executed',
    'expired',
    'failed',
    'cancelled'
  ]::text[] then
    raise exception 'Existing public.assistant_workflow_state values do not match expected values';
  end if;
end $$;

-- Draft lifecycle enum. Drafts are mutable only while draft; submitted snapshots
-- become immutable inputs for approval/execution in later phases.
do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'assistant_task_draft_state'
  ) then
    execute $enum$
      create type public.assistant_task_draft_state as enum (
        'draft',
        'submitted',
        'approved',
        'executed',
        'rejected',
        'expired',
        'failed',
        'cancelled'
      )
    $enum$;
  end if;

  if (
    select array_agg(e.enumlabel::text order by e.enumsortorder)
    from pg_enum e
    join pg_type t on t.oid = e.enumtypid
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'assistant_task_draft_state'
  ) is distinct from array[
    'draft',
    'submitted',
    'approved',
    'executed',
    'rejected',
    'expired',
    'failed',
    'cancelled'
  ]::text[] then
    raise exception 'Existing public.assistant_task_draft_state values do not match expected values';
  end if;
end $$;

create table if not exists public.assistant_workflows (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  requester_user_id uuid not null,
  state public.assistant_workflow_state not null default 'requested'::public.assistant_workflow_state,
  selected_project_id uuid,
  current_draft_id uuid,
  approval_id uuid,
  executed_task_id uuid,
  missing_information jsonb not null default '{}'::jsonb,
  known_information jsonb not null default '{}'::jsonb,
  failure_code text,
  failure_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint assistant_workflows_company_id_fkey
    foreign key (company_id) references public.companies(id) on delete cascade,
  constraint assistant_workflows_requester_user_id_fkey
    foreign key (requester_user_id) references auth.users(id) on delete cascade,
  constraint assistant_workflows_selected_project_id_fkey
    foreign key (selected_project_id) references public.projects(id) on delete set null,
  constraint assistant_workflows_approval_id_fkey
    foreign key (approval_id) references public.approvals(id) on delete set null,
  constraint assistant_workflows_executed_task_id_fkey
    foreign key (executed_task_id) references public.tasks(id) on delete set null,
  constraint assistant_workflows_missing_information_object
    check (jsonb_typeof(missing_information) = 'object'::text),
  constraint assistant_workflows_known_information_object
    check (jsonb_typeof(known_information) = 'object'::text),
  constraint assistant_workflows_failure_code_length
    check (failure_code is null or char_length(failure_code) <= 120),
  constraint assistant_workflows_failure_reason_length
    check (failure_reason is null or char_length(failure_reason) <= 1000),
  constraint assistant_workflows_failure_pair
    check (
      (failure_code is null and failure_reason is null)
      or (failure_code is not null and failure_reason is not null)
    )
);

create table if not exists public.assistant_task_drafts (
  id uuid primary key default gen_random_uuid(),
  workflow_id uuid not null,
  company_id uuid not null,
  requester_user_id uuid not null,
  project_id uuid not null,
  title text not null,
  description text not null default '',
  assignee_id uuid not null,
  priority text not null,
  due_date date,
  state public.assistant_task_draft_state not null default 'draft'::public.assistant_task_draft_state,
  canonical_snapshot jsonb not null,
  snapshot_hash text not null,
  snapshot_version integer not null default 1,
  submitted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint assistant_task_drafts_workflow_id_fkey
    foreign key (workflow_id) references public.assistant_workflows(id) on delete cascade,
  constraint assistant_task_drafts_company_id_fkey
    foreign key (company_id) references public.companies(id) on delete cascade,
  constraint assistant_task_drafts_requester_user_id_fkey
    foreign key (requester_user_id) references auth.users(id) on delete cascade,
  constraint assistant_task_drafts_project_id_fkey
    foreign key (project_id) references public.projects(id) on delete restrict,
  constraint assistant_task_drafts_assignee_id_fkey
    foreign key (assignee_id) references auth.users(id) on delete restrict,
  constraint assistant_task_drafts_title_length
    check (char_length(btrim(title)) between 3 and 160),
  constraint assistant_task_drafts_description_length
    check (char_length(description) <= 2000),
  constraint assistant_task_drafts_priority_check
    check (priority in ('low', 'medium', 'high')),
  constraint assistant_task_drafts_canonical_snapshot_object
    check (jsonb_typeof(canonical_snapshot) = 'object'::text),
  constraint assistant_task_drafts_snapshot_hash_not_blank
    check (char_length(btrim(snapshot_hash)) > 0),
  constraint assistant_task_drafts_snapshot_version_positive
    check (snapshot_version >= 1),
  constraint assistant_task_drafts_submitted_at_state
    check (
      (state = 'draft'::public.assistant_task_draft_state and submitted_at is null)
      or (state <> 'draft'::public.assistant_task_draft_state and submitted_at is not null)
    )
);

-- Circular FK added after both tables exist.
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.assistant_workflows'::regclass
      and conname = 'assistant_workflows_current_draft_id_fkey'
  ) then
    execute $ddl$
      alter table public.assistant_workflows
      add constraint assistant_workflows_current_draft_id_fkey
      foreign key (current_draft_id)
      references public.assistant_task_drafts(id)
      on delete set null
    $ddl$;
  end if;
end $$;

-- Additive approval binding columns. Nullable for legacy/existing approval types.
alter table public.approvals
  add column if not exists company_id uuid,
  add column if not exists workflow_id uuid,
  add column if not exists draft_id uuid;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.approvals'::regclass
      and conname = 'approvals_company_id_fkey'
  ) then
    execute $ddl$
      alter table public.approvals
      add constraint approvals_company_id_fkey
      foreign key (company_id)
      references public.companies(id)
      on delete cascade
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.approvals'::regclass
      and conname = 'approvals_workflow_id_fkey'
  ) then
    execute $ddl$
      alter table public.approvals
      add constraint approvals_workflow_id_fkey
      foreign key (workflow_id)
      references public.assistant_workflows(id)
      on delete set null
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.approvals'::regclass
      and conname = 'approvals_draft_id_fkey'
  ) then
    execute $ddl$
      alter table public.approvals
      add constraint approvals_draft_id_fkey
      foreign key (draft_id)
      references public.assistant_task_drafts(id)
      on delete set null
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.approvals'::regclass
      and conname = 'approvals_ai_task_creation_binding_check'
  ) then
    execute $ddl$
      alter table public.approvals
      add constraint approvals_ai_task_creation_binding_check
      check (
        (
          tool_name = 'request_task_creation'
          and company_id is not null
          and workflow_id is not null
          and draft_id is not null
          and task_id is null
        )
        or
        (
          tool_name <> 'request_task_creation'
          and workflow_id is null
          and draft_id is null
        )
      )
    $ddl$;
  end if;
end $$;

-- Indexes for workflow/draft/approval lookup and review paths.
create index if not exists assistant_workflows_company_requester_updated_idx
  on public.assistant_workflows (company_id, requester_user_id, updated_at desc);

create index if not exists assistant_workflows_requester_state_idx
  on public.assistant_workflows (requester_user_id, state, updated_at desc);

create index if not exists assistant_workflows_approval_id_idx
  on public.assistant_workflows (approval_id)
  where approval_id is not null;

create index if not exists assistant_task_drafts_workflow_updated_idx
  on public.assistant_task_drafts (workflow_id, updated_at desc);

create index if not exists assistant_task_drafts_company_requester_state_idx
  on public.assistant_task_drafts (company_id, requester_user_id, state, updated_at desc);

create index if not exists assistant_task_drafts_assignee_idx
  on public.assistant_task_drafts (assignee_id);

create index if not exists approvals_company_workflow_idx
  on public.approvals (company_id, workflow_id)
  where workflow_id is not null;

create index if not exists approvals_company_draft_idx
  on public.approvals (company_id, draft_id)
  where draft_id is not null;

-- One submitted/in-flight AI task-creation approval per draft.
create unique index if not exists approvals_ai_task_creation_draft_pending_uidx
  on public.approvals (draft_id)
  where tool_name = 'request_task_creation'
    and draft_id is not null
    and status in ('pending', 'approved', 'executing');

-- Unique task association per AI task-creation approval when task is created.
create unique index if not exists approvals_ai_task_creation_task_uidx
  on public.approvals (id)
  where tool_name = 'request_task_creation'
    and task_id is not null;

-- Relationship integrity helpers. These are additive and do not replace existing
-- approval protection functions. Execution RPC extension is Phase 2.2B.
create or replace function public.assistant_workflow_company_matches_requester()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if not public.user_has_active_company_membership(new.company_id, new.requester_user_id) then
    raise exception 'assistant workflow requester must be an active company member';
  end if;

  if new.selected_project_id is not null and not exists (
    select 1
    from public.projects p
    where p.id = new.selected_project_id
  ) then
    raise exception 'assistant workflow selected project not found';
  end if;

  return new;
end;
$function$;

create or replace function public.assistant_task_draft_relationships_valid()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_workflow_company_id uuid;
  v_workflow_requester_user_id uuid;
begin
  select w.company_id, w.requester_user_id
  into v_workflow_company_id, v_workflow_requester_user_id
  from public.assistant_workflows w
  where w.id = new.workflow_id;

  if not found then
    raise exception 'assistant task draft workflow not found';
  end if;

  if new.company_id is distinct from v_workflow_company_id then
    raise exception 'assistant task draft company must match workflow company';
  end if;

  if new.requester_user_id is distinct from v_workflow_requester_user_id then
    raise exception 'assistant task draft requester must match workflow requester';
  end if;

  if not public.user_has_active_company_membership(new.company_id, new.requester_user_id) then
    raise exception 'assistant task draft requester must be an active company member';
  end if;

  if not public.user_has_active_company_membership(new.company_id, new.assignee_id) then
    raise exception 'assistant task draft assignee must be an active company member';
  end if;

  return new;
end;
$function$;

do $$
begin
  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.assistant_workflows'::regclass
      and tgname = 'assistant_workflows_set_updated_at'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_workflows_set_updated_at
      before update on public.assistant_workflows
      for each row execute function public.set_updated_at()
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.assistant_workflows'::regclass
      and tgname = 'assistant_workflows_validate_company_requester'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_workflows_validate_company_requester
      before insert or update of company_id, requester_user_id, selected_project_id
      on public.assistant_workflows
      for each row execute function public.assistant_workflow_company_matches_requester()
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.assistant_workflows'::regclass
      and tgname = 'assistant_workflows_prevent_scope_change'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_workflows_prevent_scope_change
      before update on public.assistant_workflows
      for each row execute function public.prevent_company_scope_change()
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.assistant_task_drafts'::regclass
      and tgname = 'assistant_task_drafts_set_updated_at'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_task_drafts_set_updated_at
      before update on public.assistant_task_drafts
      for each row execute function public.set_updated_at()
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.assistant_task_drafts'::regclass
      and tgname = 'assistant_task_drafts_validate_relationships'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_task_drafts_validate_relationships
      before insert or update of workflow_id, company_id, requester_user_id, assignee_id
      on public.assistant_task_drafts
      for each row execute function public.assistant_task_draft_relationships_valid()
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.assistant_task_drafts'::regclass
      and tgname = 'assistant_task_drafts_prevent_scope_change'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger assistant_task_drafts_prevent_scope_change
      before update on public.assistant_task_drafts
      for each row execute function public.prevent_company_scope_change()
    $ddl$;
  end if;
end $$;

-- RLS: deny by default. Policies allow requester access and restricted reviewer
-- read access for submitted AI task-creation drafts/workflows. No authenticated
-- execution-state updates are granted through RLS; later server/RPC paths handle
-- controlled transitions.
alter table public.assistant_workflows enable row level security;
alter table public.assistant_task_drafts enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policy
    where polrelid = 'public.assistant_workflows'::regclass
      and polname = 'assistant_workflows_select_requester_or_reviewer'
  ) then
    execute $ddl$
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
            where a.workflow_id = assistant_workflows.id
              and a.tool_name = 'request_task_creation'
              and public.user_can_review_approval(a.user_id, auth.uid())
          )
        )
      )
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_policy
    where polrelid = 'public.assistant_workflows'::regclass
      and polname = 'assistant_workflows_insert_requester'
  ) then
    execute $ddl$
      create policy assistant_workflows_insert_requester
      on public.assistant_workflows
      as permissive
      for insert
      to authenticated
      with check (
        requester_user_id = auth.uid()
        and public.user_has_active_company_membership(company_id, auth.uid())
        and approval_id is null
        and executed_task_id is null
        and state in ('requested', 'awaiting_information')
      )
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_policy
    where polrelid = 'public.assistant_workflows'::regclass
      and polname = 'assistant_workflows_update_requester_draft_only'
  ) then
    execute $ddl$
      create policy assistant_workflows_update_requester_draft_only
      on public.assistant_workflows
      as permissive
      for update
      to authenticated
      using (
        requester_user_id = auth.uid()
        and public.user_has_active_company_membership(company_id, auth.uid())
      )
      with check (
        requester_user_id = auth.uid()
        and public.user_has_active_company_membership(company_id, auth.uid())
        and approval_id is null
        and executed_task_id is null
        and state in (
          'requested',
          'awaiting_information',
          'projects_searched',
          'project_resolved',
          'status_checked',
          'draft_prepared',
          'cancelled'
        )
      )
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_policy
    where polrelid = 'public.assistant_task_drafts'::regclass
      and polname = 'assistant_task_drafts_select_requester_or_reviewer'
  ) then
    execute $ddl$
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
            where a.draft_id = assistant_task_drafts.id
              and a.tool_name = 'request_task_creation'
              and public.user_can_review_approval(a.user_id, auth.uid())
          )
        )
      )
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_policy
    where polrelid = 'public.assistant_task_drafts'::regclass
      and polname = 'assistant_task_drafts_insert_requester'
  ) then
    execute $ddl$
      create policy assistant_task_drafts_insert_requester
      on public.assistant_task_drafts
      as permissive
      for insert
      to authenticated
      with check (
        requester_user_id = auth.uid()
        and public.user_has_active_company_membership(company_id, auth.uid())
        and state = 'draft'::public.assistant_task_draft_state
        and submitted_at is null
      )
    $ddl$;
  end if;

  if not exists (
    select 1 from pg_policy
    where polrelid = 'public.assistant_task_drafts'::regclass
      and polname = 'assistant_task_drafts_update_requester_draft_only'
  ) then
    execute $ddl$
      create policy assistant_task_drafts_update_requester_draft_only
      on public.assistant_task_drafts
      as permissive
      for update
      to authenticated
      using (
        requester_user_id = auth.uid()
        and public.user_has_active_company_membership(company_id, auth.uid())
        and state = 'draft'::public.assistant_task_draft_state
      )
      with check (
        requester_user_id = auth.uid()
        and public.user_has_active_company_membership(company_id, auth.uid())
        and state = 'draft'::public.assistant_task_draft_state
        and submitted_at is null
      )
    $ddl$;
  end if;
end $$;

-- Explicit grants. No authenticated delete; no direct execution-state mutation
-- outside later controlled server/RPC paths.
revoke all on public.assistant_workflows from public, anon, authenticated, service_role;
revoke all on public.assistant_task_drafts from public, anon, authenticated, service_role;

grant select, insert, update on public.assistant_workflows to authenticated;
grant select, insert, update on public.assistant_task_drafts to authenticated;
grant all on public.assistant_workflows to service_role;
grant all on public.assistant_task_drafts to service_role;

revoke all on function public.assistant_workflow_company_matches_requester() from public, anon, authenticated, service_role;
revoke all on function public.assistant_task_draft_relationships_valid() from public, anon, authenticated, service_role;
grant execute on function public.assistant_workflow_company_matches_requester() to postgres, service_role;
grant execute on function public.assistant_task_draft_relationships_valid() to postgres, service_role;

-- Keep existing approval protection functions untouched in Phase 2.2A.
-- approval_resources_owned_by, protect_approval_identity, protect_approval_resources,
-- validate_approval_transition, decide_company_approval,
-- begin_company_approval_execution, complete_company_approval_execution are
-- intentionally not modified here.
