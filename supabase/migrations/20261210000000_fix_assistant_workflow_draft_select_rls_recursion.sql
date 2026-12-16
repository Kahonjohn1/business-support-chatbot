-- Fix mutual RLS recursion (PostgreSQL 42P17) between assistant_workflows and
-- assistant_task_drafts SELECT policies.
--
-- Root cause:
-- - assistant_workflows_select_requester_or_reviewer joined assistant_task_drafts
--   to validate reviewer access.
-- - assistant_task_drafts_select_requester_or_reviewer joined assistant_workflows
--   to validate reviewer access.
-- Evaluating either policy under RLS triggered the other policy, causing infinite
-- recursion.
--
-- Fix:
-- - Add narrowly scoped SECURITY DEFINER helper functions that perform only the
--   reviewer cross-table existence checks with row_security = off.
-- - Recreate the two SELECT policies to keep the exact same authorization rules
--   but delegate the recursive reviewer branch to those helpers.
--
-- Preserved:
-- - Requester can SELECT own rows (same-company active membership required).
-- - Reviewer can SELECT only when an authorized AI task-creation approval exists
--   for the same company/requester/workflow/current submitted draft and approval
--   status is pending/approved/executing/executed.
-- - Reviewer authorization remains based on existing
--   public.user_can_review_ai_task_creation(company_id, owner_user_id, reviewer_user_id).
-- - No INSERT/UPDATE policy changes.
-- - No approval decision/execution/ownership/email/notification changes.
-- - No SQL executed/applied by this change.

create or replace function public.assistant_workflow_reviewer_select_allowed(
  p_workflow_id uuid,
  p_current_draft_id uuid,
  p_company_id uuid,
  p_requester_user_id uuid,
  p_reviewer_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select
    p_workflow_id is not null
    and p_current_draft_id is not null
    and p_company_id is not null
    and p_requester_user_id is not null
    and p_reviewer_user_id is not null
    and p_reviewer_user_id = auth.uid()
    and exists (
      select 1
      from public.approvals a
      join public.assistant_task_drafts d
        on d.id = a.draft_id
       and d.workflow_id = p_workflow_id
      where a.tool_name = 'request_task_creation'
        and a.workflow_id = p_workflow_id
        and a.draft_id = p_current_draft_id
        and a.draft_id = d.id
        and a.company_id = p_company_id
        and a.company_id = d.company_id
        and a.user_id = p_requester_user_id
        and a.user_id = d.requester_user_id
        and d.workflow_id = p_workflow_id
        and d.company_id = p_company_id
        and d.requester_user_id = p_requester_user_id
        and d.submitted_at is not null
        and a.status in ('pending', 'approved', 'executing', 'executed')
        and public.user_can_review_ai_task_creation(a.company_id, a.user_id, p_reviewer_user_id)
    );
$function$;

comment on function public.assistant_workflow_reviewer_select_allowed(uuid, uuid, uuid, uuid, uuid) is
  'Narrow RLS helper: returns true only when reviewer has authorized AI task-creation review access to the given workflow current draft. SECURITY DEFINER + row_security=off to avoid assistant_workflows/assistant_task_drafts SELECT policy recursion; contains no writes.';

revoke all on function public.assistant_workflow_reviewer_select_allowed(uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.assistant_workflow_reviewer_select_allowed(uuid, uuid, uuid, uuid, uuid)
  to authenticated;

create or replace function public.assistant_task_draft_reviewer_select_allowed(
  p_draft_id uuid,
  p_workflow_id uuid,
  p_company_id uuid,
  p_requester_user_id uuid,
  p_reviewer_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select
    p_draft_id is not null
    and p_workflow_id is not null
    and p_company_id is not null
    and p_requester_user_id is not null
    and p_reviewer_user_id is not null
    and p_reviewer_user_id = auth.uid()
    and exists (
      select 1
      from public.approvals a
      join public.assistant_workflows w
        on w.id = a.workflow_id
       and w.id = p_workflow_id
      join public.assistant_task_drafts d
        on d.id = a.draft_id
       and d.id = p_draft_id
       and d.workflow_id = p_workflow_id
      where a.tool_name = 'request_task_creation'
        and a.draft_id = p_draft_id
        and a.workflow_id = p_workflow_id
        and a.company_id = p_company_id
        and a.company_id = w.company_id
        and a.company_id = d.company_id
        and a.user_id = p_requester_user_id
        and a.user_id = w.requester_user_id
        and a.user_id = d.requester_user_id
        and w.current_draft_id = p_draft_id
        and d.submitted_at is not null
        and a.status in ('pending', 'approved', 'executing', 'executed')
        and public.user_can_review_ai_task_creation(a.company_id, a.user_id, p_reviewer_user_id)
    );
$function$;

comment on function public.assistant_task_draft_reviewer_select_allowed(uuid, uuid, uuid, uuid, uuid) is
  'Narrow RLS helper: returns true only when reviewer has authorized AI task-creation review access to the given submitted draft. SECURITY DEFINER + row_security=off to avoid assistant_task_drafts/assistant_workflows SELECT policy recursion; contains no writes.';

revoke all on function public.assistant_task_draft_reviewer_select_allowed(uuid, uuid, uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.assistant_task_draft_reviewer_select_allowed(uuid, uuid, uuid, uuid, uuid)
  to authenticated;

-- Recreate SELECT policies with identical authorization semantics.
-- Requester branch unchanged. Reviewer branch delegates cross-table check to
-- helper to prevent mutual recursion. Active same-company membership is still
-- required by the outer policy for both requester and reviewer.

drop policy if exists assistant_workflows_select_requester_or_reviewer
  on public.assistant_workflows;

create policy assistant_workflows_select_requester_or_reviewer
on public.assistant_workflows
as permissive
for select
to authenticated
using (
  public.user_has_active_company_membership(company_id, auth.uid())
  and (
    requester_user_id = auth.uid()
    or public.assistant_workflow_reviewer_select_allowed(
      id,
      current_draft_id,
      company_id,
      requester_user_id,
      auth.uid()
    )
  )
);

drop policy if exists assistant_task_drafts_select_requester_or_reviewer
  on public.assistant_task_drafts;

create policy assistant_task_drafts_select_requester_or_reviewer
on public.assistant_task_drafts
as permissive
for select
to authenticated
using (
  public.user_has_active_company_membership(company_id, auth.uid())
  and (
    requester_user_id = auth.uid()
    or public.assistant_task_draft_reviewer_select_allowed(
      id,
      workflow_id,
      company_id,
      requester_user_id,
      auth.uid()
    )
  )
);
