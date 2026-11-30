do $$
begin
  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public' and t.typname = 'email_account_status'
  ) then
    execute 'create type public.email_account_status as enum (''connected'', ''disconnected'', ''error'')';
  end if;

  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public' and t.typname = 'email_account_scope'
  ) then
    execute 'create type public.email_account_scope as enum (''personal'', ''shared'')';
  end if;

  if not exists (
    select 1
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = 'public' and t.typname = 'email_send_status'
  ) then
    execute 'create type public.email_send_status as enum (''not_sent'', ''accepted'', ''uncertain'', ''failed'')';
  end if;
end $$;

do $$
declare
  actual_labels text[];
begin
  select array_agg(e.enumlabel order by e.enumsortorder)
  into actual_labels
  from pg_catalog.pg_enum e
  join pg_catalog.pg_type t on t.oid = e.enumtypid
  join pg_catalog.pg_namespace n on n.oid = t.typnamespace
  where n.nspname = 'public' and t.typname = 'email_account_status';
  if actual_labels is distinct from array['connected', 'disconnected', 'error'] then
    raise exception 'unexpected email_account_status enum labels: %', coalesce(actual_labels::text, 'null');
  end if;

  select array_agg(e.enumlabel order by e.enumsortorder)
  into actual_labels
  from pg_catalog.pg_enum e
  join pg_catalog.pg_type t on t.oid = e.enumtypid
  join pg_catalog.pg_namespace n on n.oid = t.typnamespace
  where n.nspname = 'public' and t.typname = 'email_account_scope';
  if actual_labels is distinct from array['personal', 'shared'] then
    raise exception 'unexpected email_account_scope enum labels: %', coalesce(actual_labels::text, 'null');
  end if;

  select array_agg(e.enumlabel order by e.enumsortorder)
  into actual_labels
  from pg_catalog.pg_enum e
  join pg_catalog.pg_type t on t.oid = e.enumtypid
  join pg_catalog.pg_namespace n on n.oid = t.typnamespace
  where n.nspname = 'public' and t.typname = 'email_send_status';
  if actual_labels is distinct from array['not_sent', 'accepted', 'uncertain', 'failed'] then
    raise exception 'unexpected email_send_status enum labels: %', coalesce(actual_labels::text, 'null');
  end if;
end $$;

create table if not exists public.email_accounts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  provider text not null,
  provider_account_id text not null,
  email_address text not null,
  display_name text,
  scope public.email_account_scope not null default 'personal',
  status public.email_account_status not null default 'connected',
  owner_user_id uuid not null references auth.users(id) on delete cascade,
  access_token_encrypted text not null,
  refresh_token_encrypted text,
  token_expires_at timestamptz,
  token_scope text,
  token_type text not null default 'Bearer',
  last_connected_at timestamptz not null default now(),
  last_error_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint email_accounts_provider_check check (provider in ('gmail', 'outlook', 'zoho')),
  constraint email_accounts_email_check check (email_address ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  constraint email_accounts_token_check check (char_length(access_token_encrypted) > 0),
  constraint email_accounts_unique_provider_account unique (provider, provider_account_id),
  constraint email_accounts_unique_company_address unique (company_id, provider, email_address),
  constraint email_accounts_company_id_unique unique (company_id, id)
);

create table if not exists public.email_account_permissions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null,
  account_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint email_account_permissions_account_fkey
    foreign key (company_id, account_id)
    references public.email_accounts (company_id, id) on delete cascade,
  constraint email_account_permissions_unique unique (account_id, user_id)
);

create table if not exists public.email_account_selections (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null,
  updated_at timestamptz not null default now(),
  primary key (company_id, user_id),
  constraint email_account_selections_account_fkey
    foreign key (company_id, account_id)
    references public.email_accounts (company_id, id) on delete cascade
);

create table if not exists public.email_oauth_states (
  state_hash text primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null,
  code_verifier_encrypted text not null,
  redirect_to text not null default '/settings',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  constraint email_oauth_states_provider_check check (provider in ('gmail', 'outlook', 'zoho')),
  constraint email_oauth_states_expiry_check check (expires_at > created_at)
);

