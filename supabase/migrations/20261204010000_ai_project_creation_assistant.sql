create table public.assistant_project_creation_drafts (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  company_id uuid not null,
  requester_user_id uuid not null,
  name text not null,
  project_code text not null,
  summary text not null default '',
  status text not null,
  snapshot_hash text not null,
  state text not null default 'prepared',
  project_id uuid references public.projects(id) on delete restrict,
  claim_token uuid,
  lease_expires_at timestamptz,
  expires_at timestamptz not null default (pg_catalog.now() + interval '30 minutes'),
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  constraint assistant_project_creation_drafts_state_check
    check (state in ('prepared', 'creating', 'created', 'expired', 'superseded')),
  constraint assistant_project_creation_drafts_status_check
    check (status in ('planned', 'active', 'blocked', 'completed')),
  constraint assistant_project_creation_drafts_snapshot_hash_check
    check (snapshot_hash ~ '^[0-9a-f]{64}$'),
  constraint assistant_project_creation_drafts_project_code_check
    check (project_code ~ '^[A-Z0-9]+(-[A-Z0-9]+)*$'),
  constraint assistant_project_creation_drafts_name_check
    check (pg_catalog.char_length(name) between 3 and 120),
  constraint assistant_project_creation_drafts_summary_check
    check (pg_catalog.char_length(summary) <= 2000),
  constraint assistant_project_creation_drafts_created_project_check
    check ((state = 'created') = (project_id is not null)),
  constraint assistant_project_creation_drafts_creating_claim_check
    check (state <> 'creating' or claim_token is not null)
);

create index assistant_project_creation_drafts_requester_idx
  on public.assistant_project_creation_drafts (company_id, requester_user_id, created_at desc);
create unique index assistant_project_creation_drafts_project_id_idx
  on public.assistant_project_creation_drafts (project_id)
  where project_id is not null;

alter table public.assistant_project_creation_drafts enable row level security;
revoke all on table public.assistant_project_creation_drafts
  from public, anon, authenticated, service_role;

create or replace function public.prepare_ai_project_creation_draft(
  p_name text,
  p_project_code text,
  p_summary text,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_name text := pg_catalog.btrim(p_name);
  v_summary text := coalesce(p_summary, '');
  v_snapshot jsonb;
  v_snapshot_hash text;
  v_draft public.assistant_project_creation_drafts%rowtype;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;
  if not public.is_marque_manager_admin(v_user_id) then
    raise exception 'Manager or administrator access is required';
  end if;
  if v_name is null or pg_catalog.char_length(v_name) not between 3 and 120 then
    raise exception 'project name must be between 3 and 120 characters';
  end if;
  if p_project_code is null
     or pg_catalog.char_length(p_project_code) not between 3 and 64
     or p_project_code !~ '^[A-Z0-9]+(-[A-Z0-9]+)*$'
  then
    raise exception 'valid project code is required';
  end if;
  if pg_catalog.char_length(v_summary) > 2000 then
    raise exception 'project summary must be 2000 characters or fewer';
  end if;
  if p_status is null or p_status not in ('planned', 'active', 'blocked', 'completed') then
    raise exception 'valid project status is required';
  end if;
  -- Only an active lease blocks a new draft. A stale lease is left for the
  -- confirmation path to verify and reclaim, so a crashed attempt can never
  -- trap the employee out of preparing a fresh draft.
  if exists (
    select 1
    from public.assistant_project_creation_drafts d
    where d.company_id = v_company_id
      and d.requester_user_id = v_user_id
      and d.state = 'creating'
      and d.lease_expires_at is not null
      and d.lease_expires_at > pg_catalog.now()
  ) then
    raise exception 'project creation is already in progress';
  end if;

  v_snapshot := pg_catalog.jsonb_build_object(
    'name', v_name,
    'projectCode', p_project_code,
    'summary', v_summary,
    'status', p_status
  );
  v_snapshot_hash := pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(v_snapshot::text, 'UTF8'), 'sha256'),
    'hex'
  );

  insert into public.assistant_project_creation_drafts (
    company_id,
    requester_user_id,
    name,
    project_code,
    summary,
    status,
    snapshot_hash
  )
  values (
    v_company_id,
    v_user_id,
    v_name,
    p_project_code,
    v_summary,
    p_status,
    v_snapshot_hash
  )
  returning * into v_draft;

  update public.assistant_project_creation_drafts
  set state = 'superseded',
      updated_at = pg_catalog.now()
  where company_id = v_company_id
    and requester_user_id = v_user_id
    and id <> v_draft.id
    and state = 'prepared';

  return pg_catalog.jsonb_build_object(
    'draftId', v_draft.id,
    'snapshotHash', v_draft.snapshot_hash,
    'expiresAt', v_draft.expires_at,
    'draft', pg_catalog.jsonb_build_object(
      'name', v_draft.name,
      'projectCode', v_draft.project_code,
      'summary', v_draft.summary,
      'status', v_draft.status
    )
  );
