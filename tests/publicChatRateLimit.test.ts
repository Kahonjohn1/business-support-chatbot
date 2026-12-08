import { test } from "node:test";
import assert from "node:assert/strict";

import { POST } from "../src/app/api/chat/route.ts";
import { hashRateLimitKey } from "../src/lib/rateLimit.ts";

const testEnvironment = {
  NODE_ENV: "test",
  GROQ_API_KEY: "test-only-public-chat-key",
  NEXT_PUBLIC_SUPABASE_URL: "https://supabase.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-only-service-role-key",
  PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET:
    "test-only-public-chat-hmac-secret-32-bytes",
};

function installTestEnvironment(t: {
  after: (fn: () => void) => unknown;
}): void {
  const previous = Object.fromEntries(
    Object.keys(testEnvironment).map((name) => [name, process.env[name]])
  );
  Object.assign(process.env, testEnvironment);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (typeof value === "string") process.env[name] = value;
      else delete process.env[name];
    }
  });
}

function setEnvironmentForTest(
  t: { after: (fn: () => void) => unknown },
  name: string,
  value: string | undefined
): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (typeof previous === "string") process.env[name] = previous;
    else delete process.env[name];
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function isRateLimitRpc(input: RequestInfo | URL): boolean {
  return String(input).includes("/rest/v1/rpc/consume_public_chat_rate_limit");
}

function chatRequest(
  body = JSON.stringify({
    messages: [{ role: "user", content: "Hello" }],
  }),
  headers: Record<string, string> = {}
): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

function readRateLimitKeyHash(init?: RequestInit): string {
  const body = JSON.parse(String(init?.body)) as {
    p_client_key_hash?: unknown;
  };
  assert.equal(typeof body.p_client_key_hash, "string");
  return body.p_client_key_hash as string;
}

test("the shared limiter runs before the Groq request", async (t) => {
  installTestEnvironment(t);
  const calls: string[] = [];

  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        calls.push("limiter");
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      calls.push("groq");
      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(chatRequest());

  assert.equal(response.status, 200);
  assert.deepEqual(calls, ["limiter", "groq"]);
});

test("the route fails closed before reading the body or calling Groq when the limiter is unavailable", async (t) => {
  installTestEnvironment(t);
  let groqCalled = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        return jsonResponse({ message: "database unavailable" }, 503);
      }

      groqCalled = true;
      return jsonResponse({
        choices: [{ message: { content: "must not run" } }],
      });
    }
  );

  const request = chatRequest("not valid json");
  const response = await POST(request);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "10");
  assert.equal(request.bodyUsed, false);
  assert.equal(groqCalled, false);
});

test("a shared-store denial returns 429 and never calls Groq", async (t) => {
  installTestEnvironment(t);
  let groqCalled = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        return jsonResponse([
          { allowed: false, remaining: 0, retry_after_seconds: 23 },
        ]);
      }

      groqCalled = true;
      return jsonResponse({
        choices: [{ message: { content: "must not run" } }],
      });
    }
  );

  const response = await POST(chatRequest());

  assert.equal(response.status, 429);
  assert.equal(response.headers.get("Retry-After"), "23");
  assert.equal(groqCalled, false);
});

