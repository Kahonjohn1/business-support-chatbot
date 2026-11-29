do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'approval_status'
  ) then
    execute 'create type public.approval_status as enum (''pending'', ''approved'', ''rejected'', ''executing'', ''executed'', ''expired'', ''failed'')';
  end if;

  if (
    select array_agg(e.enumlabel::text order by e.enumsortorder)
    from pg_enum e
    join pg_type t on t.oid = e.enumtypid
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'approval_status'
  ) is distinct from array['pending', 'approved', 'rejected', 'executing', 'executed', 'expired', 'failed']::text[] then
    raise exception 'Existing public.approval_status values do not match expected values';
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'audit_outcome'
  ) then
    execute 'create type public.audit_outcome as enum (''permitted'', ''denied'', ''pending_approval'', ''approved'', ''rejected'', ''executing'', ''executed'', ''failed'')';
  end if;

  if (
    select array_agg(e.enumlabel::text order by e.enumsortorder)
    from pg_enum e
    join pg_type t on t.oid = e.enumtypid
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'audit_outcome'
  ) is distinct from array['permitted', 'denied', 'pending_approval', 'approved', 'rejected', 'executing', 'executed', 'failed']::text[] then
    raise exception 'Existing public.audit_outcome values do not match expected values';
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'company_role'
  ) then
    execute 'create type public.company_role as enum (''owner'', ''admin'', ''operator'', ''viewer'')';
  end if;

  if (
    select array_agg(e.enumlabel::text order by e.enumsortorder)
    from pg_enum e
    join pg_type t on t.oid = e.enumtypid
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public'
      and t.typname = 'company_role'
  ) is distinct from array['owner', 'admin', 'operator', 'viewer']::text[] then
    raise exception 'Existing public.company_role values do not match expected roles';
  end if;
end $$;

create table if not exists public.approvals (
  id uuid primary key default gen_random_uuid(),
  approval_ref text not null,
  request_id text not null,
  conversation_id uuid,
  task_id uuid,
  requested_by uuid,
  tool_name text not null,
  raw_arguments text,
  summary text not null,
  details jsonb not null default '{}'::jsonb,
  status public.approval_status not null default 'pending'::public.approval_status,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null,
  decision_by text,
  decision_by_user_id uuid,
  decision_at timestamptz,
  execution_started_at timestamptz,
  execution_completed_at timestamptz,
  execution_result jsonb,
  failure_reason text,
  user_id uuid not null,
  constraint approvals_approval_ref_key unique (approval_ref),
  constraint approvals_conversation_fkey foreign key (conversation_id) references public.conversations(id) on delete set null,
  constraint approvals_task_fk foreign key (task_id) references public.tasks(id) on delete set null,
  constraint approvals_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade,
  constraint approvals_requested_by_fkey foreign key (requested_by) references auth.users(id) on delete set null,
  constraint approvals_decision_by_user_id_fkey foreign key (decision_by_user_id) references auth.users(id) on delete set null,
  constraint approvals_details_object check (jsonb_typeof(details) = 'object'::text),
  constraint approvals_expiry_after_creation check (expires_at > created_at),
  constraint approvals_failure_reason_length check (failure_reason is null or char_length(failure_reason) <= 500),
  constraint approvals_ref_format check (approval_ref ~ '^appr_[A-Za-z0-9_-]+$'::text),
  constraint approvals_request_not_blank check (char_length(btrim(request_id)) > 0),
  constraint approvals_requester_owner_check check (requested_by is null or requested_by = user_id),
  constraint approvals_summary_not_blank check (char_length(btrim(summary)) > 0),
  constraint approvals_tool_not_blank check (char_length(btrim(tool_name)) > 0)
);

create table if not exists public.audit_events (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  user_id uuid,
  request_id text,
  tool_name text,
  operation text,
  action text not null,
  outcome public.audit_outcome not null,
  permission_allowed boolean,
  required_permission text,
  approval_id uuid,
  error_code text,
  duration_ms integer,
  details jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint audit_events_company_id_fkey foreign key (company_id) references public.companies(id) on delete cascade,
  constraint audit_events_user_id_fkey foreign key (user_id) references auth.users(id) on delete set null,
  constraint audit_events_approval_fkey foreign key (approval_id) references public.approvals(id) on delete set null,
  constraint audit_events_action_not_blank check (char_length(btrim(action)) > 0),
  constraint audit_events_details_object check (jsonb_typeof(details) = 'object'::text),
  constraint audit_events_duration_nonnegative check (duration_ms is null or duration_ms >= 0)
);

