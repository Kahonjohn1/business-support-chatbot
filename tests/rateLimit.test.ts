import { test } from "node:test";
import assert from "node:assert/strict";

import {
  checkRateLimitWithRpc,
  hashRateLimitKey,
  SharedRateLimitUnavailableError,
  type RateLimitConfig,
} from "../src/lib/rateLimit.ts";

const config: RateLimitConfig = { limit: 30, windowMs: 60_000 };
const secret = "test-only-public-chat-hmac-secret-32-bytes";

test("rate-limit keys are HMACed and never passed raw to the store", async () => {
  const rawClientKey = "203.0.113.42";
  const keyHash = hashRateLimitKey(rawClientKey, secret);
  assert.match(keyHash, /^[0-9a-f]{64}$/);
  assert.notEqual(keyHash, rawClientKey);
  assert.notEqual(keyHash, hashRateLimitKey(rawClientKey, `${secret}-rotated`));

  let storedKey = "";
  const result = await checkRateLimitWithRpc(
    rawClientKey,
    config,
    secret,
    async (hash, receivedConfig) => {
      storedKey = hash;
      assert.deepEqual(receivedConfig, config);
      return {
        data: [{ allowed: true, remaining: 29, retry_after_seconds: 0 }],
        error: null,
      };
    }
  );

  assert.equal(storedKey, keyHash);
  assert.equal(storedKey.includes(rawClientKey), false);
  assert.deepEqual(result, { allowed: true, remaining: 29, retryAfterSeconds: 0 });
});

test("rate-limit RPC denial preserves retry information", async () => {
  const result = await checkRateLimitWithRpc(
    "global",
    config,
    secret,
    async () => ({
      data: [{ allowed: false, remaining: 0, retry_after_seconds: 17 }],
      error: null,
    })
  );

  assert.deepEqual(result, {
    allowed: false,
    remaining: 0,
    retryAfterSeconds: 17,
  });
});

test("rate-limit store failures fail closed", async () => {
  await assert.rejects(
    () =>
      checkRateLimitWithRpc("global", config, secret, async () => {
        throw new Error("storage unavailable");
      }),
    SharedRateLimitUnavailableError
  );
  await assert.rejects(
    () =>
      checkRateLimitWithRpc("global", config, secret, async () => ({
        data: null,
        error: { message: "storage unavailable" },
      })),
    SharedRateLimitUnavailableError
  );
});

test("malformed RPC responses and invalid HMAC configuration fail closed", async () => {
  await assert.rejects(
    () =>
      checkRateLimitWithRpc("global", config, secret, async () => ({
        data: [{ allowed: true, remaining: 30, retry_after_seconds: 1 }],
        error: null,
      })),
    SharedRateLimitUnavailableError
  );
  assert.throws(
    () => hashRateLimitKey("global", "short"),
    SharedRateLimitUnavailableError
  );
});