test("the limiter trusts Vercel's overwritten IP headers automatically", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "VERCEL", "1");
  setEnvironmentForTest(t, "TRUST_PROXY", undefined);

  let storedKey = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKey = readRateLimitKeyHash(init);
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(
    chatRequest(undefined, {
      "x-vercel-forwarded-for": "198.51.100.7",
      "x-forwarded-for": "203.0.113.42",
    })
  );

  assert.equal(response.status, 200);
  assert.equal(
    storedKey,
    hashRateLimitKey(
      "198.51.100.7",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("the limiter ignores caller IP headers without a trusted proxy in development", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "NODE_ENV", undefined);
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", undefined);

  let storedKey = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKey = readRateLimitKeyHash(init);
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(
    chatRequest(undefined, { "x-forwarded-for": "203.0.113.42" })
  );

  assert.equal(response.status, 200);
  assert.equal(
    storedKey,
    hashRateLimitKey(
      "global",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("non-Vercel TRUST_PROXY does not trust x-real-ip", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", "true");

  let storedKey = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKey = readRateLimitKeyHash(init);
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(
    chatRequest(undefined, { "x-real-ip": "203.0.113.42" })
  );

  assert.equal(response.status, 200);
  assert.equal(
    storedKey,
    hashRateLimitKey(
      "global",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("TRUST_PROXY enables normalized client IP bucketing", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", "true");
  setEnvironmentForTest(t, "TRUST_PROXY_HOPS", undefined);

  let storedKey = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKey = readRateLimitKeyHash(init);
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(
    chatRequest(undefined, {
      "x-forwarded-for": "2001:0db8:0:0:0:0:0:1",
    })
  );

  assert.equal(response.status, 200);
  assert.equal(
    storedKey,
    hashRateLimitKey(
      "2001:db8:0:0::/64",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("TRUST_PROXY reads X-Forwarded-For from the right by default", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", "true");
  setEnvironmentForTest(t, "TRUST_PROXY_HOPS", undefined);

  let storedKey = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKey = readRateLimitKeyHash(init);
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(
    chatRequest(undefined, {
      "x-forwarded-for": "198.51.100.9, 203.0.113.42",
    })
  );

  assert.equal(response.status, 200);
  assert.equal(
    storedKey,
    hashRateLimitKey(
      "203.0.113.42",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("TRUST_PROXY_HOPS selects the client behind multiple proxies", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", "true");
  setEnvironmentForTest(t, "TRUST_PROXY_HOPS", "2");

  let storedKey = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKey = readRateLimitKeyHash(init);
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(
    chatRequest(undefined, {
      "x-forwarded-for": "198.51.100.9, 203.0.113.42, 10.0.0.2",
    })
  );

  assert.equal(response.status, 200);
  assert.equal(
    storedKey,
    hashRateLimitKey(
      "203.0.113.42",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("IPv6 clients in the same /64 share a rate-limit bucket", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", "true");
  setEnvironmentForTest(t, "TRUST_PROXY_HOPS", undefined);

  const storedKeys: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKeys.push(readRateLimitKeyHash(init));
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  await POST(chatRequest(undefined, { "x-forwarded-for": "2001:db8:1::1" }));
  await POST(chatRequest(undefined, { "x-forwarded-for": "2001:db8:1::2" }));

  assert.equal(storedKeys.length, 2);
  assert.equal(storedKeys[0], storedKeys[1]);
  assert.equal(
    storedKeys[0],
    hashRateLimitKey(
      "2001:db8:1:0::/64",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("IPv4-mapped IPv6 clients share the IPv4 bucket", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", "true");
  setEnvironmentForTest(t, "TRUST_PROXY_HOPS", undefined);

  let storedKey = "";
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        storedKey = readRateLimitKeyHash(init);
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      return jsonResponse({
        choices: [{ message: { content: "Hello back." } }],
      });
    }
  );

  const response = await POST(
    chatRequest(undefined, {
      "x-forwarded-for": "::ffff:203.0.113.42",
    })
  );

  assert.equal(response.status, 200);
  assert.equal(
    storedKey,
    hashRateLimitKey(
      "203.0.113.42",
      testEnvironment.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET
    )
  );
});

test("production fails closed when no trusted client IP is available", async (t) => {
  installTestEnvironment(t);
  setEnvironmentForTest(t, "NODE_ENV", "production");
  setEnvironmentForTest(t, "VERCEL", undefined);
  setEnvironmentForTest(t, "TRUST_PROXY", undefined);

  let limiterCalled = false;
  let groqCalled = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        limiterCalled = true;
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      groqCalled = true;
      return jsonResponse({
        choices: [{ message: { content: "must not run" } }],
      });
    }
  );

  const request = chatRequest(undefined, {
    "x-forwarded-for": "203.0.113.42",
  });
  const response = await POST(request);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "10");
  assert.equal(request.bodyUsed, false);
  assert.equal(limiterCalled, false);
  assert.equal(groqCalled, false);
});

test("the route fails closed when the limiter secret is missing or too short", async (t) => {
  installTestEnvironment(t);
  process.env.PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET = "too-short";

  let limiterCalled = false;
  let groqCalled = false;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL): Promise<Response> => {
      if (isRateLimitRpc(input)) {
        limiterCalled = true;
        return jsonResponse([
          { allowed: true, remaining: 29, retry_after_seconds: 0 },
        ]);
      }

      groqCalled = true;
      return jsonResponse({
        choices: [{ message: { content: "must not run" } }],
      });
    }
  );

  const request = chatRequest();
  const response = await POST(request);

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Retry-After"), "10");
  assert.equal(request.bodyUsed, false);
  assert.equal(limiterCalled, false);
  assert.equal(groqCalled, false);
});