do $$
declare
  c record;
begin
  for c in
    select *
    from (values
      ('approvals_approval_ref_key', 'alter table public.approvals add constraint approvals_approval_ref_key unique (approval_ref)'),
      ('approvals_conversation_fkey', 'alter table public.approvals add constraint approvals_conversation_fkey foreign key (conversation_id) references public.conversations(id) on delete set null'),
      ('approvals_task_fk', 'alter table public.approvals add constraint approvals_task_fk foreign key (task_id) references public.tasks(id) on delete set null'),
      ('approvals_user_id_fkey', 'alter table public.approvals add constraint approvals_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade'),
      ('approvals_requested_by_fkey', 'alter table public.approvals add constraint approvals_requested_by_fkey foreign key (requested_by) references auth.users(id) on delete set null'),
      ('approvals_decision_by_user_id_fkey', 'alter table public.approvals add constraint approvals_decision_by_user_id_fkey foreign key (decision_by_user_id) references auth.users(id) on delete set null'),
      ('approvals_details_object', 'alter table public.approvals add constraint approvals_details_object check (jsonb_typeof(details) = ''object''::text)'),
      ('approvals_expiry_after_creation', 'alter table public.approvals add constraint approvals_expiry_after_creation check (expires_at > created_at)'),
      ('approvals_failure_reason_length', 'alter table public.approvals add constraint approvals_failure_reason_length check (failure_reason is null or char_length(failure_reason) <= 500)'),
      ('approvals_ref_format', 'alter table public.approvals add constraint approvals_ref_format check (approval_ref ~ ''^appr_[A-Za-z0-9_-]+$''::text)'),
      ('approvals_request_not_blank', 'alter table public.approvals add constraint approvals_request_not_blank check (char_length(btrim(request_id)) > 0)'),
      ('approvals_requester_owner_check', 'alter table public.approvals add constraint approvals_requester_owner_check check (requested_by is null or requested_by = user_id)'),
      ('approvals_summary_not_blank', 'alter table public.approvals add constraint approvals_summary_not_blank check (char_length(btrim(summary)) > 0)'),
      ('approvals_tool_not_blank', 'alter table public.approvals add constraint approvals_tool_not_blank check (char_length(btrim(tool_name)) > 0)'),
      ('audit_events_company_id_fkey', 'alter table public.audit_events add constraint audit_events_company_id_fkey foreign key (company_id) references public.companies(id) on delete cascade'),
      ('audit_events_user_id_fkey', 'alter table public.audit_events add constraint audit_events_user_id_fkey foreign key (user_id) references auth.users(id) on delete set null'),
      ('audit_events_approval_fkey', 'alter table public.audit_events add constraint audit_events_approval_fkey foreign key (approval_id) references public.approvals(id) on delete set null'),
      ('audit_events_action_not_blank', 'alter table public.audit_events add constraint audit_events_action_not_blank check (char_length(btrim(action)) > 0)'),
      ('audit_events_details_object', 'alter table public.audit_events add constraint audit_events_details_object check (jsonb_typeof(details) = ''object''::text)'),
      ('audit_events_duration_nonnegative', 'alter table public.audit_events add constraint audit_events_duration_nonnegative check (duration_ms is null or duration_ms >= 0)')
    ) as v(constraint_name, ddl)
  loop
    if not exists (
      select 1
      from pg_constraint
      where conrelid in ('public.approvals'::regclass, 'public.audit_events'::regclass)
        and conname = c.constraint_name
    ) then
      execute c.ddl;
    end if;
  end loop;
end $$;

create index if not exists approvals_user_pending_expiry_idx on public.approvals using btree (user_id, expires_at) where status = 'pending'::public.approval_status;
create index if not exists approvals_user_request_idx on public.approvals using btree (user_id, request_id);
create index if not exists approvals_user_status_idx on public.approvals using btree (user_id, status);
create index if not exists audit_events_company_action_idx on public.audit_events using btree (company_id, action);
create index if not exists audit_events_company_approval_idx on public.audit_events using btree (company_id, approval_id) where approval_id is not null;
create index if not exists audit_events_company_occurred_idx on public.audit_events using btree (company_id, occurred_at desc);
create index if not exists audit_events_company_outcome_idx on public.audit_events using btree (company_id, outcome);
create index if not exists audit_events_company_user_idx on public.audit_events using btree (company_id, user_id);
create index if not exists audit_events_request_idx on public.audit_events using btree (company_id, request_id) where request_id is not null;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;

