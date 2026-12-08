create or replace function public.current_employee_role()
returns public.employee_role
language sql
stable
security definer
set search_path = ''
as $function$
  select case
    when cm.role in (
      'owner'::public.company_role,
      'admin'::public.company_role
    ) then ep.role
    when cm.role = 'operator'::public.company_role then
      case
        when ep.role = 'viewer'::public.employee_role then ep.role
        else 'staff'::public.employee_role
      end
    when cm.role = 'viewer'::public.company_role then
      'viewer'::public.employee_role
    else null::public.employee_role
  end
  from public.employee_profiles as ep
  join public.company_memberships as cm
    on cm.user_id = ep.id
  where ep.id = (select auth.uid())
    and ep.status = 'active'
    and cm.company_id = '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid
    and cm.status = 'active';
$function$;

alter function public.current_employee_role() owner to postgres;
revoke all on function public.current_employee_role()
  from public, anon, authenticated, service_role;
grant execute on function public.current_employee_role() to authenticated;

alter table public.employee_profiles enable row level security;
revoke all on table public.employee_profiles from public, anon;

drop policy if exists "Managers and admins can read employee profiles"
  on public.employee_profiles;

drop policy if exists "Employees can read their own profile"
  on public.employee_profiles;
create policy "Employees can read their own profile"
  on public.employee_profiles
  for select
  to authenticated
  using (
    (select auth.uid()) = id
    and public.current_employee_role() is not null
  );

drop policy if exists "Authorised task managers can read active company employees"
  on public.employee_profiles;
create policy "Authorised task managers can read active company employees"
  on public.employee_profiles
  for select
  to authenticated
  using (
    status = 'active'
    and public.can_assign_task_to(id)
  );

drop policy if exists "Admins can update employee profiles"
  on public.employee_profiles;
create policy "Admins can update employee profiles"
  on public.employee_profiles
  for update
  to authenticated
  using (
    public.current_employee_role() = 'admin'::public.employee_role
  )
  with check (
    public.current_employee_role() = 'admin'::public.employee_role
  );

do $block$
begin
  if exists (
    select 1
    from pg_catalog.pg_policies
    where schemaname = 'public'
      and tablename = 'employee_profiles'
      and permissive = 'PERMISSIVE'
      and policyname not in (
        'Employees can read their own profile',
        'Authorised task managers can read active company employees',
        'Admins can update employee profiles'
      )
  ) then
    raise exception
      'Unexpected permissive RLS policy on public.employee_profiles; review before migration';
  end if;
end;
$block$;
