drop policy if exists "Authorized users can read email send records" on public.email_sends;

create policy "Authorized users can read email send records"
on public.email_sends
as permissive
for select
to authenticated
using (
  public.user_has_active_company_membership(company_id, auth.uid())
  and exists (
    select 1
    from public.employee_profiles
    where id = auth.uid() and status = 'active'
  )
  and (
    requested_by = auth.uid()
    or decision_by = auth.uid()
    or exists (
      select 1
      from public.email_accounts
      where id = account_id
        and company_id = email_sends.company_id
        and owner_user_id = auth.uid()
    )
    or exists (
      select 1
      from public.email_account_permissions
      where account_id = email_sends.account_id
        and company_id = email_sends.company_id
        and user_id = auth.uid()
    )
    or public.user_has_company_role(
      email_sends.company_id,
      auth.uid(),
      array['owner', 'admin']::public.company_role[]
    )
  )
);

alter table public.email_sends
  add column if not exists execution_attempt_id uuid,
  add column if not exists execution_lease_expires_at timestamptz,
  add column if not exists provider_contacted_at timestamptz,
  add column if not exists recovery_state text not null default 'none',
  add column if not exists reconciliation_required boolean not null default false,
  add column if not exists provider_reconciliation_result text not null default 'none',
  add column if not exists last_provider_check_at timestamptz;

alter table public.email_accounts
  add column if not exists revoke_required boolean not null default false,
  add column if not exists revoke_attempted_at timestamptz,
  add column if not exists revoke_last_error text,
  add column if not exists revoked_at timestamptz;

do $$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conrelid = 'public.email_sends'::regclass
      and conname = 'email_sends_recovery_state_check'
  ) then
    alter table public.email_sends
      add constraint email_sends_recovery_state_check
      check (recovery_state in (
        'none',
        'in_progress',
        'provider_accepted',
        'provider_rejected',
        'uncertain',
        'reconciliation_required',
        'safe_to_retry'
      ));
  end if;

  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conrelid = 'public.email_sends'::regclass
      and conname = 'email_sends_provider_reconciliation_result_check'
  ) then
    alter table public.email_sends
      add constraint email_sends_provider_reconciliation_result_check
      check (provider_reconciliation_result in (
        'none',
        'accepted',
        'rejected',
        'not_found',
        'uncertain'
      ));
  end if;
end $$;

create index if not exists email_sends_execution_recovery_idx
on public.email_sends (company_id, execution_lease_expires_at)
where recovery_state in ('in_progress', 'uncertain', 'reconciliation_required', 'safe_to_retry');

drop function if exists public.acquire_email_send_attempt(uuid, uuid, integer);
drop function if exists public.persist_email_send_attempt_result(uuid, uuid, text, text, text, jsonb, text);
drop function if exists public.mark_email_send_recovery_state(uuid, uuid, text, text, boolean, jsonb);
drop function if exists public.release_email_send_attempt(uuid, uuid);
drop function if exists public.mark_email_send_for_retry(uuid, uuid, text);
drop function if exists public.list_recoverable_email_sends();
drop function if exists public.mark_email_account_revocation_state(uuid, uuid, text, text);
drop function if exists public.email_send_company_id_for_reviewer(uuid);

