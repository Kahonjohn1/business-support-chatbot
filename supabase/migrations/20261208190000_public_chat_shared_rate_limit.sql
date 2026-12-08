create table public.public_chat_rate_limit_buckets (
  client_key_hash text primary key
    check (client_key_hash ~ '^[0-9a-f]{64}$'),
  request_times timestamptz[] not null default array[]::timestamptz[],
  window_ms integer not null check (window_ms between 1 and 86400000),
  expires_at timestamptz not null,
  constraint public_chat_rate_limit_request_times_limit
    check (cardinality(request_times) <= 10000)
);

alter table public.public_chat_rate_limit_buckets owner to postgres;
create index public_chat_rate_limit_buckets_expires_at_idx
  on public.public_chat_rate_limit_buckets (expires_at);

alter table public.public_chat_rate_limit_buckets enable row level security;
alter table public.public_chat_rate_limit_buckets force row level security;
revoke all on table public.public_chat_rate_limit_buckets
  from public, anon, authenticated, service_role;

create or replace function public.consume_public_chat_rate_limit(
  p_client_key_hash text,
  p_limit integer,
  p_window_ms integer
)
returns table (
  allowed boolean,
  remaining integer,
  retry_after_seconds integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_now timestamptz;
  v_window interval;
  v_stored_times timestamptz[];
  v_recent_times timestamptz[];
  v_stored_window_ms integer;
  v_hit_count integer;
  v_retry_after integer;
begin
  if p_client_key_hash is null
    or p_client_key_hash !~ '^[0-9a-f]{64}$'
    or p_limit is null
    or p_limit < 1
    or p_limit > 10000
    or p_window_ms is null
    or p_window_ms < 1
    or p_window_ms > 86400000
  then
    raise exception 'invalid rate-limit request'
      using errcode = '22023';
  end if;

  v_now := clock_timestamp();
  v_window := p_window_ms * interval '1 millisecond';

  for attempt in 1..3 loop
    insert into public.public_chat_rate_limit_buckets (
      client_key_hash,
      request_times,
      window_ms,
      expires_at
    )
    values (
      p_client_key_hash,
      array[]::timestamptz[],
      p_window_ms,
      v_now + v_window
    )
    on conflict (client_key_hash) do nothing;

    select bucket.request_times, bucket.window_ms
    into v_stored_times, v_stored_window_ms
    from public.public_chat_rate_limit_buckets as bucket
    where bucket.client_key_hash = p_client_key_hash
    for update;

    exit when found;
  end loop;

  if not found then
    raise exception 'rate-limit bucket unavailable'
      using errcode = '40001';
  end if;

  v_now := clock_timestamp();

  if v_stored_window_ms = p_window_ms then
    select coalesce(
      array_agg(hit_at order by hit_at),
      array[]::timestamptz[]
    )
    into v_recent_times
    from unnest(v_stored_times) as hits(hit_at)
    where hits.hit_at > v_now - v_window;
  else
    v_recent_times := array[]::timestamptz[];
  end if;

  v_hit_count := cardinality(v_recent_times);
  if v_hit_count >= p_limit then
    v_retry_after := greatest(
      1,
      ceil(extract(epoch from (v_recent_times[1] + v_window - v_now)))::integer
    );
    return query select false, 0, v_retry_after;
    return;
  end if;

  v_recent_times := array_append(v_recent_times, v_now);

  update public.public_chat_rate_limit_buckets as bucket
  set request_times = v_recent_times,
      window_ms = p_window_ms,
      expires_at = v_now + v_window
  where bucket.client_key_hash = p_client_key_hash;

  return query
    select true, p_limit - cardinality(v_recent_times), 0;
end;
$function$;

alter function public.consume_public_chat_rate_limit(text, integer, integer)
  owner to postgres;
revoke all on function public.consume_public_chat_rate_limit(text, integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.consume_public_chat_rate_limit(text, integer, integer)
  to service_role;

create or replace function public.cleanup_public_chat_rate_limit_buckets(
  p_batch_size integer
)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_deleted integer;
begin
  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 5000 then
    raise exception 'invalid cleanup batch size'
      using errcode = '22023';
  end if;

  with expired as (
    select bucket.client_key_hash
    from public.public_chat_rate_limit_buckets as bucket
    where bucket.expires_at <= clock_timestamp()
    order by bucket.expires_at
    for update skip locked
    limit p_batch_size
  ),
  deleted as (
    delete from public.public_chat_rate_limit_buckets as bucket
    using expired
    where bucket.client_key_hash = expired.client_key_hash
    returning 1
  )
  select count(*)::integer
  into v_deleted
  from deleted;

  return v_deleted;
end;
$function$;

alter function public.cleanup_public_chat_rate_limit_buckets(integer)
  owner to postgres;
revoke all on function public.cleanup_public_chat_rate_limit_buckets(integer)
  from public, anon, authenticated, service_role;
grant execute on function public.cleanup_public_chat_rate_limit_buckets(integer)
  to service_role;