create or replace function public.protect_personal_ownership()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if tg_op = 'UPDATE' then
    if new.user_id is distinct from old.user_id then
      raise exception 'personal record ownership cannot be changed';
    end if;

    return new;
  end if;

  if current_user::text not in ('anon', 'authenticated') and auth.uid() is null then
    return new;
  end if;

  if auth.uid() is null or new.user_id <> auth.uid() then
    raise exception 'personal record owner must be the authenticated user';
  end if;

  return new;
end;
$function$;

create or replace function public.protect_personal_requester()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if tg_op = 'UPDATE' then
    if new.requested_by is distinct from old.requested_by then
      if new.requested_by is null
        and old.requested_by is not null
        and current_user::text not in ('anon', 'authenticated')
        and auth.uid() is null
      then
        return new;
      end if;

      raise exception 'approval requester cannot be changed';
    end if;

    return new;
  end if;

  if new.requested_by is not null
    and (auth.uid() is null or new.requested_by <> auth.uid())
  then
    raise exception 'approval requester must be the authenticated user';
  end if;

  return new;
end;
$function$;

create or replace function public.prevent_company_scope_change()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.id is distinct from old.id then
    raise exception 'record id cannot be changed';
  end if;

  if new.company_id is distinct from old.company_id then
    raise exception 'company_id cannot be changed';
  end if;

  return new;
end;
$function$;

create or replace function public.user_has_active_company_membership(p_company_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.company_memberships m
    where m.company_id = p_company_id
      and m.user_id = p_user_id
      and m.status = 'active'
  );
$function$;