create table if not exists public.email_sends (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  approval_id uuid,
  request_id text not null,
  account_id uuid not null,
  provider text not null,
  from_address text not null,
  to_addresses jsonb not null,
  cc_addresses jsonb not null default '[]'::jsonb,
  bcc_addresses jsonb not null default '[]'::jsonb,
  subject text not null,
  body_sha256 text not null,
  idempotency_key text not null,
  status public.email_send_status not null default 'not_sent',
  provider_message_id text,
  provider_status text,
  provider_details jsonb not null default '{}'::jsonb,
  attempt_count integer not null default 0,
  requested_by uuid references auth.users(id) on delete set null,
  decision_by uuid references auth.users(id) on delete set null,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint email_sends_provider_check check (provider in ('gmail', 'outlook', 'zoho')),
  constraint email_sends_approval_fkey foreign key (approval_id) references public.approvals(id) on delete set null,
  constraint email_sends_account_fkey foreign key (company_id, account_id) references public.email_accounts (company_id, id) on delete restrict,
  constraint email_sends_to_array_check check (jsonb_typeof(to_addresses) = 'array'),
  constraint email_sends_cc_array_check check (jsonb_typeof(cc_addresses) = 'array'),
  constraint email_sends_bcc_array_check check (jsonb_typeof(bcc_addresses) = 'array'),
  constraint email_sends_details_object_check check (jsonb_typeof(provider_details) = 'object'),
  constraint email_sends_unique_approval unique (approval_id),
  constraint email_sends_unique_idempotency unique (idempotency_key),
  constraint email_sends_subject_check check (char_length(btrim(subject)) > 0),
  constraint email_sends_body_hash_check check (body_sha256 ~ '^[a-f0-9]{64}$')
);

-- This migration is rerunnable for the schema version it creates. If a prior partial
-- application left incompatible columns or types, reconcile that schema manually first.
do $$
begin
  alter table public.email_accounts drop constraint if exists email_accounts_id_company_unique;
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conrelid = 'public.email_accounts'::regclass
      and conname = 'email_accounts_company_id_unique'
  ) then
    alter table public.email_accounts
      add constraint email_accounts_company_id_unique unique (company_id, id);
  end if;

  alter table public.email_oauth_states
    add column if not exists redirect_to text not null default '/settings';

  alter table public.email_sends add column if not exists approval_id uuid;
  alter table public.email_sends alter column approval_id drop not null;
  alter table public.email_sends drop constraint if exists email_sends_approval_id_fkey;
  alter table public.email_sends drop constraint if exists email_sends_approval_fkey;
  alter table public.email_sends
    add constraint email_sends_approval_fkey
    foreign key (approval_id) references public.approvals(id) on delete set null;
end $$;

drop trigger if exists email_accounts_set_updated_at on public.email_accounts;
create trigger email_accounts_set_updated_at
before update on public.email_accounts
for each row execute function public.set_updated_at();

drop trigger if exists email_account_selections_set_updated_at on public.email_account_selections;
create trigger email_account_selections_set_updated_at
before update on public.email_account_selections
for each row execute function public.set_updated_at();

drop trigger if exists email_sends_set_updated_at on public.email_sends;
create trigger email_sends_set_updated_at
before update on public.email_sends
for each row execute function public.set_updated_at();

create index if not exists email_accounts_company_status_idx on public.email_accounts (company_id, status);
create index if not exists email_account_permissions_user_idx on public.email_account_permissions (user_id);
create index if not exists email_account_permissions_company_idx on public.email_account_permissions (company_id);
create index if not exists email_oauth_states_expiry_idx on public.email_oauth_states (expires_at);
create index if not exists email_sends_company_created_idx on public.email_sends (company_id, created_at desc);
create index if not exists email_sends_company_status_idx on public.email_sends (company_id, status);

alter table public.email_accounts enable row level security;
alter table public.email_account_permissions enable row level security;
alter table public.email_account_selections enable row level security;
alter table public.email_oauth_states enable row level security;
alter table public.email_sends enable row level security;

