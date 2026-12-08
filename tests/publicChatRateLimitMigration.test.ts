import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

const migrationUrl = new URL(
  "../supabase/migrations/20261208190000_public_chat_shared_rate_limit.sql",
  import.meta.url
);

async function migrationSql(): Promise<string> {
  return readFile(migrationUrl, "utf8");
}

test("the limiter table stores only hashed client keys and is not directly accessible", async () => {
  const migration = await migrationSql();

  assert.match(
    migration,
    /create table public\.public_chat_rate_limit_buckets\s*\([\s\S]*?client_key_hash text primary key\s+check \(client_key_hash ~ '\^\[0-9a-f\]\{64\}\$'\)[\s\S]*?request_times timestamptz\[\]/i
  );
  assert.doesNotMatch(
    migration,
    /^\s*(?:client_ip|ip_address|raw_ip)\s+/im
  );
  assert.match(migration, /enable row level security/i);
  assert.match(migration, /force row level security/i);
  assert.match(
    migration,
    /revoke all on table public\.public_chat_rate_limit_buckets\s+from public, anon, authenticated, service_role/i
  );
});

test("the consume RPC serializes updates and grants execution only to service_role", async () => {
  const migration = await migrationSql();
  const functionMatch = migration.match(
    /create or replace function public\.consume_public_chat_rate_limit\([\s\S]*?\$function\$;/i
  );
  assert.ok(functionMatch, "consume_public_chat_rate_limit() is missing");
  assert.match(functionMatch[0], /security definer[\s\S]*?set search_path = ''/i);
  assert.match(functionMatch[0], /p_client_key_hash is null/i);
  assert.match(functionMatch[0], /for attempt in 1\.\.3 loop/i);
  assert.match(functionMatch[0], /on conflict \(client_key_hash\) do nothing/i);
  assert.match(functionMatch[0], /for update/i);
  assert.match(functionMatch[0], /exit when found/i);
  assert.match(functionMatch[0], /hit_at > v_now - v_window/i);
  assert.match(functionMatch[0], /if v_hit_count >= p_limit then[\s\S]*?return query select false/i);
  assert.match(functionMatch[0], /array_append\(v_recent_times, v_now\)/i);

  assert.match(
    migration,
    /revoke all on function public\.consume_public_chat_rate_limit\(text, integer, integer\)\s+from public, anon, authenticated, service_role/i
  );
  assert.match(
    migration,
    /grant execute on function public\.consume_public_chat_rate_limit\(text, integer, integer\)\s+to service_role/i
  );
});

test("expired buckets can be deleted in bounded, concurrency-safe batches", async () => {
  const migration = await migrationSql();
  const functionMatch = migration.match(
    /create or replace function public\.cleanup_public_chat_rate_limit_buckets\([\s\S]*?\$function\$;/i
  );
  assert.ok(functionMatch, "cleanup_public_chat_rate_limit_buckets() is missing");
  assert.match(functionMatch[0], /expires_at <= clock_timestamp\(\)/i);
  assert.match(functionMatch[0], /for update skip locked[\s\S]*?limit p_batch_size/i);
  assert.match(functionMatch[0], /p_batch_size > 5000/i);
  assert.match(
    migration,
    /grant execute on function public\.cleanup_public_chat_rate_limit_buckets\(integer\)\s+to service_role/i
  );
});