create or replace function public.has_active_company_membership(p_company_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select public.user_has_active_company_membership(p_company_id, auth.uid());
$function$;

create or replace function public.user_has_company_role(p_company_id uuid, p_user_id uuid, p_roles company_role[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
    from public.company_memberships m
    where m.company_id = p_company_id
      and m.user_id = p_user_id
      and m.status = 'active'
      and m.role = any(p_roles)
  );
$function$;

create or replace function public.validate_company_user_reference()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_column text;
  v_user_id uuid;
begin
  foreach v_column in array tg_argv loop
    v_user_id := nullif(to_jsonb(new) ->> v_column, '')::uuid;

    if v_user_id is not null
      and not public.user_has_active_company_membership(new.company_id, v_user_id)
    then
      raise exception '% must reference an active member of the same company', v_column;
    end if;
  end loop;

  return new;
end;
$function$;

create or replace function public.approval_resources_owned_by(p_user_id uuid, p_conversation_id uuid, p_task_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select
    p_user_id is not null
    and (
      p_conversation_id is null
      or exists (
        select 1
        from public.conversations c
        where c.id = p_conversation_id
          and c.user_id = p_user_id
          and c.company_id is null
      )
    )
    and (
      p_task_id is null
      or exists (
        select 1
        from public.tasks t
        join public.projects p on p.id = t.project_id
        where t.id = p_task_id
          and t.user_id = p_user_id
          and p.user_id = p_user_id
      )
    );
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
      new.task_id is null
      and old.task_id is not null
      and new.conversation_id is not distinct from old.conversation_id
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

create or replace function public.protect_approval_resources()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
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

create or replace function public.validate_approval_transition()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if old.decision_by_user_id is not null
    and new.decision_by_user_id is distinct from old.decision_by_user_id
    and not (
      new.decision_by_user_id is null
      and current_user::text not in ('anon', 'authenticated')
      and auth.uid() is null
    )
  then
    raise exception 'approval decision user cannot be changed';
  end if;

  if old.decision_at is not null and new.decision_at is distinct from old.decision_at then
    raise exception 'approval decision time cannot be changed';
  end if;

  if old.execution_started_at is not null
    and new.execution_started_at is distinct from old.execution_started_at
  then
    raise exception 'approval execution start time cannot be changed';
  end if;

  if old.execution_completed_at is not null
    and new.execution_completed_at is distinct from old.execution_completed_at
  then
    raise exception 'approval execution completion time cannot be changed';
  end if;

  if old.execution_result is not null
    and new.execution_result is distinct from old.execution_result
  then
    raise exception 'approval execution result cannot be changed';
  end if;

  if old.failure_reason is not null
    and new.failure_reason is distinct from old.failure_reason
  then
    raise exception 'approval failure reason cannot be changed';
  end if;

  if new.status is distinct from old.status then
    if old.status = 'pending' and new.status in ('approved', 'rejected') then
      if now() >= old.expires_at then
        raise exception 'approval request has expired';
      end if;

      if new.decision_by_user_id is null or new.decision_at is null then
        raise exception 'approval decision requires a decision user and timestamp';
      end if;
    elsif old.status = 'pending' and new.status = 'expired' then
      if now() < old.expires_at then
        raise exception 'approval request has not expired';
      end if;

      if new.decision_by is distinct from 'system' or new.decision_at is null then
        raise exception 'expired approval requires system decision metadata';
      end if;
    elsif old.status = 'approved' and new.status = 'executing' then
      if new.execution_started_at is null then
        raise exception 'approval execution requires a start timestamp';
      end if;
    elsif old.status = 'executing' and new.status = 'executed' then
      if new.execution_completed_at is null or new.execution_result is null then
        raise exception 'executed approval requires a completion timestamp and result';
      end if;
    elsif old.status = 'executing' and new.status = 'failed' then
      if new.execution_completed_at is null or new.failure_reason is null then
        raise exception 'failed approval requires a completion timestamp and failure reason';
      end if;
    else
      raise exception 'invalid approval status transition';
    end if;
  end if;

  return new;
end;
$function$;

create or replace function public.decide_approval(p_approval_id uuid, p_decision approval_status)
returns approvals
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_approval public.approvals;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  if p_decision is null
    or p_decision not in ('approved'::public.approval_status, 'rejected'::public.approval_status)
  then
    raise exception 'decision must be approved or rejected';
  end if;

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval request not found';
  end if;

  if v_approval.user_id <> v_user_id
    or not public.approval_resources_owned_by(
      v_user_id,
      v_approval.conversation_id,
      v_approval.task_id
    )
  then
    raise exception 'approval request not found';
  end if;

  if v_approval.status <> 'pending' then
    return v_approval;
  end if;

  if now() >= v_approval.expires_at then
    raise exception 'approval request has expired';
  end if;

  update public.approvals a
  set status = p_decision,
      decision_by = v_user_id::text,
      decision_by_user_id = v_user_id,
      decision_at = now()
  where a.id = p_approval_id
  returning a.* into v_approval;

  return v_approval;
end;
$function$;

create or replace function public.begin_approval_execution(p_approval_id uuid)
returns approvals
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_approval public.approvals;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval request not found';
  end if;

  if v_approval.user_id <> v_user_id
    or not public.approval_resources_owned_by(
      v_user_id,
      v_approval.conversation_id,
      v_approval.task_id
    )
  then
    raise exception 'approval request not found';
  end if;

  if v_approval.status in ('executing', 'executed', 'failed') then
    return v_approval;
  end if;

  if now() >= v_approval.expires_at then
    raise exception 'approval request has expired';
  end if;

  if v_approval.status <> 'approved' then
    raise exception 'approval request is not approved';
  end if;

  update public.approvals a
  set status = 'executing',
      execution_started_at = now()
  where a.id = p_approval_id
  returning a.* into v_approval;

  return v_approval;
end;
$function$;

create or replace function public.complete_approval_execution(p_approval_id uuid, p_execution_result jsonb, p_failure_reason text default null::text)
returns approvals
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_approval public.approvals;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  if p_failure_reason is not null and char_length(p_failure_reason) > 500 then
    raise exception 'failure reason must be at most 500 characters';
  end if;

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval request not found';
  end if;

  if v_approval.user_id <> v_user_id
    or not public.approval_resources_owned_by(
      v_user_id,
      v_approval.conversation_id,
      v_approval.task_id
    )
  then
    raise exception 'approval request not found';
  end if;

  if v_approval.status in ('executed', 'failed') then
    return v_approval;
  end if;

  if now() >= v_approval.expires_at then
    raise exception 'approval request has expired';
  end if;

  if v_approval.status = 'approved' then
    update public.approvals a
    set status = 'executing',
        execution_started_at = now()
    where a.id = p_approval_id
    returning a.* into v_approval;
  end if;

  if v_approval.status <> 'executing' then
    return v_approval;
  end if;

  if p_failure_reason is null then
    update public.approvals a
    set status = 'executed',
        execution_result = coalesce(p_execution_result, '{}'::jsonb),
        execution_completed_at = now()
    where a.id = p_approval_id
    returning a.* into v_approval;
  else
    update public.approvals a
    set status = 'failed',
        execution_result = coalesce(p_execution_result, '{}'::jsonb),
        failure_reason = p_failure_reason,
        execution_completed_at = now()
    where a.id = p_approval_id
    returning a.* into v_approval;
  end if;

  return v_approval;
end;
$function$;

create or replace function public.expire_approval(p_approval_id uuid)
returns approvals
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_approval public.approvals;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval request not found';
  end if;

  if v_approval.user_id <> v_user_id
    or not public.approval_resources_owned_by(
      v_user_id,
      v_approval.conversation_id,
      v_approval.task_id
    )
  then
    raise exception 'approval request not found';
  end if;

  if v_approval.status <> 'pending' then
    return v_approval;
  end if;

  if now() < v_approval.expires_at then
    raise exception 'approval request has not expired';
  end if;

  update public.approvals a
  set status = 'expired',
      decision_by = 'system',
      decision_at = now()
  where a.id = p_approval_id
  returning a.* into v_approval;

  return v_approval;
end;
$function$;

create or replace function public.is_secret_like_audit_value(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $function$
  select jsonb_typeof(p_value) = 'string'
    and (
      p_value #>> '{}' ~* '(^|[^a-z0-9])(sk-|rk-|pk_live_|pk_test_|ghp_|github_pat_|xox[baprs]-|AIza|AKIA)[A-Za-z0-9_-]{8,}'
      or p_value #>> '{}' ~* '^Bearer[[:space:]]+[A-Za-z0-9._~+/=-]{8,}$'
      or p_value #>> '{}' ~* '^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$'
    );
$function$;

create or replace function public.is_sensitive_audit_key(p_key text)
returns boolean
language sql
immutable
set search_path = ''
as $function$
  select regexp_replace(coalesce(p_key, ''), '([a-z0-9])([A-Z])', '\1_\2', 'g')
    ~* '(^|[-_])(api[_-]?key|key|token|secret|access[_-]?token|refresh[_-]?token|auth|authorization|bearer|cookie|session|credential|credentials|password|passwd|pwd|private[_-]?key)([-_]|$)';
$function$;

create or replace function public.sanitize_audit_text(p_value text)
returns text
language sql
immutable
set search_path = ''
as $function$
  select case
    when p_value is null then null
    when p_value ~* '(^|[^a-z0-9])(sk-|rk-|pk_live_|pk_test_|ghp_|github_pat_|xox[baprs]-|AIza|AKIA)[A-Za-z0-9_-]{8,}'
      or p_value ~* '^Bearer[[:space:]]+[A-Za-z0-9._~+/=-]{8,}$'
      or p_value ~* '^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$'
    then '[REDACTED]'
    else p_value
  end;
$function$;

create or replace function public.sanitize_audit_details(p_details jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $function$
declare
  v_result jsonb := p_details;
  v_key text;
  v_value jsonb;
begin
  if p_details is null then
    return null;
  end if;

  if jsonb_typeof(p_details) = 'object' then
    for v_key, v_value in select key, value from jsonb_each(p_details) loop
      if public.is_sensitive_audit_key(v_key)
        or public.is_secret_like_audit_value(v_value)
      then
        v_result := jsonb_set(v_result, array[v_key], to_jsonb('[REDACTED]'::text), false);
      else
        v_result := jsonb_set(v_result, array[v_key], public.sanitize_audit_details(v_value), false);
      end if;
    end loop;
  elsif jsonb_typeof(p_details) = 'array' then
    select coalesce(
      jsonb_agg(
        case
          when public.is_secret_like_audit_value(t.elem) then to_jsonb('[REDACTED]'::text)
          else public.sanitize_audit_details(t.elem)
        end
        order by t.ord
      ),
      '[]'::jsonb
    )
    into v_result
    from jsonb_array_elements(p_details) with ordinality as t(elem, ord);
  end if;

  return v_result;
end;
$function$;

create or replace function public.sanitize_audit_event_details()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  new.details := public.sanitize_audit_details(new.details);
  return new;
end;
$function$;

create or replace function public.protect_audit_events()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if tg_op = 'DELETE' then
    raise exception 'audit events are append-only';
  end if;

  if (to_jsonb(new) - 'user_id' - 'approval_id') is distinct from (to_jsonb(old) - 'user_id' - 'approval_id') then
    raise exception 'audit events are append-only';
  end if;

  if new.user_id is distinct from old.user_id
    and not (
      new.user_id is null
      and old.user_id is not null
      and current_user::text not in ('anon', 'authenticated')
      and auth.uid() is null
      and new.approval_id is not distinct from old.approval_id
    )
  then
    raise exception 'audit events are append-only';
  end if;

  if new.approval_id is distinct from old.approval_id
    and not (
      new.approval_id is null
      and old.approval_id is not null
      and new.user_id is not distinct from old.user_id
    )
  then
    raise exception 'audit events are append-only';
  end if;

  return new;
end;
$function$;

create or replace function public.protect_audit_truncate()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  raise exception 'audit events are append-only';
end;
$function$;

create or replace function public.record_audit_event(p_company_id uuid, p_action text, p_outcome audit_outcome, p_request_id text default null::text, p_tool_name text default null::text, p_operation text default null::text, p_permission_allowed boolean default null::boolean, p_required_permission text default null::text, p_approval_id uuid default null::uuid, p_error_code text default null::text, p_duration_ms integer default null::integer, p_details jsonb default '{}'::jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_audit_id uuid;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  if not public.user_has_company_role(
    p_company_id,
    v_user_id,
    array['owner', 'admin', 'operator']::public.company_role[]
  ) then
    raise exception 'audit event creation requires owner, admin, or operator role';
  end if;

  if p_action is null or p_outcome is null then
    raise exception 'audit action and outcome are required';
  end if;

  if not (
    (p_action = 'permission_check' and p_outcome in ('permitted', 'denied'))
    or (p_action = 'tool_dispatch' and p_outcome = 'denied')
    or (p_action = 'tool_execution' and p_outcome in ('executed', 'failed'))
  ) then
    raise exception 'unsupported audit action and outcome combination';
  end if;

  if p_action = 'permission_check' and p_permission_allowed is null then
    raise exception 'permission audit events require a permission decision';
  end if;

  if p_duration_ms is not null and p_duration_ms < 0 then
    raise exception 'audit duration cannot be negative';
  end if;

  if jsonb_typeof(v_details) <> 'object' then
    raise exception 'audit details must be a json object';
  end if;

  insert into public.audit_events (
    company_id,
    user_id,
    request_id,
    tool_name,
    operation,
    action,
    outcome,
    permission_allowed,
    required_permission,
    approval_id,
    error_code,
    duration_ms,
    details
  )
  values (
    p_company_id,
    v_user_id,
    public.sanitize_audit_text(p_request_id),
    public.sanitize_audit_text(p_tool_name),
    public.sanitize_audit_text(p_operation),
    p_action,
    p_outcome,
    p_permission_allowed,
    p_required_permission,
    p_approval_id,
    public.sanitize_audit_text(p_error_code),
    p_duration_ms,
    v_details
  )
  returning id into v_audit_id;

  return v_audit_id;
end;
$function$;

alter function public.set_updated_at() owner to postgres;
alter function public.protect_personal_ownership() owner to postgres;
alter function public.protect_personal_requester() owner to postgres;
alter function public.prevent_company_scope_change() owner to postgres;
alter function public.user_has_active_company_membership(uuid, uuid) owner to postgres;
alter function public.has_active_company_membership(uuid) owner to postgres;
alter function public.user_has_company_role(uuid, uuid, company_role[]) owner to postgres;
alter function public.validate_company_user_reference() owner to postgres;
alter function public.approval_resources_owned_by(uuid, uuid, uuid) owner to postgres;
alter function public.protect_approval_identity() owner to postgres;
alter function public.protect_approval_resources() owner to postgres;
alter function public.validate_approval_transition() owner to postgres;
alter function public.decide_approval(uuid, approval_status) owner to postgres;
alter function public.begin_approval_execution(uuid) owner to postgres;
alter function public.complete_approval_execution(uuid, jsonb, text) owner to postgres;
alter function public.expire_approval(uuid) owner to postgres;
alter function public.is_secret_like_audit_value(jsonb) owner to postgres;
alter function public.is_sensitive_audit_key(text) owner to postgres;
alter function public.sanitize_audit_text(text) owner to postgres;
alter function public.sanitize_audit_details(jsonb) owner to postgres;
alter function public.sanitize_audit_event_details() owner to postgres;
alter function public.protect_audit_events() owner to postgres;
alter function public.protect_audit_truncate() owner to postgres;
alter function public.record_audit_event(uuid, text, audit_outcome, text, text, text, boolean, text, uuid, text, integer, jsonb) owner to postgres;

revoke all on function public.set_updated_at() from public, anon, authenticated, service_role;
revoke all on function public.protect_personal_ownership() from public, anon, authenticated, service_role;
revoke all on function public.protect_personal_requester() from public, anon, authenticated, service_role;
revoke all on function public.prevent_company_scope_change() from public, anon, authenticated, service_role;
revoke all on function public.user_has_active_company_membership(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.has_active_company_membership(uuid) from public, anon, authenticated, service_role;
revoke all on function public.user_has_company_role(uuid, uuid, company_role[]) from public, anon, authenticated, service_role;
revoke all on function public.validate_company_user_reference() from public, anon, authenticated, service_role;
revoke all on function public.approval_resources_owned_by(uuid, uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.protect_approval_identity() from public, anon, authenticated, service_role;
revoke all on function public.protect_approval_resources() from public, anon, authenticated, service_role;
revoke all on function public.validate_approval_transition() from public, anon, authenticated, service_role;
revoke all on function public.decide_approval(uuid, approval_status) from public, anon, authenticated, service_role;
revoke all on function public.begin_approval_execution(uuid) from public, anon, authenticated, service_role;
revoke all on function public.complete_approval_execution(uuid, jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.expire_approval(uuid) from public, anon, authenticated, service_role;
revoke all on function public.is_secret_like_audit_value(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.is_sensitive_audit_key(text) from public, anon, authenticated, service_role;
revoke all on function public.sanitize_audit_text(text) from public, anon, authenticated, service_role;
revoke all on function public.sanitize_audit_details(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.sanitize_audit_event_details() from public, anon, authenticated, service_role;
revoke all on function public.protect_audit_events() from public, anon, authenticated, service_role;
revoke all on function public.protect_audit_truncate() from public, anon, authenticated, service_role;
revoke all on function public.record_audit_event(uuid, text, audit_outcome, text, text, text, boolean, text, uuid, text, integer, jsonb) from public, anon, authenticated, service_role;

grant execute on function public.set_updated_at() to postgres;
grant execute on function public.protect_personal_ownership() to postgres;
grant execute on function public.protect_personal_requester() to postgres;
grant execute on function public.prevent_company_scope_change() to postgres;
grant execute on function public.user_has_active_company_membership(uuid, uuid) to postgres;
grant execute on function public.has_active_company_membership(uuid) to authenticated, postgres;
grant execute on function public.user_has_company_role(uuid, uuid, company_role[]) to postgres;
grant execute on function public.validate_company_user_reference() to postgres;
grant execute on function public.approval_resources_owned_by(uuid, uuid, uuid) to authenticated, postgres, service_role;
grant execute on function public.protect_approval_identity() to postgres;
grant execute on function public.protect_approval_resources() to postgres;
grant execute on function public.validate_approval_transition() to postgres;
grant execute on function public.decide_approval(uuid, approval_status) to authenticated, postgres;
grant execute on function public.begin_approval_execution(uuid) to authenticated, postgres;
grant execute on function public.complete_approval_execution(uuid, jsonb, text) to authenticated, postgres;
grant execute on function public.expire_approval(uuid) to authenticated, postgres;
grant execute on function public.is_secret_like_audit_value(jsonb) to postgres;
grant execute on function public.is_sensitive_audit_key(text) to postgres;
grant execute on function public.sanitize_audit_text(text) to postgres;
grant execute on function public.sanitize_audit_details(jsonb) to postgres;
grant execute on function public.sanitize_audit_event_details() to postgres;
grant execute on function public.protect_audit_events() to postgres;
grant execute on function public.protect_audit_truncate() to postgres;
grant execute on function public.record_audit_event(uuid, text, audit_outcome, text, text, text, boolean, text, uuid, text, integer, jsonb) to authenticated, postgres;

alter table public.approvals enable row level security;
alter table public.audit_events enable row level security;

do $$
begin
  if not exists (
    select 1
    from pg_policy
    where polrelid = 'public.approvals'::regclass
      and polname = 'approvals_insert'
  ) then
    execute $ddl$
      create policy approvals_insert
      on public.approvals
      as permissive
      for insert
      to authenticated
      with check (
        user_id = auth.uid()
        and approval_resources_owned_by(auth.uid(), conversation_id, task_id)
        and (requested_by is null or requested_by = auth.uid())
        and status = 'pending'::public.approval_status
        and decision_by is null
        and decision_by_user_id is null
        and decision_at is null
        and execution_started_at is null
        and execution_completed_at is null
        and execution_result is null
        and failure_reason is null
      )
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_policy
    where polrelid = 'public.approvals'::regclass
      and polname = 'approvals_select'
  ) then
    execute $ddl$
      create policy approvals_select
      on public.approvals
      as permissive
      for select
      to authenticated
      using (
        user_id = auth.uid()
        and approval_resources_owned_by(auth.uid(), conversation_id, task_id)
      )
    $ddl$;
  end if;

  if not exists (
    select 1
    from pg_policy
    where polrelid = 'public.audit_events'::regclass
      and polname = 'audit_events_select'
  ) then
    execute $ddl$
      create policy audit_events_select
      on public.audit_events
      as permissive
      for select
      to authenticated
      using (has_active_company_membership(company_id))
    $ddl$;
  end if;
end $$;

do $$
declare
  c record;
begin
  for c in
    select *
    from (values
      ('approvals_protect_identity', 'create trigger approvals_protect_identity before update on public.approvals for each row execute function public.protect_approval_identity()'),
      ('approvals_protect_personal_ownership', 'create trigger approvals_protect_personal_ownership before insert or update of user_id on public.approvals for each row execute function public.protect_personal_ownership()'),
      ('approvals_protect_requester', 'create trigger approvals_protect_requester before insert or update of requested_by on public.approvals for each row execute function public.protect_personal_requester()'),
      ('approvals_protect_resources', 'create trigger approvals_protect_resources before insert or update of user_id, conversation_id, task_id on public.approvals for each row execute function public.protect_approval_resources()'),
      ('approvals_set_updated_at', 'create trigger approvals_set_updated_at before update on public.approvals for each row execute function public.set_updated_at()'),
      ('approvals_validate_transition', 'create trigger approvals_validate_transition before update on public.approvals for each row execute function public.validate_approval_transition()'),
      ('audit_events_prevent_scope_change', 'create trigger audit_events_prevent_scope_change before update on public.audit_events for each row execute function public.prevent_company_scope_change()'),
      ('audit_events_protect_append_only', 'create trigger audit_events_protect_append_only before delete or update on public.audit_events for each row execute function public.protect_audit_events()'),
      ('audit_events_protect_truncate', 'create trigger audit_events_protect_truncate before truncate on public.audit_events for each statement execute function public.protect_audit_truncate()'),
      ('audit_events_sanitize_details', 'create trigger audit_events_sanitize_details before insert on public.audit_events for each row execute function public.sanitize_audit_event_details()'),
      ('audit_events_validate_user', 'create trigger audit_events_validate_user before insert on public.audit_events for each row execute function public.validate_company_user_reference(''user_id'')')
    ) as v(trigger_name, ddl)
  loop
    if not exists (
      select 1
      from pg_trigger
      where tgrelid in ('public.approvals'::regclass, 'public.audit_events'::regclass)
        and tgname = c.trigger_name
        and not tgisinternal
    ) then
      execute c.ddl;
    end if;
  end loop;
end $$;

revoke all on table public.approvals from anon, authenticated, service_role;
revoke all on table public.audit_events from anon, authenticated, service_role;
grant select, insert on public.approvals to authenticated;
grant select on public.audit_events to authenticated;
grant maintain, references, trigger, truncate on public.approvals to service_role;
grant maintain, references, trigger, truncate on public.audit_events to service_role;
