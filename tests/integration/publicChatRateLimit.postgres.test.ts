import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  connectAdmin,
  connectAsRole,
} from "./postgresHarness.ts";

function keyHash(): string {
  return randomBytes(32).toString("hex");
}

async function consume(
  client: Awaited<ReturnType<typeof connectAdmin>>,
  hash: string,
  limit = 30,
  windowMs = 60_000
): Promise<{ allowed: boolean; remaining: number; retry_after_seconds: number }> {
  const { rows } = await client.query(
    `select allowed, remaining, retry_after_seconds
     from public.consume_public_chat_rate_limit($1, $2, $3)`,
    [hash, limit, windowMs]
  );
  return rows[0];
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLockWait(
  client: Awaited<ReturnType<typeof connectAdmin>>,
  pid: number,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { rows } = await client.query(
      "select cardinality(pg_catalog.pg_blocking_pids($1)) > 0 as blocked",
      [pid]
    );
    if (rows[0]?.blocked === true) return;
    await wait(20);
  }
  throw new Error("rate-limit RPC did not block on the held bucket row");
}

describe("[sql/rpc] shared public chat rate limiter", () => {
  test("serializes concurrent requests so no more than the limit are allowed", async (t) => {
    const clients: Array<Awaited<ReturnType<typeof connectAdmin>>> = [];
    t.after(async () => Promise.all(clients.map((client) => client.end())));

    for (let index = 0; index < 36; index += 1) {
      clients.push(await connectAdmin());
    }

    const hash = keyHash();
    const decisions = await Promise.all(
      clients.map((client) => consume(client, hash, 30, 60_000))
    );

    assert.equal(decisions.filter((decision) => decision.allowed).length, 30);
    assert.equal(decisions.filter((decision) => !decision.allowed).length, 6);
  });

  test("separate database connections share the same sliding-window state", async (t) => {
    const first = await connectAdmin();
    const second = await connectAdmin();
    t.after(() => Promise.all([first.end(), second.end()]));
    const hash = keyHash();

    assert.equal((await consume(first, hash, 2, 60_000)).allowed, true);
    assert.equal((await consume(second, hash, 2, 60_000)).allowed, true);
    const denied = await consume(first, hash, 2, 60_000);
    assert.equal(denied.allowed, false);
    assert.equal(denied.remaining, 0);
    assert.ok(denied.retry_after_seconds > 0);
  });

  test("timestamps and expiry are refreshed after waiting for the bucket lock", async (t) => {
    const holder = await connectAdmin();
    const contender = await connectAdmin();
    t.after(() => Promise.all([holder.end(), contender.end()]));
    const hash = keyHash();
    const windowMs = 5_000;

    await holder.query(
      `insert into public.public_chat_rate_limit_buckets
         (client_key_hash, request_times, window_ms, expires_at)
       values ($1, array[]::timestamptz[], $2, clock_timestamp() + interval '5 seconds')`,
      [hash, windowMs]
    );
    await holder.query("begin");
    await holder.query(
      "select client_key_hash from public.public_chat_rate_limit_buckets where client_key_hash = $1 for update",
      [hash]
    );

    const { rows: pidRows } = await contender.query(
      "select pg_backend_pid() as pid"
    );
    const pendingDecision = consume(contender, hash, 1, windowMs);
    await waitForLockWait(holder, pidRows[0].pid, 5_000);
    await wait(1_200);
    const { rows: barrierRows } = await holder.query(
      "select clock_timestamp() as barrier"
    );
    await holder.query("commit");

    const decision = await pendingDecision;
    assert.equal(decision.allowed, true);

    const { rows } = await holder.query(
      `select request_times[cardinality(request_times)] as last_hit, expires_at
       from public.public_chat_rate_limit_buckets
       where client_key_hash = $1`,
      [hash]
    );
    const barrierTime = barrierRows[0].barrier.getTime();
    assert.ok(rows[0].last_hit.getTime() >= barrierTime - 100);
    assert.ok(rows[0].expires_at.getTime() >= barrierTime + windowMs - 100);
  });

  test("the rolling window expires hits individually rather than at a fixed boundary", async (t) => {
    const client = await connectAdmin();
    t.after(() => client.end());
    const hash = keyHash();

    assert.equal((await consume(client, hash, 2, 300)).allowed, true);
    await wait(180);
    assert.equal((await consume(client, hash, 2, 300)).allowed, true);
    await wait(150);

    const allowedAfterOldestHitExpires = await consume(client, hash, 2, 300);
    assert.equal(allowedAfterOldestHitExpires.allowed, true);
    const immediatelyFollowing = await consume(client, hash, 2, 300);
    assert.equal(immediatelyFollowing.allowed, false);
  });

  test("an expired request window permits new requests", async (t) => {
    const client = await connectAdmin();
    t.after(() => client.end());
    const hash = keyHash();

    assert.equal((await consume(client, hash, 1, 80)).allowed, true);
    assert.equal((await consume(client, hash, 1, 80)).allowed, false);
    await wait(100);
    assert.equal((await consume(client, hash, 1, 80)).allowed, true);
  });

  test("cleanup deletes expired rows in a bounded batch", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());
    const hash = keyHash();

    await admin.query(
      `insert into public.public_chat_rate_limit_buckets
         (client_key_hash, request_times, window_ms, expires_at)
       values ($1, array[]::timestamptz[], 60000, clock_timestamp() - interval '1 second')`,
      [hash]
    );

    const { rows } = await admin.query(
      "select public.cleanup_public_chat_rate_limit_buckets($1) as deleted",
      [10]
    );
    assert.equal(rows[0].deleted, 1);
    const remaining = await admin.query(
      "select 1 from public.public_chat_rate_limit_buckets where client_key_hash = $1",
      [hash]
    );
    assert.equal(remaining.rowCount, 0);
  });

  test("PUBLIC and client roles cannot read the table or execute the RPC", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const { rows } = await admin.query(`
      select
        c.relrowsecurity as rls_enabled,
        c.relforcerowsecurity as rls_forced,
        has_table_privilege('anon', c.oid, 'select') as anon_can_select,
        has_table_privilege('authenticated', c.oid, 'select') as authenticated_can_select,
        has_table_privilege('service_role', c.oid, 'select') as service_role_can_select,
        has_function_privilege('anon',
          'public.consume_public_chat_rate_limit(text,integer,integer)', 'execute') as anon_can_execute,
        has_function_privilege('authenticated',
          'public.consume_public_chat_rate_limit(text,integer,integer)', 'execute') as authenticated_can_execute,
        has_function_privilege('service_role',
          'public.consume_public_chat_rate_limit(text,integer,integer)', 'execute') as service_role_can_execute,
        has_function_privilege('anon',
          'public.cleanup_public_chat_rate_limit_buckets(integer)', 'execute') as anon_can_cleanup,
        has_function_privilege('authenticated',
          'public.cleanup_public_chat_rate_limit_buckets(integer)', 'execute') as authenticated_can_cleanup,
        has_function_privilege('service_role',
          'public.cleanup_public_chat_rate_limit_buckets(integer)', 'execute') as service_role_can_cleanup,
        exists (
          select 1
          from pg_catalog.pg_class as tbl
          cross join lateral pg_catalog.aclexplode(
            coalesce(tbl.relacl, pg_catalog.acldefault('r', tbl.relowner))
          ) as acl
          where tbl.oid = c.oid
            and acl.grantee = 0
        ) as public_has_table_grant
      from pg_catalog.pg_class as c
      join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname = 'public_chat_rate_limit_buckets'
    `);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].rls_enabled, true);
    assert.equal(rows[0].rls_forced, true);
    assert.equal(rows[0].anon_can_select, false);
    assert.equal(rows[0].authenticated_can_select, false);
    assert.equal(rows[0].service_role_can_select, false);
    assert.equal(rows[0].anon_can_execute, false);
    assert.equal(rows[0].authenticated_can_execute, false);
    assert.equal(rows[0].service_role_can_execute, true);
    assert.equal(rows[0].anon_can_cleanup, false);
    assert.equal(rows[0].authenticated_can_cleanup, false);
    assert.equal(rows[0].service_role_can_cleanup, true);
    assert.equal(rows[0].public_has_table_grant, false);

    const anon = await connectAsRole("anon");
    t.after(() => anon.end());
    await assert.rejects(
      () => anon.query("select * from public.public_chat_rate_limit_buckets"),
      /permission denied/i
    );
    await assert.rejects(
      () => anon.query(
        "select * from public.consume_public_chat_rate_limit($1, 30, 60000)",
        [keyHash()]
      ),
      /permission denied/i
    );
    await assert.rejects(
      () => anon.query(
        "select public.cleanup_public_chat_rate_limit_buckets(10)"
      ),
      /permission denied/i
    );

    const authenticated = await connectAsRole("authenticated");
    t.after(() => authenticated.end());
    await assert.rejects(
      () => authenticated.query("select * from public.public_chat_rate_limit_buckets"),
      /permission denied/i
    );
  });

  test("service_role can execute the RPC but cannot access the table directly", async (t) => {
    const serviceClient = await connectAdmin();
    t.after(() => serviceClient.end());
    await serviceClient.query("set role service_role");

    await assert.rejects(
      () => serviceClient.query("select * from public.public_chat_rate_limit_buckets"),
      /permission denied/i
    );
    const decision = await consume(serviceClient, keyHash());
    assert.equal(decision.allowed, true);
  });
});
