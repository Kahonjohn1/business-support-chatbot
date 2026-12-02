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

drop function if exists public.expire_due_approvals(integer);

create or replace function public.expire_due_approvals(
  p_company_id uuid,
  p_limit integer default 100
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_approval public.approvals%rowtype;
  v_audit_id uuid;
  v_decision_at timestamptz;
  v_approvals jsonb := '[]'::jsonb;
  v_count integer := 0;
begin
  if p_company_id is distinct from v_company_id then
    raise exception 'only the Marque company can be managed';
  end if;

  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'expiry batch size must be between 1 and 1000';
  end if;

  if not exists (
    select 1
    from public.companies c
    where c.id = v_company_id
  ) then
    raise exception 'Marque company record not found';
  end if;

  for v_approval in
    select a.*
    from public.approvals a
    join public.company_memberships m
      on m.user_id = a.user_id
     and m.company_id = v_company_id
    where a.status = 'pending'::public.approval_status
      and a.decision_by is null
      and a.expires_at <= now()
    order by a.expires_at asc
    limit p_limit
    for update of a skip locked
  loop
    update public.approvals a
    set status = 'expired'::public.approval_status,
        decision_by = 'system',
        decision_at = now(),
        updated_at = now()
    where a.id = v_approval.id
      and a.status = 'pending'::public.approval_status
      and a.decision_by is null
      and a.expires_at <= now()
    returning a.decision_at into v_decision_at;

    if not found then
      continue;
    end if;

    insert into public.audit_events (
      company_id,
      user_id,
      request_id,
      tool_name,
      operation,
      action,
      outcome,
      approval_id,
      error_code,
      details
    )
    values (
      v_company_id,
      null,
      public.sanitize_audit_text(v_approval.request_id),
      public.sanitize_audit_text(v_approval.tool_name),
      'approval_expired',
      'tool_dispatch',
      'denied'::public.audit_outcome,
      v_approval.id,
      'approval_expired',
      jsonb_build_object(
        'approvalId', v_approval.id,
        'approvalRef', v_approval.approval_ref,
        'requesterUserId', v_approval.user_id,
        'expiresAt', v_approval.expires_at,
        'decisionAt', v_decision_at,
        'decision', 'expired',
        'system', true,
        'companyId', v_company_id
      )
    )
    returning id into v_audit_id;

    if v_audit_id is null then
      raise exception 'approval expiry audit event could not be recorded';
    end if;

    v_count := v_count + 1;
    v_approvals := v_approvals || jsonb_build_array(
      jsonb_build_object(
        'id', v_approval.id,
        'decisionAt', v_decision_at,
        'auditEventId', v_audit_id
      )
    );
  end loop;

  return jsonb_build_object(
    'status', 'expired',
    'companyId', v_company_id,
    'count', v_count,
    'approvals', v_approvals
  );
end;
$function$;

alter function public.decide_company_approval(uuid, approval_status, jsonb) owner to postgres;
alter function public.expire_due_approvals(uuid, integer) owner to postgres;

revoke all on function public.decide_company_approval(uuid, approval_status, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.expire_due_approvals(uuid, integer) from public, anon, authenticated, service_role;

grant execute on function public.decide_company_approval(uuid, approval_status, jsonb) to authenticated, postgres;
grant execute on function public.expire_due_approvals(uuid, integer) to service_role, postgres;
