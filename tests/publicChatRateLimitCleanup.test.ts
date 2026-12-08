import { test } from "node:test";
import assert from "node:assert/strict";

import { runPublicChatRateLimitCleanup } from "../src/lib/publicChatRateLimitCleanup.ts";

const secret = "test-cron-secret-at-least-16-chars";

function request(authorization?: string): Request {
  return new Request("http://localhost/api/cron/public-chat-rate-limit-cleanup", {
    headers: authorization ? { authorization } : {},
  });
}

test("cleanup cron requires its configured bearer secret", async () => {
  const missingSecret = await runPublicChatRateLimitCleanup(request(), {
    cronSecret: "",
    cleanup: async () => 0,
  });
  const invalidToken = await runPublicChatRateLimitCleanup(
    request("Bearer wrong-secret"),
    { cronSecret: secret, cleanup: async () => 0 }
  );

  assert.equal(missingSecret.status, 503);
  assert.equal(invalidToken.status, 401);
});

test("cleanup cron drains expired rows in bounded batches", async () => {
  const calls: number[] = [];
  const result = await runPublicChatRateLimitCleanup(
    request(`Bearer ${secret}`),
    {
      cronSecret: secret,
      timeBudgetMs: 60_000,
      cleanup: async (batchSize) => {
        calls.push(batchSize);
        return calls.length === 1 ? batchSize : 2;
      },
    }
  );

  assert.deepEqual(calls, [5_000, 5_000]);
  assert.deepEqual(result, {
    status: 200,
    body: { ok: true, deleted: 5_002, moreMayRemain: false },
  });
});

test("cleanup cron reports remaining backlog after its work bound", async () => {
  let calls = 0;
  const result = await runPublicChatRateLimitCleanup(
    request(`Bearer ${secret}`),
    {
      cronSecret: secret,
      timeBudgetMs: 60_000,
      cleanup: async (batchSize) => {
        calls += 1;
        return batchSize;
      },
    }
  );

  assert.equal(calls, 50);
  assert.deepEqual(result, {
    status: 200,
    body: { ok: true, deleted: 250_000, moreMayRemain: true },
  });
});

test("cleanup cron stops before starting a batch that cannot fit its budget", async () => {
  const calls: number[] = [];
  const result = await runPublicChatRateLimitCleanup(
    request(`Bearer ${secret}`),
    {
      cronSecret: secret,
      timeBudgetMs: 3_000,
      cleanup: async (batchSize) => {
        calls.push(batchSize);
        return 0;
      },
    }
  );

  assert.deepEqual(calls, []);
  assert.deepEqual(result, {
    status: 200,
    body: { ok: true, deleted: 0, moreMayRemain: true },
  });
});

test("cleanup failures are reported without exposing storage errors", async () => {
  const logs: string[] = [];
  const result = await runPublicChatRateLimitCleanup(
    request(`Bearer ${secret}`),
    {
      cronSecret: secret,
      timeBudgetMs: 60_000,
      cleanup: async () => {
        throw new Error("sensitive database detail");
      },
      logError: (stage) => logs.push(stage),
    }
  );

  assert.equal(result.status, 503);
  assert.deepEqual(logs, ["rpc_failed"]);
  assert.doesNotMatch(JSON.stringify(result), /sensitive database detail/);
});
