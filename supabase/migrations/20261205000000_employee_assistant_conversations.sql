-- Private, per-employee transcripts for the AI Business Assistant.
--
-- These tables are intentionally separate from public.conversations /
-- public.messages, which back the customer support chat and are referenced by
-- public.approvals. An employee's assistant history must never be readable by
-- another employee, including managers or admins in the same company.

create table public.employee_assistant_conversations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  title_source text not null default 'auto',
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint employee_assistant_conversations_title_check
    check (char_length(btrim(title)) between 1 and 160),
  constraint employee_assistant_conversations_title_source_check
    check (title_source in ('auto', 'manual')),
  -- Required as the target of the messages' composite foreign key so a message
  -- can never point at a conversation owned by another employee or company.
  constraint employee_assistant_conversations_scope_unique
    unique (id, company_id, user_id)
);

alter table public.employee_assistant_conversations owner to postgres;
alter table public.employee_assistant_conversations enable row level security;

create table public.employee_assistant_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null,
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null,
  content text not null,
  client_message_id text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.now(),
  constraint employee_assistant_messages_role_check
    check (role in ('user', 'assistant')),
  constraint employee_assistant_messages_content_check
    check (char_length(btrim(content)) between 1 and 20000),
  constraint employee_assistant_messages_client_id_check
    check (client_message_id ~ '^[A-Za-z0-9:_-]{1,200}$'),
  constraint employee_assistant_messages_metadata_check
    check (jsonb_typeof(metadata) = 'object'),
  constraint employee_assistant_messages_conversation_fkey
    foreign key (conversation_id, company_id, user_id)
    references public.employee_assistant_conversations (id, company_id, user_id)
    on delete cascade,
  -- Idempotency key: a retried request cannot create a duplicate message.
  constraint employee_assistant_messages_client_id_unique
    unique (company_id, user_id, client_message_id)
);

alter table public.employee_assistant_messages owner to postgres;
alter table public.employee_assistant_messages enable row level security;

create index employee_assistant_conversations_owner_updated_idx
  on public.employee_assistant_conversations (company_id, user_id, updated_at desc);

create index employee_assistant_messages_conversation_idx
  on public.employee_assistant_messages (conversation_id, created_at, id);

revoke all on table public.employee_assistant_conversations
  from public, anon, authenticated, service_role;
revoke all on table public.employee_assistant_messages
  from public, anon, authenticated, service_role;

grant select, insert, update, delete on table public.employee_assistant_conversations
  to authenticated;
grant select, insert on table public.employee_assistant_messages
  to authenticated;

create policy employee_assistant_conversations_select_owner
on public.employee_assistant_conversations
for select
to authenticated
using (
  user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
);

create policy employee_assistant_conversations_insert_owner
on public.employee_assistant_conversations
for insert
to authenticated
with check (
  user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
);

create policy employee_assistant_conversations_update_owner
on public.employee_assistant_conversations
for update
to authenticated
using (
  user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
)
with check (
  user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
);

create policy employee_assistant_conversations_delete_owner
on public.employee_assistant_conversations
for delete
to authenticated
using (
  user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
);

create policy employee_assistant_messages_select_owner
on public.employee_assistant_messages
for select
to authenticated
using (
  user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
);

create policy employee_assistant_messages_insert_owner
on public.employee_assistant_messages
for insert
to authenticated
with check (
  user_id = (select auth.uid())
  and public.has_active_company_membership(company_id)
);

-- Conversation ownership and company scope are immutable. Title edits and the
-- updated_at bump remain allowed.
create or replace function public.protect_employee_assistant_conversation_scope()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  if new.company_id is distinct from old.company_id
    or new.user_id is distinct from old.user_id
  then
    raise exception using
      errcode = '42501',
      message = 'assistant conversation ownership cannot change';
  end if;
  return new;
end;
$function$;

alter function public.protect_employee_assistant_conversation_scope() owner to postgres;
revoke all on function public.protect_employee_assistant_conversation_scope()
  from public, anon, authenticated, service_role;

-- Stored transcript messages are append-only. Deletion only happens through the
-- conversation cascade, which does not require the authenticated delete grant.
create or replace function public.protect_employee_assistant_message()
returns trigger
language plpgsql
set search_path = ''
as $function$
begin
  raise exception using
    errcode = '42501',
    message = 'assistant messages are append-only';
end;
$function$;

alter function public.protect_employee_assistant_message() owner to postgres;
revoke all on function public.protect_employee_assistant_message()
  from public, anon, authenticated, service_role;

create trigger employee_assistant_conversations_protect_scope
before update of company_id, user_id
on public.employee_assistant_conversations
for each row
execute function public.protect_employee_assistant_conversation_scope();

create trigger employee_assistant_conversations_set_updated_at
before update
on public.employee_assistant_conversations
for each row
execute function public.set_updated_at();

create trigger employee_assistant_messages_append_only
before update
on public.employee_assistant_messages
for each row
execute function public.protect_employee_assistant_message();
