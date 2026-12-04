-- Phase 2.2A final security corrections (additive).
-- Addresses remaining read-only verification findings:
-- 1) approval binding trigger must protect AI approvals even when tool_name changes
-- 2) authenticated users must not directly insert request_task_creation approvals
--
-- No SQL executed/applied. No runtime code changes.

-- -----------------------------------------------------------------------------
-- 1) Approval binding trigger bypass fix
-- -----------------------------------------------------------------------------
create or replace function public.protect_ai_task_creation_approval_bindings()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_workflow_company_id uuid;
  v_workflow_requester_user_id uuid;
  v_workflow_current_draft_id uuid;
  v_draft_workflow_id uuid;
  v_draft_company_id uuid;
  v_draft_requester_user_id uuid;
  v_is_ai_tool boolean := (new.tool_name = 'request_task_creation');
  v_was_ai_tool boolean := (tg_op = 'UPDATE' and old.tool_name = 'request_task_creation');
begin
  -- Protect any insert/update that is or was an AI task-creation approval.
  -- This does not depend on BEFORE trigger name ordering.
  if not v_is_ai_tool and not v_was_ai_tool then
    return new;
  end if;

  -- Existing AI approvals cannot escape protections by changing tool_name.
  if v_was_ai_tool and new.tool_name is distinct from old.tool_name then
    raise exception 'request_task_creation approval tool_name is immutable';
  end if;

  -- Keep pre-execution rule in this phase; do not relax task_id rule.
  if new.company_id is null or new.workflow_id is null or new.draft_id is null or new.task_id is not null then
    raise exception 'request_task_creation approval binding is invalid';
  end if;

  if tg_op = 'UPDATE' then
    if new.company_id is distinct from old.company_id
      or new.workflow_id is distinct from old.workflow_id
      or new.draft_id is distinct from old.draft_id
    then
      raise exception 'request_task_creation approval binding fields are immutable';
    end if;
  end if;

  select w.company_id, w.requester_user_id, w.current_draft_id
  into v_workflow_company_id, v_workflow_requester_user_id, v_workflow_current_draft_id
  from public.assistant_workflows w
  where w.id = new.workflow_id;

  if not found then
    raise exception 'request_task_creation approval workflow not found';
  end if;

  select d.workflow_id, d.company_id, d.requester_user_id
  into v_draft_workflow_id, v_draft_company_id, v_draft_requester_user_id
  from public.assistant_task_drafts d
  where d.id = new.draft_id;

  if not found then
    raise exception 'request_task_creation approval draft not found';
  end if;

  if v_draft_workflow_id is distinct from new.workflow_id then
    raise exception 'request_task_creation approval draft/workflow mismatch';
  end if;

  if v_workflow_current_draft_id is distinct from new.draft_id then
    raise exception 'request_task_creation approval must reference workflow current draft';
  end if;

  if new.company_id is distinct from v_workflow_company_id
    or new.company_id is distinct from v_draft_company_id
  then
    raise exception 'request_task_creation approval company mismatch';
  end if;

  if new.user_id is distinct from v_workflow_requester_user_id
    or new.user_id is distinct from v_draft_requester_user_id
  then
    raise exception 'request_task_creation approval requester mismatch';
  end if;

  return new;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 2) Prevent direct authenticated AI approval insertion
-- -----------------------------------------------------------------------------
-- Current server-side approval creation patterns inspected:
-- - src/lib/employee/assistantToolRuntime.ts: request_task_status_change and
--   send_email insert approvals via authenticated session client (RLS applies).
-- - src/lib/email/execution.ts: no approval inserts; email send execution path.
-- - No runtime request_task_creation approval insert exists yet.
-- Service-role/admin clients bypass RLS and remain valid for future trusted
-- server-side AI task-creation submission flows.

drop policy if exists approvals_insert on public.approvals;

create policy approvals_insert
on public.approvals
as permissive
for insert
to authenticated
with check (
  user_id = auth.uid()
  and approval_resources_owned_by(auth.uid(), conversation_id, task_id)
  and (requested_by is null or requested_by = auth.uid())
  and status = 'pending'::public.approval_status
  and decision_by is null
  and decision_by_user_id is null
  and decision_at is null
  and execution_started_at is null
  and execution_completed_at is null
  and execution_result is null
  and failure_reason is null
  and tool_name <> 'request_task_creation'
);

-- Defense in depth: reject authenticated direct inserts of AI task-creation
-- approvals even if a permissive policy is misconfigured in future. Trusted
-- SECURITY DEFINER RPCs execute as their trusted owner; direct authenticated
-- and anonymous callers retain their invoker role and are rejected.
create or replace function public.prevent_authenticated_ai_task_creation_approval_insert()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_invoker_role text := current_user::text;
begin
  if new.tool_name = 'request_task_creation'
    and v_invoker_role not in ('postgres', 'service_role')
  then
    raise exception 'request_task_creation approvals must be submitted through a trusted server flow';
  end if;
  return new;
end;
$function$;

revoke all on function public.prevent_authenticated_ai_task_creation_approval_insert()
  from public, anon, authenticated, service_role;
grant execute on function public.prevent_authenticated_ai_task_creation_approval_insert()
  to postgres, service_role;

do $$
begin
  if not exists (
    select 1
    from pg_trigger
    where tgrelid = 'public.approvals'::regclass
      and tgname = 'approvals_prevent_authenticated_ai_task_creation_insert'
      and not tgisinternal
  ) then
    execute $ddl$
      create trigger approvals_prevent_authenticated_ai_task_creation_insert
      before insert on public.approvals
      for each row execute function public.prevent_authenticated_ai_task_creation_approval_insert()
    $ddl$;
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 4) Helper function permissions
-- -----------------------------------------------------------------------------
-- user_can_review_ai_task_creation is used by reviewer RLS SELECT policies.
-- PostgreSQL requires callers to have EXECUTE privilege on functions invoked in
-- policy expressions; therefore authenticated EXECUTE is retained as the minimum
-- required grant. No anon/public grant is provided.
revoke all on function public.user_can_review_ai_task_creation(uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.user_can_review_ai_task_creation(uuid, uuid, uuid)
  to authenticated, postgres, service_role;

-- -----------------------------------------------------------------------------
-- 3) Project-scope assumption (documented, no model redesign)
-- -----------------------------------------------------------------------------
-- public.is_marque_project() validates project ownership through an active Marque
-- employee in the fixed Marque Technologies company (3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80).
-- The inspected projects schema has no company_id column. This is an accepted
-- single-company architectural assumption for Phase 2.2A; checks are not weakened.

-- -----------------------------------------------------------------------------
-- Compatibility notes
-- -----------------------------------------------------------------------------
-- - Does not modify: approval_resources_owned_by, protect_approval_identity,
--   protect_approval_resources, validate_approval_transition,
--   decide_company_approval, begin_company_approval_execution,
--   complete_company_approval_execution.
-- - Keeps approvals_ai_task_creation_binding_check task_id IS NULL rule.
-- - Preserves authenticated INSERT for non-AI approval types (status change/email).
-- - No SQL executed/applied; no runtime code changes.
