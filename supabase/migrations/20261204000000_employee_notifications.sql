create table public.employee_notifications (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  recipient_user_id uuid not null references auth.users(id) on delete cascade,
  notification_type text not null,
  message text not null,
  resource_type text,
  resource_id uuid,
  read_at timestamptz,
  dedupe_key text not null,
  created_at timestamptz not null default pg_catalog.now(),
  constraint employee_notifications_type_check
    check (notification_type in (
      'ai_task_approval_pending',
      'ai_task_approved',
      'ai_task_rejected',
      'ai_task_created'
    )),
  constraint employee_notifications_message_check
    check (char_length(btrim(message)) between 1 and 240),
  constraint employee_notifications_resource_check
    check (
      (resource_type is null and resource_id is null)
      or (
        resource_type is not null
        and resource_type = 'approval'
        and resource_id is not null
      )
    ),
  constraint employee_notifications_dedupe_key_check
    check (char_length(btrim(dedupe_key)) between 1 and 200),
  constraint employee_notifications_event_recipient_unique
    unique (company_id, recipient_user_id, dedupe_key)
);

alter table public.employee_notifications owner to postgres;
alter table public.employee_notifications enable row level security;

revoke all on table public.employee_notifications
  from public, anon, authenticated, service_role;
grant select on table public.employee_notifications to authenticated;

create policy employee_notifications_select_own_active_membership
on public.employee_notifications
for select
to authenticated
using (
  recipient_user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
);

create index employee_notifications_recipient_created_idx
  on public.employee_notifications (company_id, recipient_user_id, created_at desc);

create index employee_notifications_recipient_unread_idx
  on public.employee_notifications (company_id, recipient_user_id, created_at desc)
  where read_at is null;

create or replace function public.mark_employee_notification_read(p_notification_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception using
      errcode = '42501',
      message = 'authenticated user required';
  end if;

  update public.employee_notifications n
  set read_at = coalesce(n.read_at, pg_catalog.now())
  where n.id = p_notification_id
    and n.recipient_user_id = v_user_id
    and public.user_has_active_company_membership(n.company_id, v_user_id);

  return found;
end;
$function$;

alter function public.mark_employee_notification_read(uuid) owner to postgres;
revoke all on function public.mark_employee_notification_read(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.mark_employee_notification_read(uuid)
  to authenticated, postgres;

create or replace function public.notify_ai_task_approval_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_notification_type text;
  v_message text;
  v_assignee_id uuid;
begin
  if tg_op = 'INSERT' then
    if new.tool_name is distinct from 'request_task_creation'
      or new.status::text <> 'pending'
    then
      return new;
    end if;

    insert into public.employee_notifications (
      company_id,
      recipient_user_id,
      notification_type,
      message,
      resource_type,
      resource_id,
      dedupe_key
    )
    select
      new.company_id,
      cm.user_id,
      'ai_task_approval_pending',
      'An AI task request is waiting for approval.',
      'approval',
      new.id,
      'ai_task_pending:' || new.id::text
    from public.company_memberships cm
    join public.employee_profiles ep on ep.id = cm.user_id
    where cm.company_id = new.company_id
      and cm.status = 'active'
      and ep.status = 'active'
      and ep.role::text in ('manager', 'admin')
      and cm.user_id <> new.user_id
      and public.user_can_review_ai_task_creation(
        new.company_id,
        new.user_id,
        cm.user_id
      )
    on conflict (company_id, recipient_user_id, dedupe_key) do nothing;

    return new;
  end if;

  if old.tool_name is distinct from 'request_task_creation'
    or new.tool_name is distinct from 'request_task_creation'
  then
    return new;
  end if;

  if old.status::text = 'pending'
    and new.status::text in ('approved', 'rejected')
  then
    if new.status::text = 'approved' then
      v_notification_type := 'ai_task_approved';
      v_message := 'Your AI task request was approved.';
    else
      v_notification_type := 'ai_task_rejected';
      v_message := 'Your AI task request was rejected.';
    end if;

    insert into public.employee_notifications (
      company_id,
      recipient_user_id,
      notification_type,
      message,
      dedupe_key
    )
    select
      new.company_id,
      new.user_id,
      v_notification_type,
      v_message,
      'ai_task_decision:' || new.id::text || ':' || new.status::text
    where public.user_has_active_company_membership(new.company_id, new.user_id)
    on conflict (company_id, recipient_user_id, dedupe_key) do nothing;

    return new;
  end if;

  if old.status::text = 'executing'
    and new.status::text = 'executed'
    and new.task_id is not null
  then
    select d.assignee_id
    into v_assignee_id
    from public.assistant_task_drafts d
    join public.assistant_workflows w
      on w.id = d.workflow_id
     and w.company_id = d.company_id
     and w.requester_user_id = d.requester_user_id
    where d.id = new.draft_id
      and d.workflow_id = new.workflow_id
      and d.company_id = new.company_id
      and d.requester_user_id = new.user_id
      and d.state::text = 'executed'
      and d.executed_task_id = new.task_id
      and w.current_draft_id = d.id
      and w.state::text = 'executed'
      and w.executed_task_id = new.task_id;

    if not found then
      raise exception 'executed AI task notification binding is invalid';
    end if;

    insert into public.employee_notifications (
      company_id,
      recipient_user_id,
      notification_type,
      message,
      dedupe_key
    )
    select
      new.company_id,
      recipients.user_id,
      'ai_task_created',
      'Your approved AI task request was successfully created.',
      'ai_task_executed:' || new.id::text
    from (
      select new.user_id as user_id
      union
      select v_assignee_id
    ) recipients
    where public.user_has_active_company_membership(new.company_id, recipients.user_id)
    on conflict (company_id, recipient_user_id, dedupe_key) do nothing;
  end if;

  return new;
end;
$function$;

alter function public.notify_ai_task_approval_change() owner to postgres;

create trigger employee_notifications_ai_approval_submitted
after insert on public.approvals
for each row
execute function public.notify_ai_task_approval_change();

create trigger employee_notifications_ai_approval_updated
after update of status, task_id on public.approvals
for each row
execute function public.notify_ai_task_approval_change();

revoke all on function public.notify_ai_task_approval_change()
  from public, anon, authenticated, service_role;