create or replace function public.email_send_company_id_for_reviewer(
  p_email_send_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_company_id uuid;
begin
  if p_actor_user_id is null then
    return null;
  end if;

  select s.company_id
  into v_company_id
  from public.email_sends s
  join public.approvals a on a.id = s.approval_id
  join public.company_memberships requester_membership
    on requester_membership.user_id = a.user_id
   and requester_membership.status = 'active'
  join public.company_memberships reviewer_membership
    on reviewer_membership.company_id = requester_membership.company_id
   and reviewer_membership.user_id = p_actor_user_id
   and reviewer_membership.status = 'active'
  where s.id = p_email_send_id
    and a.status = 'executing'
    and public.user_can_review_approval(a.user_id, p_actor_user_id)
    and s.company_id = requester_membership.company_id
    and (p_expected_company_id is null or s.company_id = p_expected_company_id)
  limit 1;

  return v_company_id;
end;
$function$;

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
  v_company_id uuid;
  v_audit_id uuid;
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_audit_details jsonb;
  v_audit_action text;
  v_audit_outcome public.audit_outcome;
  v_error_code text;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;

  if p_decision not in ('approved', 'rejected', 'needs_changes') then
    raise exception 'unsupported approval decision';
  end if;

  if jsonb_typeof(v_details) <> 'object' then
    raise exception 'approval decision details must be a json object';
  end if;

  select a.* into v_approval
  from public.approvals a
  where a.id = p_approval_id
  for update;

  if not found then
    raise exception 'approval not found';
  end if;

  if v_approval.user_id = v_user_id then
    raise exception 'self approval is not allowed';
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

create or replace function public.acquire_email_send_attempt(
  p_email_send_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid,
  p_lease_seconds integer default 300,
  p_reason text default 'initial'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_send public.email_sends%rowtype;
  v_company_id uuid;
  v_renewal boolean;
  v_lease_expires_at timestamptz;
begin
  if p_lease_seconds is null or p_lease_seconds < 30 or p_lease_seconds > 900 then
    raise exception 'invalid execution lease duration';
  end if;

  if p_reason not in ('initial', 'retry', 'manual') then
    raise exception 'unsupported email send attempt reason';
  end if;

  v_company_id := public.email_send_company_id_for_reviewer(
    p_email_send_id,
    p_actor_user_id,
    p_expected_company_id
  );
  if v_company_id is null then
    raise exception 'email send review is not allowed';
  end if;

  select s.* into v_send
  from public.email_sends s
  where s.id = p_email_send_id
    and s.company_id = v_company_id
  for update;

  if not found then
    raise exception 'email send not found';
  end if;

  if v_send.execution_attempt_id is null then
    if v_send.status <> 'not_sent'
      or v_send.recovery_state <> 'none'
      or v_send.reconciliation_required
      or v_send.provider_contacted_at is not null then
      raise exception 'email send is not ready for a new attempt';
    end if;
    v_renewal := false;
  elsif v_send.execution_attempt_id = p_attempt_id then
    if v_send.execution_lease_expires_at is null or v_send.execution_lease_expires_at <= now() then
      raise exception 'email send attempt lease has expired';
    end if;
    if v_send.provider_contacted_at is not null then
      raise exception 'email send attempt already contacted the provider';
    end if;
    v_renewal := true;
  else
    raise exception 'email send attempt already exists';
  end if;

  v_lease_expires_at := now() + (p_lease_seconds || ' seconds')::interval;

  update public.email_sends
  set status = 'executing',
      execution_attempt_id = p_attempt_id,
      execution_lease_expires_at = v_lease_expires_at,
      provider_contacted_at = null,
      recovery_state = 'in_progress',
      reconciliation_required = false,
      provider_reconciliation_result = 'none',
      updated_at = now()
  where id = p_email_send_id;

  return jsonb_build_object(
    'status', case when v_renewal then 'renewed' else 'acquired' end,
    'companyId', v_company_id,
    'attemptId', p_attempt_id,
    'executionLeaseExpiresAt', v_lease_expires_at
  );
end;
$function$;

create or replace function public.mark_email_send_provider_contacted(
  p_email_send_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_send public.email_sends%rowtype;
  v_company_id uuid;
begin
  v_company_id := public.email_send_company_id_for_reviewer(
    p_email_send_id,
    p_actor_user_id,
    p_expected_company_id
  );
  if v_company_id is null then
    raise exception 'email send review is not allowed';
  end if;

  select s.* into v_send
  from public.email_sends s
  where s.id = p_email_send_id
    and s.company_id = v_company_id
  for update;

  if not found then
    raise exception 'email send not found';
  end if;

  if v_send.execution_attempt_id is distinct from p_attempt_id
    or v_send.status <> 'executing'
    or v_send.recovery_state <> 'in_progress'
    or v_send.execution_lease_expires_at is null
    or v_send.execution_lease_expires_at <= now() then
    raise exception 'email send attempt is not active';
  end if;

  if v_send.provider_contacted_at is not null then
    return jsonb_build_object(
      'status', 'already_marked',
      'companyId', v_company_id,
      'providerContactedAt', v_send.provider_contacted_at
    );
  end if;

  update public.email_sends
  set provider_contacted_at = now(),
      last_provider_check_at = now(),
      updated_at = now()
  where id = p_email_send_id;

  return jsonb_build_object(
    'status', 'marked',
    'companyId', v_company_id,
    'providerContactedAt', now()
  );
end;
$function$;

create or replace function public.persist_email_send_attempt_result(
  p_email_send_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid,
  p_state text,
  p_provider_message_id text default null,
  p_provider_status text default null,
  p_provider_details jsonb default '{}'::jsonb,
  p_failure_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_send public.email_sends%rowtype;
  v_company_id uuid;
  v_state public.email_send_status;
  v_details jsonb := coalesce(p_provider_details, '{}'::jsonb);
begin
  if p_state not in ('accepted', 'uncertain', 'failed') then
    raise exception 'unsupported email send result state';
  end if;

  if jsonb_typeof(v_details) <> 'object' then
    raise exception 'email send details must be a json object';
  end if;

  v_company_id := public.email_send_company_id_for_reviewer(
    p_email_send_id,
    p_actor_user_id,
    p_expected_company_id
  );
  if v_company_id is null then
    raise exception 'email send review is not allowed';
  end if;

  select s.* into v_send
  from public.email_sends s
  where s.id = p_email_send_id
    and s.company_id = v_company_id
  for update;

  if not found then
    raise exception 'email send not found';
  end if;

  if v_send.execution_attempt_id is null or v_send.execution_attempt_id <> p_attempt_id then
    raise exception 'email send attempt is not active';
  end if;

  if v_send.status <> 'executing' or v_send.recovery_state <> 'in_progress' then
    raise exception 'email send attempt is not active';
  end if;

  if p_state in ('accepted', 'uncertain') and v_send.provider_contacted_at is null then
    raise exception 'provider contact was not recorded';
  end if;

  v_state := p_state::public.email_send_status;
  v_details := coalesce(v_send.provider_details, '{}'::jsonb) || v_details || jsonb_build_object(
    'attemptId', p_attempt_id,
    'persistedAt', now()
  );

  if p_failure_reason is not null then
    v_details := v_details || jsonb_build_object('failureReason', public.sanitize_audit_text(p_failure_reason));
  end if;

  update public.email_sends
  set status = v_state,
      provider_message_id = coalesce(p_provider_message_id, provider_message_id),
      provider_status = coalesce(p_provider_status, provider_status),
      provider_details = v_details,
      sent_at = case when v_state = 'accepted' then coalesce(sent_at, now()) else sent_at end,
      recovery_state = case
        when v_state = 'accepted' then 'provider_accepted'
        when v_state = 'uncertain' then 'uncertain'
        else 'provider_rejected'
      end,
      reconciliation_required = v_state = 'uncertain',
      provider_reconciliation_result = 'none',
      execution_lease_expires_at = null,
      last_provider_check_at = now(),
      updated_at = now()
  where id = p_email_send_id;

  return jsonb_build_object(
    'status', 'persisted',
    'state', p_state,
    'companyId', v_company_id,
    'providerMessageId', coalesce(p_provider_message_id, v_send.provider_message_id)
  );
end;
$function$;

create or replace function public.record_email_send_reconciliation(
  p_email_send_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid,
  p_outcome text,
  p_provider_message_id text default null,
  p_provider_status text default null,
  p_details jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_send public.email_sends%rowtype;
  v_company_id uuid;
  v_details jsonb := coalesce(p_details, '{}'::jsonb);
  v_next_status public.email_send_status;
  v_next_recovery_state text;
  v_next_reconciliation_required boolean;
begin
  if p_outcome not in ('accepted', 'rejected', 'not_found', 'uncertain') then
    raise exception 'unsupported email send reconciliation outcome';
  end if;

  if jsonb_typeof(v_details) <> 'object' then
    raise exception 'email send reconciliation details must be a json object';
  end if;

  v_company_id := public.email_send_company_id_for_reviewer(
    p_email_send_id,
    p_actor_user_id,
    p_expected_company_id
  );
  if v_company_id is null then
    raise exception 'email send review is not allowed';
  end if;

  select s.* into v_send
  from public.email_sends s
  where s.id = p_email_send_id
    and s.company_id = v_company_id
  for update;

  if not found then
    raise exception 'email send not found';
  end if;

  if v_send.execution_attempt_id is null or v_send.execution_attempt_id <> p_attempt_id then
    raise exception 'email send attempt is not active';
  end if;

  if v_send.status <> 'uncertain'
    or v_send.recovery_state not in ('uncertain', 'reconciliation_required')
    or not v_send.reconciliation_required
    or v_send.provider_contacted_at is null then
    raise exception 'email send is not awaiting reconciliation';
  end if;

  v_next_status := case
    when p_outcome = 'accepted' then 'accepted'::public.email_send_status
    when p_outcome = 'rejected' then 'failed'::public.email_send_status
    else 'uncertain'::public.email_send_status
  end;
  v_next_recovery_state := case
    when p_outcome = 'accepted' then 'provider_accepted'
    when p_outcome = 'rejected' then 'provider_rejected'
    when p_outcome = 'not_found' then 'safe_to_retry'
    else 'uncertain'
  end;
  v_next_reconciliation_required := p_outcome = 'uncertain';
  v_details := coalesce(v_send.provider_details, '{}'::jsonb) || v_details || jsonb_build_object(
    'attemptId', p_attempt_id,
    'reconciliationOutcome', p_outcome,
    'reconciledAt', now()
  );

  update public.email_sends
  set status = v_next_status,
      provider_message_id = case
        when p_outcome = 'not_found' then null
        else coalesce(p_provider_message_id, provider_message_id)
      end,
      provider_status = coalesce(p_provider_status, provider_status),
      provider_details = v_details,
      sent_at = case when p_outcome = 'accepted' then coalesce(sent_at, now()) else sent_at end,
      recovery_state = v_next_recovery_state,
      reconciliation_required = v_next_reconciliation_required,
      provider_reconciliation_result = p_outcome,
      execution_lease_expires_at = null,
      last_provider_check_at = now(),
      updated_at = now()
  where id = p_email_send_id;

  return jsonb_build_object(
    'status', 'reconciled',
    'outcome', p_outcome,
    'recoveryState', v_next_recovery_state,
    'companyId', v_company_id
  );
end;
$function$;

create or replace function public.mark_email_send_for_review(
  p_email_send_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_send public.email_sends%rowtype;
  v_company_id uuid;
  v_details jsonb;
begin
  v_company_id := public.email_send_company_id_for_reviewer(
    p_email_send_id,
    p_actor_user_id,
    p_expected_company_id
  );
  if v_company_id is null then
    raise exception 'email send review is not allowed';
  end if;

  select s.* into v_send
  from public.email_sends s
  where s.id = p_email_send_id
    and s.company_id = v_company_id
  for update;

  if not found then
    raise exception 'email send not found';
  end if;

  if v_send.execution_attempt_id is null or v_send.execution_attempt_id <> p_attempt_id then
    raise exception 'email send attempt is not active';
  end if;

  if v_send.provider_contacted_at is null then
    raise exception 'provider contact was not recorded';
  end if;

  if v_send.status not in ('executing', 'uncertain')
    or v_send.recovery_state not in ('in_progress', 'uncertain', 'reconciliation_required', 'safe_to_retry') then
    raise exception 'email send cannot be marked for review';
  end if;

  v_details := coalesce(v_send.provider_details, '{}'::jsonb) || jsonb_build_object(
    'attemptId', p_attempt_id,
    'reviewReason', public.sanitize_audit_text(p_reason),
    'reviewedAt', now()
  );

  update public.email_sends
  set status = case when v_send.status = 'executing' then 'uncertain'::public.email_send_status else status end,
      recovery_state = 'reconciliation_required',
      reconciliation_required = true,
      provider_reconciliation_result = 'uncertain',
      provider_details = v_details,
      execution_lease_expires_at = null,
      updated_at = now()
  where id = p_email_send_id;

  return jsonb_build_object(
    'status', 'marked_for_review',
    'companyId', v_company_id
  );
end;
$function$;

create or replace function public.release_email_send_attempt(
  p_email_send_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_send public.email_sends%rowtype;
  v_company_id uuid;
begin
  v_company_id := public.email_send_company_id_for_reviewer(
    p_email_send_id,
    p_actor_user_id,
    p_expected_company_id
  );
  if v_company_id is null then
    raise exception 'email send review is not allowed';
  end if;

  select s.* into v_send
  from public.email_sends s
  where s.id = p_email_send_id
    and s.company_id = v_company_id
  for update;

  if not found then
    return jsonb_build_object('status', 'noop', 'companyId', v_company_id);
  end if;

  if v_send.execution_attempt_id is distinct from p_attempt_id
    or v_send.status <> 'executing'
    or v_send.recovery_state <> 'in_progress'
    or v_send.provider_contacted_at is not null then
    return jsonb_build_object('status', 'noop', 'companyId', v_company_id);
  end if;

  update public.email_sends
  set status = 'not_sent',
      execution_attempt_id = null,
      execution_lease_expires_at = null,
      provider_contacted_at = null,
      recovery_state = 'none',
      reconciliation_required = false,
      provider_reconciliation_result = 'none',
      provider_message_id = null,
      provider_status = null,
      provider_details = jsonb_build_object('releaseReason', 'provider_not_contacted'),
      attempt_count = attempt_count + 1,
      sent_at = null,
      updated_at = now()
  where id = p_email_send_id;

  return jsonb_build_object('status', 'released', 'companyId', v_company_id);
end;
$function$;

create or replace function public.mark_email_send_for_retry(
  p_email_send_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_expected_company_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_send public.email_sends%rowtype;
  v_company_id uuid;
begin
  v_company_id := public.email_send_company_id_for_reviewer(
    p_email_send_id,
    p_actor_user_id,
    p_expected_company_id
  );
  if v_company_id is null then
    raise exception 'email send review is not allowed';
  end if;

  select s.* into v_send
  from public.email_sends s
  where s.id = p_email_send_id
    and s.company_id = v_company_id
  for update;

  if not found then
    raise exception 'email send not found';
  end if;

  if v_send.execution_attempt_id is null or v_send.execution_attempt_id <> p_attempt_id then
    raise exception 'email send attempt is not active';
  end if;

  if v_send.recovery_state <> 'safe_to_retry'
    or v_send.reconciliation_required
    or v_send.provider_reconciliation_result <> 'not_found'
    or v_send.status <> 'uncertain'
    or v_send.provider_contacted_at is null then
    raise exception 'email send is not safe to retry';
  end if;

  update public.email_sends
  set status = 'not_sent',
      provider_message_id = null,
      provider_status = null,
      provider_details = jsonb_build_object('retryReason', public.sanitize_audit_text(p_reason)),
      execution_attempt_id = null,
      execution_lease_expires_at = null,
      provider_contacted_at = null,
      recovery_state = 'none',
      reconciliation_required = false,
      provider_reconciliation_result = 'none',
      last_provider_check_at = now(),
      attempt_count = attempt_count + 1,
      sent_at = null,
      updated_at = now()
  where id = p_email_send_id;

  return jsonb_build_object(
    'status', 'retry_ready',
    'companyId', v_company_id,
    'attemptId', null
  );
end;
$function$;

create or replace function public.list_recoverable_email_sends(
  p_actor_user_id uuid,
  p_expected_company_id uuid
)
returns setof jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_company_id uuid;
begin
  if p_actor_user_id is null or p_expected_company_id is null then
    return;
  end if;

  return query
  select jsonb_build_object(
    'id', s.id,
    'companyId', s.company_id,
    'approvalId', s.approval_id,
    'accountId', s.account_id,
    'provider', s.provider,
    'fromAddress', s.from_address,
    'toAddresses', s.to_addresses,
    'ccAddresses', s.cc_addresses,
    'bccAddresses', s.bcc_addresses,
    'subject', s.subject,
    'bodySha256', s.body_sha256,
    'idempotencyKey', s.idempotency_key,
    'requestId', s.request_id,
    'status', s.status::text,
    'providerMessageId', s.provider_message_id,
    'providerStatus', s.provider_status,
    'recoveryState', s.recovery_state,
    'reconciliationRequired', s.reconciliation_required,
    'providerReconciliationResult', s.provider_reconciliation_result,
    'executionAttemptId', s.execution_attempt_id,
    'executionLeaseExpiresAt', s.execution_lease_expires_at,
    'providerContactedAt', s.provider_contacted_at,
    'attemptCount', s.attempt_count,
    'requesterUserId', a.user_id,
    'approvalToolName', a.tool_name,
    'approvalTaskId', a.task_id,
    'approvalDetails', a.details,
    'approvalRawArguments', a.raw_arguments
  )
  from public.email_sends s
  join public.approvals a on a.id = s.approval_id
  where a.status = 'executing'
    and s.execution_attempt_id is not null
    and s.company_id = p_expected_company_id
    and s.company_id = public.email_send_company_id_for_reviewer(
      s.id,
      p_actor_user_id,
      p_expected_company_id
    )
    and (
      s.recovery_state in ('uncertain', 'reconciliation_required', 'safe_to_retry')
      or (
        s.recovery_state = 'in_progress'
        and s.execution_lease_expires_at is not null
        and s.execution_lease_expires_at < now()
      )
    );
end;
$function$;

create or replace function public.mark_email_account_revocation_state(
  p_account_id uuid,
  p_company_id uuid,
  p_state text,
  p_provider_result text,
  p_actor_user_id uuid,
  p_error text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_account public.email_accounts%rowtype;
begin
  if p_state not in ('revoked', 'retry_required', 'unsupported') then
    raise exception 'unsupported email account revocation state';
  end if;

  if p_provider_result not in ('revoked', 'already_invalid', 'failed', 'uncertain', 'unsupported') then
    raise exception 'unsupported provider revocation result';
  end if;

  if p_state = 'revoked' and p_provider_result not in ('revoked', 'already_invalid') then
    raise exception 'provider revocation was not confirmed';
  end if;

  if p_state = 'retry_required' and p_provider_result not in ('failed', 'uncertain') then
    raise exception 'provider revocation retry state is invalid';
  end if;

  if p_state = 'unsupported' and p_provider_result <> 'unsupported' then
    raise exception 'provider revocation unsupported state is invalid';
  end if;

  if not public.user_has_active_company_membership(p_company_id, p_actor_user_id) then
    raise exception 'company membership is required';
  end if;

  if not exists (
    select 1
    from public.employee_profiles
    where id = p_actor_user_id
      and status = 'active'
  ) then
    raise exception 'active employee profile is required';
  end if;

  select a.* into v_account
  from public.email_accounts a
  where a.id = p_account_id
    and a.company_id = p_company_id
  for update;

  if not found then
    raise exception 'email account not found';
  end if;

  if v_account.owner_user_id <> p_actor_user_id then
    raise exception 'email account owner authorization is required';
  end if;

  update public.email_accounts
  set revoke_required = p_state = 'retry_required',
      revoke_attempted_at = now(),
      revoke_last_error = public.sanitize_audit_text(p_error),
      revoked_at = case when p_state = 'revoked' then coalesce(revoked_at, now()) else revoked_at end,
      updated_at = now()
  where id = p_account_id;

  return jsonb_build_object(
    'status', 'updated',
    'revocationState', p_state,
    'providerRevocationResult', p_provider_result,
    'companyId', p_company_id
  );
end;
$function$;

alter function public.email_send_company_id_for_reviewer(uuid, uuid, uuid) owner to postgres;
alter function public.decide_company_approval(uuid, approval_status, jsonb) owner to postgres;
alter function public.acquire_email_send_attempt(uuid, uuid, uuid, uuid, integer, text) owner to postgres;
alter function public.mark_email_send_provider_contacted(uuid, uuid, uuid, uuid) owner to postgres;
alter function public.persist_email_send_attempt_result(uuid, uuid, uuid, uuid, text, text, text, jsonb, text) owner to postgres;
alter function public.record_email_send_reconciliation(uuid, uuid, uuid, uuid, text, text, text, jsonb) owner to postgres;
alter function public.mark_email_send_for_review(uuid, uuid, uuid, uuid, text) owner to postgres;
alter function public.release_email_send_attempt(uuid, uuid, uuid, uuid) owner to postgres;
alter function public.mark_email_send_for_retry(uuid, uuid, uuid, uuid, text) owner to postgres;
alter function public.list_recoverable_email_sends(uuid, uuid) owner to postgres;
alter function public.mark_email_account_revocation_state(uuid, uuid, text, text, uuid, text) owner to postgres;

drop function if exists public.decide_company_approval(uuid, approval_status);

revoke all on function public.email_send_company_id_for_reviewer(uuid, uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.decide_company_approval(uuid, approval_status, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.acquire_email_send_attempt(uuid, uuid, uuid, uuid, integer, text) from public, anon, authenticated, service_role;
revoke all on function public.mark_email_send_provider_contacted(uuid, uuid, uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.persist_email_send_attempt_result(uuid, uuid, uuid, uuid, text, text, text, jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.record_email_send_reconciliation(uuid, uuid, uuid, uuid, text, text, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.mark_email_send_for_review(uuid, uuid, uuid, uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.release_email_send_attempt(uuid, uuid, uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.mark_email_send_for_retry(uuid, uuid, uuid, uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.list_recoverable_email_sends(uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.mark_email_account_revocation_state(uuid, uuid, text, text, uuid, text) from public, anon, authenticated, service_role;

grant execute on function public.email_send_company_id_for_reviewer(uuid, uuid, uuid) to service_role, postgres;
grant execute on function public.decide_company_approval(uuid, approval_status, jsonb) to authenticated, postgres;
grant execute on function public.acquire_email_send_attempt(uuid, uuid, uuid, uuid, integer, text) to service_role, postgres;
grant execute on function public.mark_email_send_provider_contacted(uuid, uuid, uuid, uuid) to service_role, postgres;
grant execute on function public.persist_email_send_attempt_result(uuid, uuid, uuid, uuid, text, text, text, jsonb, text) to service_role, postgres;
grant execute on function public.record_email_send_reconciliation(uuid, uuid, uuid, uuid, text, text, text, jsonb) to service_role, postgres;
grant execute on function public.mark_email_send_for_review(uuid, uuid, uuid, uuid, text) to service_role, postgres;
grant execute on function public.release_email_send_attempt(uuid, uuid, uuid, uuid) to service_role, postgres;
grant execute on function public.mark_email_send_for_retry(uuid, uuid, uuid, uuid, text) to service_role, postgres;
grant execute on function public.list_recoverable_email_sends(uuid, uuid) to service_role, postgres;
grant execute on function public.mark_email_account_revocation_state(uuid, uuid, text, text, uuid, text) to service_role, postgres;
