-- Allow authenticated employees to read only their own AI project creation drafts.
-- Task drafts already have requester/reviewer SELECT RLS; project drafts previously
-- had RLS enabled and all table privileges revoked with no policies.
grant select on table public.assistant_project_creation_drafts to authenticated;

do $$
begin
  if not exists (
    select 1
    from pg_policies
    where schemaname = 'public'
      and tablename = 'assistant_project_creation_drafts'
      and policyname = 'assistant_project_creation_drafts_select_requester'
  ) then
    create policy assistant_project_creation_drafts_select_requester
      on public.assistant_project_creation_drafts
      as permissive
      for select
      to authenticated
      using (
        requester_user_id = auth.uid()
        and public.user_has_active_company_membership(company_id, auth.uid())
      );
  end if;
end
$$;