drop policy if exists "Users can read authorised email accounts" on public.email_accounts;
create policy "Users can read authorised email accounts"
on public.email_accounts for select
to authenticated
using (
  exists (
    select 1
    from public.company_memberships m
    join public.employee_profiles ep on ep.id = m.user_id
    where m.company_id = email_accounts.company_id
      and m.user_id = auth.uid()
      and m.status = 'active'
      and ep.status = 'active'
  )
  and (
    owner_user_id = auth.uid()
    or exists (
      select 1
      from public.email_account_permissions p
      where p.company_id = email_accounts.company_id
        and p.account_id = email_accounts.id
        and p.user_id = auth.uid()
    )
    or exists (
      select 1
      from public.company_memberships m2
      where m2.company_id = email_accounts.company_id
        and m2.user_id = auth.uid()
        and m2.status = 'active'
        and m2.role in ('owner', 'admin')
    )
  )
);

drop policy if exists "Users can read their email account permissions" on public.email_account_permissions;
create policy "Users can read their email account permissions"
on public.email_account_permissions for select
to authenticated
using (
  exists (
    select 1
    from public.company_memberships m
    join public.employee_profiles ep on ep.id = m.user_id
    where m.company_id = email_account_permissions.company_id
      and m.user_id = auth.uid()
      and m.status = 'active'
      and ep.status = 'active'
  )
  and (
    user_id = auth.uid()
    or exists (
      select 1
      from public.company_memberships m2
      where m2.company_id = email_account_permissions.company_id
        and m2.user_id = auth.uid()
        and m2.status = 'active'
        and m2.role in ('owner', 'admin')
    )
  )
);

drop policy if exists "Users can read their email account selection" on public.email_account_selections;
create policy "Users can read their email account selection"
on public.email_account_selections for select
to authenticated
using (
  user_id = auth.uid()
  and exists (
    select 1
    from public.company_memberships m
    join public.employee_profiles ep on ep.id = m.user_id
    where m.company_id = email_account_selections.company_id
      and m.user_id = auth.uid()
      and m.status = 'active'
      and ep.status = 'active'
  )
);

drop policy if exists "Company members can read email send records" on public.email_sends;
drop policy if exists "Authorized users can read email send records" on public.email_sends;
create policy "Authorized users can read email send records"
on public.email_sends for select
to authenticated
using (
  requested_by = auth.uid()
  or decision_by = auth.uid()
  or exists (
    select 1
    from public.email_accounts ea
    where ea.id = email_sends.account_id
      and ea.company_id = email_sends.company_id
      and ea.owner_user_id = auth.uid()
  )
  or exists (
    select 1
    from public.company_memberships m
    join public.employee_profiles p on p.id = m.user_id
    where m.company_id = email_sends.company_id
      and m.user_id = auth.uid()
      and m.status = 'active'
      and p.status = 'active'
      and (p.role in ('manager', 'admin') or m.role in ('owner', 'admin'))
  )
);

revoke all on public.email_accounts from public, anon, authenticated;
revoke all on public.email_account_permissions from public, anon, authenticated;
revoke all on public.email_account_selections from public, anon, authenticated;
revoke all on public.email_oauth_states from public, anon, authenticated;
revoke all on public.email_sends from public, anon, authenticated;

revoke all on type public.email_account_status from public, anon;
revoke all on type public.email_account_scope from public, anon;
revoke all on type public.email_send_status from public, anon;
grant usage on type public.email_account_status, public.email_account_scope, public.email_send_status to authenticated, service_role;

grant select (
  id, company_id, provider, email_address, display_name, scope, status,
  owner_user_id, last_connected_at, last_error_at, created_at, updated_at
) on public.email_accounts to authenticated;
grant select (id, company_id, account_id, user_id, created_at) on public.email_account_permissions to authenticated;
grant select (company_id, user_id, account_id, updated_at) on public.email_account_selections to authenticated;
grant select on public.email_sends to authenticated;

grant all on public.email_accounts to service_role;
grant all on public.email_account_permissions to service_role;
grant all on public.email_account_selections to service_role;
grant all on public.email_oauth_states to service_role;
grant all on public.email_sends to service_role;
