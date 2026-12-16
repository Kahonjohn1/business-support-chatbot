-- Restore EXECUTE on the 2-arg active-membership helper for authenticated callers.
-- Existing authenticated RLS SELECT policies (assistant_workflows / assistant_task_drafts,
-- and other company-scoped policies) call this function directly; EXECUTE was revoked from
-- authenticated in 20261128020000, causing 42501 at policy evaluation time.
-- Narrow privilege correction only: no function definition/owner/security/body change.

grant execute on function public.user_has_active_company_membership(uuid, uuid) to authenticated;
