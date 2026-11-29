create or replace function public.accept_company_invitation(p_company_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if auth.uid() is null then
    raise exception 'authentication required';
  end if;

  if p_company_id is null
    or p_company_id <> '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid then
    raise exception 'only the Marque company can be managed';
  end if;

  update public.company_memberships m
  set status = 'active',
      joined_at = coalesce(m.joined_at, now())
  where m.company_id = p_company_id
    and m.user_id = auth.uid()
    and m.status = 'invited'
    and m.role::text in ('admin', 'operator', 'viewer');

  get diagnostics v_updated = row_count;

  return v_updated > 0;
end;
$$;

alter function public.accept_company_invitation(uuid) owner to postgres;

revoke all on function public.accept_company_invitation(uuid) from public, anon, authenticated, service_role;

grant execute on function public.accept_company_invitation(uuid) to authenticated;