end;
$function$;

create or replace function public.claim_ai_project_creation_draft(
  p_draft_id uuid,
  p_snapshot_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_draft public.assistant_project_creation_drafts%rowtype;
  v_state text;
  v_claim_token uuid;
  v_should_execute boolean := false;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;
  if not public.is_marque_manager_admin(v_user_id) then
    raise exception 'Manager or administrator access is required';
  end if;
  if p_draft_id is null or p_snapshot_hash is null then
    raise exception 'project draft and snapshot are required';
  end if;

  select d.* into v_draft
  from public.assistant_project_creation_drafts d
  where d.id = p_draft_id
    and d.company_id = v_company_id
    and d.requester_user_id = v_user_id
  for update;
  if not found then
    raise exception 'project draft not found';
  end if;
  if v_draft.snapshot_hash is distinct from pg_catalog.lower(p_snapshot_hash) then
    raise exception 'project draft snapshot changed';
  end if;

  v_state := v_draft.state;
  if v_state = 'prepared' and pg_catalog.now() >= v_draft.expires_at then
    update public.assistant_project_creation_drafts
    set state = 'expired',
        claim_token = null,
        lease_expires_at = null,
        updated_at = pg_catalog.now()
    where id = v_draft.id
    returning * into v_draft;
    v_state := 'expired';
  elsif v_state = 'prepared' then
    v_claim_token := pg_catalog.gen_random_uuid();
    update public.assistant_project_creation_drafts
    set state = 'creating',
        claim_token = v_claim_token,
        lease_expires_at = pg_catalog.now() + interval '5 minutes',
        updated_at = pg_catalog.now()
    where id = v_draft.id
    returning * into v_draft;
    v_state := 'claimed';
    v_should_execute := true;
  elsif v_state = 'creating' then
    if v_draft.lease_expires_at is null or pg_catalog.now() >= v_draft.lease_expires_at then
      -- The previous attempt's lease elapsed. Its outcome is uncertain, so ownership
      -- is not transferred here. The caller must verify the database first and then
      -- reclaim with the stale token below.
      v_state := 'stale';
      v_claim_token := v_draft.claim_token;
    else
      v_state := 'in_progress';
    end if;
  end if;

  return pg_catalog.jsonb_build_object(
    'state', v_state,
    'shouldExecute', v_should_execute,
    'projectId', v_draft.project_id,
    'claimToken', v_claim_token,
    'preparedDraft', pg_catalog.jsonb_build_object(
      'draftId', v_draft.id,
      'snapshotHash', v_draft.snapshot_hash,
      'expiresAt', v_draft.expires_at,
      'draft', pg_catalog.jsonb_build_object(
        'name', v_draft.name,
        'projectCode', v_draft.project_code,
        'summary', v_draft.summary,
        'status', v_draft.status
      )
    )
  );
end;
$function$;

create or replace function public.reclaim_ai_project_creation_draft(
  p_draft_id uuid,
  p_snapshot_hash text,
  p_stale_claim_token uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_draft public.assistant_project_creation_drafts%rowtype;
  v_new_token uuid;
  v_lease_expires_at timestamptz;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;
  if not public.is_marque_manager_admin(v_user_id) then
    raise exception 'Manager or administrator access is required';
  end if;
  if p_draft_id is null or p_snapshot_hash is null or p_stale_claim_token is null then
    raise exception 'project draft, snapshot and claim are required';
  end if;

  select d.* into v_draft
  from public.assistant_project_creation_drafts d
  where d.id = p_draft_id
    and d.company_id = v_company_id
    and d.requester_user_id = v_user_id
  for update;
  if not found then
    raise exception 'project draft not found';
  end if;
  if v_draft.snapshot_hash is distinct from pg_catalog.lower(p_snapshot_hash) then
    raise exception 'project draft snapshot changed';
  end if;

  -- Compare-and-swap on the stale claim. If the row was completed, released, or
  -- reclaimed by another request the caller must re-verify instead of creating.
  if v_draft.state <> 'creating'
     or v_draft.claim_token is distinct from p_stale_claim_token
     or (v_draft.lease_expires_at is not null and pg_catalog.now() < v_draft.lease_expires_at)
  then
    return null;
  end if;

  v_new_token := pg_catalog.gen_random_uuid();
  update public.assistant_project_creation_drafts
  set claim_token = v_new_token,
      lease_expires_at = pg_catalog.now() + interval '5 minutes',
      updated_at = pg_catalog.now()
  where id = v_draft.id
  returning lease_expires_at into v_lease_expires_at;

  return pg_catalog.jsonb_build_object(
    'claimToken', v_new_token,
    'leaseExpiresAt', v_lease_expires_at
  );
end;
$function$;

create or replace function public.execute_ai_project_creation_draft(
  p_draft_id uuid,
  p_snapshot_hash text,
  p_claim_token uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_draft public.assistant_project_creation_drafts%rowtype;
  v_project public.projects%rowtype;
  v_project_status public.projects.status%type;
  v_replayed boolean := false;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;
  if not public.is_marque_manager_admin(v_user_id) then
    raise exception 'Manager or administrator access is required';
  end if;
  if p_draft_id is null or p_snapshot_hash is null or p_claim_token is null then
    raise exception 'project draft, snapshot and claim are required';
  end if;

  select d.* into v_draft
  from public.assistant_project_creation_drafts d
  where d.id = p_draft_id
    and d.company_id = v_company_id
    and d.requester_user_id = v_user_id
  for update;
  if not found then
    raise exception 'project draft not found';
  end if;
  if v_draft.snapshot_hash is distinct from pg_catalog.lower(p_snapshot_hash) then
    raise exception 'project draft snapshot changed';
  end if;

  if v_draft.state = 'created' then
    select p.* into v_project
    from public.projects p
    where p.id = v_draft.project_id
      and p.user_id = v_user_id
      and p.created_by = v_user_id;
    if not found
       or v_project.project_code is distinct from v_draft.project_code
       or v_project.name is distinct from v_draft.name
       or v_project.status::text is distinct from v_draft.status
       or v_project.progress_notes is distinct from v_draft.summary
    then
      raise exception 'saved project does not match the confirmed draft';
    end if;
    return pg_catalog.jsonb_build_object(
      'replayed', true,
      'project', pg_catalog.jsonb_build_object(
        'id', v_project.id,
        'projectCode', v_project.project_code,
        'name', v_project.name,
        'summary', v_project.progress_notes,
        'status', v_project.status
      )
    );
  end if;

  if v_draft.state <> 'creating' then
    raise exception 'project draft is not being created';
  end if;
  if v_draft.claim_token is distinct from p_claim_token then
    raise exception 'project draft claim is no longer valid';
  end if;
  if v_draft.lease_expires_at is null or pg_catalog.now() >= v_draft.lease_expires_at then
    raise exception 'project draft claim has expired';
  end if;

  -- Idempotency inside the same transaction: never insert a second project for
  -- the same owner and generated project code.
  select p.* into v_project
  from public.projects p
  where p.user_id = v_user_id
    and p.created_by = v_user_id
    and p.project_code = v_draft.project_code
  limit 1;
  if found then
    if v_project.name is distinct from v_draft.name
       or v_project.status::text is distinct from v_draft.status
       or v_project.progress_notes is distinct from v_draft.summary
    then
      raise exception 'project code is already in use by a different project';
    end if;
    v_replayed := true;
  else
    v_project_status := v_draft.status::public.project_status;
    insert into public.projects (
      name,
      project_code,
      status,
      progress_notes,
      user_id,
      created_by
    )
    values (
      v_draft.name,
      v_draft.project_code,
      v_project_status,
      v_draft.summary,
      v_user_id,
      v_user_id
    )
    returning * into v_project;
  end if;

  update public.assistant_project_creation_drafts
  set state = 'created',
      project_id = v_project.id,
      updated_at = pg_catalog.now()
  where id = v_draft.id;

  return pg_catalog.jsonb_build_object(
    'replayed', v_replayed,
    'project', pg_catalog.jsonb_build_object(
      'id', v_project.id,
      'projectCode', v_project.project_code,
      'name', v_project.name,
      'summary', v_project.progress_notes,
      'status', v_project.status
    )
  );
end;
$function$;

create or replace function public.complete_ai_project_creation_draft(
  p_draft_id uuid,
  p_snapshot_hash text,
  p_project_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_draft public.assistant_project_creation_drafts%rowtype;
  v_project_matches boolean := false;
begin
  if v_user_id is null then
    raise exception 'authentication required';
  end if;
  if not public.is_marque_manager_admin(v_user_id) then
    raise exception 'Manager or administrator access is required';
  end if;

  select d.* into v_draft
  from public.assistant_project_creation_drafts d
  where d.id = p_draft_id
    and d.company_id = v_company_id
    and d.requester_user_id = v_user_id
  for update;
  if not found or v_draft.snapshot_hash is distinct from pg_catalog.lower(p_snapshot_hash) then
    raise exception 'project draft not found or snapshot changed';
  end if;

  select exists (
    select 1
    from public.projects p
    where p.id = p_project_id
      and p.user_id = v_user_id
      and p.created_by = v_user_id
      and p.project_code = v_draft.project_code
      and p.name = v_draft.name
      and p.status::text = v_draft.status
      and p.progress_notes = v_draft.summary
  ) into v_project_matches;
  if not v_project_matches then
    raise exception 'saved project does not match the confirmed draft';
  end if;

  if v_draft.state = 'created' then
    return v_draft.project_id = p_project_id;
  end if;
  if v_draft.state <> 'creating' then
    raise exception 'project draft is not being created';
  end if;

  update public.assistant_project_creation_drafts
  set state = 'created',
      project_id = p_project_id,
      updated_at = pg_catalog.now()
  where id = v_draft.id;
  return true;
end;
$function$;

create or replace function public.release_ai_project_creation_draft(
  p_draft_id uuid,
  p_snapshot_hash text,
  p_claim_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_company_id uuid := '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid;
  v_draft public.assistant_project_creation_drafts%rowtype;
begin
  if v_user_id is null or not public.is_marque_manager_admin(v_user_id) then
    raise exception 'Manager or administrator authentication is required';
  end if;

  select d.* into v_draft
  from public.assistant_project_creation_drafts d
  where d.id = p_draft_id
    and d.company_id = v_company_id
    and d.requester_user_id = v_user_id
  for update;
  if not found or v_draft.snapshot_hash is distinct from pg_catalog.lower(p_snapshot_hash) then
    raise exception 'project draft not found or snapshot changed';
  end if;
  if v_draft.state <> 'creating' then
    return false;
  end if;
  -- Only the current claim owner may release. A fenced-out or reclaimed request
  -- must never reset a lease that belongs to another request.
  if v_draft.claim_token is distinct from p_claim_token then
    return false;
  end if;
  if exists (
    select 1
    from public.projects p
    where p.user_id = v_user_id
      and p.project_code = v_draft.project_code
  ) then
    return false;
  end if;

  update public.assistant_project_creation_drafts
  set state = 'prepared',
      claim_token = null,
      lease_expires_at = null,
      updated_at = pg_catalog.now()
  where id = v_draft.id;
  return true;
end;
$function$;

alter function public.prepare_ai_project_creation_draft(text, text, text, text) owner to postgres;
alter function public.claim_ai_project_creation_draft(uuid, text) owner to postgres;
alter function public.reclaim_ai_project_creation_draft(uuid, text, uuid) owner to postgres;
alter function public.execute_ai_project_creation_draft(uuid, text, uuid) owner to postgres;
alter function public.complete_ai_project_creation_draft(uuid, text, uuid) owner to postgres;
alter function public.release_ai_project_creation_draft(uuid, text, uuid) owner to postgres;

revoke all on function public.prepare_ai_project_creation_draft(text, text, text, text)
  from public, anon, authenticated, service_role;
revoke all on function public.claim_ai_project_creation_draft(uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function public.reclaim_ai_project_creation_draft(uuid, text, uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.execute_ai_project_creation_draft(uuid, text, uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.complete_ai_project_creation_draft(uuid, text, uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.release_ai_project_creation_draft(uuid, text, uuid)
  from public, anon, authenticated, service_role;

grant execute on function public.prepare_ai_project_creation_draft(text, text, text, text)
  to authenticated;
grant execute on function public.claim_ai_project_creation_draft(uuid, text)
  to authenticated;
grant execute on function public.reclaim_ai_project_creation_draft(uuid, text, uuid)
  to authenticated;
grant execute on function public.execute_ai_project_creation_draft(uuid, text, uuid)
  to authenticated;
grant execute on function public.complete_ai_project_creation_draft(uuid, text, uuid)
  to authenticated;
grant execute on function public.release_ai_project_creation_draft(uuid, text, uuid)
  to authenticated;
