create or replace function public.user_can_review_approval(
  p_owner_user_id uuid,
  p_reviewer_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select p_owner_user_id is not null
    and p_reviewer_user_id is not null
    and p_owner_user_id <> p_reviewer_user_id
    and exists (
      select 1
      from public.employee_profiles reviewer_profile
      where reviewer_profile.id = p_reviewer_user_id
        and reviewer_profile.status = 'active'
        and reviewer_profile.role::text in ('manager', 'admin')
    )
    and exists (
      select 1
      from public.company_memberships owner_membership
      join public.company_memberships reviewer_membership
        on reviewer_membership.company_id = owner_membership.company_id
       and reviewer_membership.user_id = p_reviewer_user_id
       and reviewer_membership.status = 'active'
      where owner_membership.user_id = p_owner_user_id
        and owner_membership.status = 'active'
    );
$function$;

create or replace function public.approval_company_id_for_reviewer(p_approval_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $function$
  select owner_membership.company_id
  from public.approvals a
  join public.company_memberships owner_membership
    on owner_membership.user_id = a.user_id
   and owner_membership.status = 'active'
  join public.company_memberships reviewer_membership
    on reviewer_membership.company_id = owner_membership.company_id
   and reviewer_membership.user_id = auth.uid()
   and reviewer_membership.status = 'active'
  join public.employee_profiles reviewer_profile
    on reviewer_profile.id = auth.uid()
   and reviewer_profile.status = 'active'
   and reviewer_profile.role::text in ('manager', 'admin')
  where a.id = p_approval_id
    and a.user_id <> auth.uid()
  limit 1;
$function$;

create or replace function public.decide_company_approval(
  p_approval_id uuid,
  p_decision approval_status
)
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

  perform pg_advisory_xact_lock(hashtextextended(p_approval_id::text, 0));

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval request not found';
  end if;

  if v_approval.user_id = v_user_id then
    raise exception 'approval requester cannot decide own request';
  end if;

  if not public.approval_resources_owned_by(
    v_approval.user_id,
    v_approval.conversation_id,
    v_approval.task_id
  ) then
    raise exception 'approval request not found';
  end if;

  if not public.user_can_review_approval(v_approval.user_id, v_user_id) then
    raise exception 'approval review permission required';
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

create or replace function public.begin_company_approval_execution(p_approval_id uuid)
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

  perform pg_advisory_xact_lock(hashtextextended(p_approval_id::text, 0));

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval request not found';
  end if;

  if v_approval.user_id = v_user_id then
    raise exception 'approval requester cannot execute own request';
  end if;

  if not public.approval_resources_owned_by(
    v_approval.user_id,
    v_approval.conversation_id,
    v_approval.task_id
  ) then
    raise exception 'approval request not found';
  end if;

  if not public.user_can_review_approval(v_approval.user_id, v_user_id) then
    raise exception 'approval review permission required';
  end if;

  if v_approval.status in ('executed', 'failed') then
    return v_approval;
  end if;

  if v_approval.status = 'executing' then
    raise exception 'approval execution is already in progress';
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

create or replace function public.complete_company_approval_execution(
  p_approval_id uuid,
  p_execution_result jsonb,
  p_failure_reason text default null::text
)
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

  perform pg_advisory_xact_lock(hashtextextended(p_approval_id::text, 0));

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval request not found';
  end if;

  if v_approval.user_id = v_user_id then
    raise exception 'approval requester cannot execute own request';
  end if;

  if not public.approval_resources_owned_by(
    v_approval.user_id,
    v_approval.conversation_id,
    v_approval.task_id
  ) then
    raise exception 'approval request not found';
  end if;

  if not public.user_can_review_approval(v_approval.user_id, v_user_id) then
    raise exception 'approval review permission required';
  end if;

  if v_approval.status in ('executed', 'failed') then
    return v_approval;
  end if;

  if v_approval.status = 'approved' then
    if now() >= v_approval.expires_at then
      raise exception 'approval request has expired';
    end if;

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

alter function public.user_can_review_approval(uuid, uuid) owner to postgres;
alter function public.approval_company_id_for_reviewer(uuid) owner to postgres;
alter function public.decide_company_approval(uuid, approval_status) owner to postgres;
alter function public.begin_company_approval_execution(uuid) owner to postgres;
alter function public.complete_company_approval_execution(uuid, jsonb, text) owner to postgres;

revoke all on function public.user_can_review_approval(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.approval_company_id_for_reviewer(uuid) from public, anon, authenticated, service_role;
revoke all on function public.decide_company_approval(uuid, approval_status) from public, anon, authenticated, service_role;
revoke all on function public.begin_company_approval_execution(uuid) from public, anon, authenticated, service_role;
revoke all on function public.complete_company_approval_execution(uuid, jsonb, text) from public, anon, authenticated, service_role;

revoke execute on function public.decide_approval(uuid, approval_status) from public, anon, authenticated, service_role;
revoke execute on function public.begin_approval_execution(uuid) from public, anon, authenticated, service_role;
revoke execute on function public.complete_approval_execution(uuid, jsonb, text) from public, anon, authenticated, service_role;

grant execute on function public.user_can_review_approval(uuid, uuid) to authenticated, postgres;
grant execute on function public.approval_company_id_for_reviewer(uuid) to authenticated, postgres;
grant execute on function public.decide_company_approval(uuid, approval_status) to authenticated, postgres;
grant execute on function public.begin_company_approval_execution(uuid) to authenticated, postgres;
grant execute on function public.complete_company_approval_execution(uuid, jsonb, text) to authenticated, postgres;

drop policy if exists approvals_select on public.approvals;

create policy approvals_select
on public.approvals
as permissive
for select
to authenticated
using (
  user_id = auth.uid()
  or public.user_can_review_approval(user_id, auth.uid())
);
