-- Minimal Supabase-compatible bootstrap for disposable PostgreSQL integration
-- databases. This intentionally does not model GoTrue, PostgREST, Storage,
-- Realtime, Vault, or the full platform auth schema.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then
    create role supabase_auth_admin nologin noinherit;
  end if;
end
$$;

alter role service_role bypassrls;

create schema if not exists auth authorization postgres;
create schema if not exists extensions authorization postgres;

create extension if not exists pgcrypto with schema extensions;

do $$
begin
  if pg_catalog.to_regprocedure('extensions.digest(bytea,text)') is null then
    raise exception 'pgcrypto digest(bytea,text) must be available in the extensions schema';
  end if;
end
$$;

grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema extensions to anon, authenticated, service_role;

create table if not exists auth.users (
  id uuid primary key,
  email text,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  raw_app_meta_data jsonb not null default '{}'::jsonb,
  invited_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists integration_auth_users_email_idx
  on auth.users (lower(email));

create or replace function auth.uid()
returns uuid
language sql
stable
as $$
  select case
    when nullif(current_setting('request.jwt.claim.sub', true), '') is not null
      then current_setting('request.jwt.claim.sub', true)::uuid
    when nullif(current_setting('request.jwt.claims', true), '') is not null
      then nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid
    else null
  end;
$$;

create or replace function auth.jwt()
returns jsonb
language sql
stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb,
    '{}'::jsonb
  )
  || case
    when nullif(current_setting('request.jwt.claim.sub', true), '') is not null
      then jsonb_build_object('sub', current_setting('request.jwt.claim.sub', true))
    else '{}'::jsonb
  end;
$$;
