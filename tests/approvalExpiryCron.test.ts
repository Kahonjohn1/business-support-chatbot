import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  APPROVAL_EXPIRY_BATCH_LIMIT,
  APPROVAL_EXPIRY_CRON_PATH,
  isApprovalExpiryCronAuthorized,
  runApprovalExpiryCron,
  type ApprovalExpirySweepParams,
} from "../src/lib/employee/approvalExpiryCron.ts";
import { MARQUE_TECHNOLOGIES_COMPANY_ID } from "../src/lib/employee/companyInvitations.ts";
import { SupabaseConfigurationError } from "../src/lib/supabase/env.ts";

const CRON_SECRET = "test-cron-secret-at-least-16-chars";

function cronRequest(authorization?: string): Request {
  return new Request(`https://workspace.example.com${APPROVAL_EXPIRY_CRON_PATH}`, {
    headers: authorization ? { authorization } : undefined,
  });
}

test("cron authorization requires the configured bearer secret", () => {
  assert.equal(isApprovalExpiryCronAuthorized(cronRequest(), CRON_SECRET), false);
  assert.equal(
    isApprovalExpiryCronAuthorized(cronRequest("Bearer wrong-secret"), CRON_SECRET),
    false
  );
  assert.equal(
    isApprovalExpiryCronAuthorized(cronRequest(CRON_SECRET), CRON_SECRET),
    false
  );
  assert.equal(
    isApprovalExpiryCronAuthorized(cronRequest(`Bearer ${CRON_SECRET}`), CRON_SECRET),
    true
  );
  assert.equal(isApprovalExpiryCronAuthorized(cronRequest(), ""), false);
});

test("cron refuses to run when the secret is not configured", async () => {
  let calls = 0;
  const result = await runApprovalExpiryCron(cronRequest(), {
    cronSecret: "",
    expire: async () => {
      calls += 1;
      return { data: null, error: null };
    },
  });

  assert.equal(result.status, 503);
  assert.equal(result.body.ok, false);
  assert.equal(calls, 0);
});

test("cron rejects unauthorized and malformed authorization headers without running expiry", async () => {
  for (const authorization of [undefined, "Bearer wrong-secret", CRON_SECRET]) {
    let calls = 0;
    const result = await runApprovalExpiryCron(cronRequest(authorization), {
      cronSecret: CRON_SECRET,
      expire: async () => {
        calls += 1;
        return { data: null, error: null };
      },
    });

    assert.equal(result.status, 401);
    assert.equal(result.body.ok, false);
    assert.equal(calls, 0);
  }
});

test("cron expires approvals only for the Marque company with the bounded batch size", async () => {
  const calls: ApprovalExpirySweepParams[] = [];
  const result = await runApprovalExpiryCron(
    cronRequest(`Bearer ${CRON_SECRET}`),
    {
      cronSecret: CRON_SECRET,
      expire: async (params) => {
        calls.push(params);
        return {
          data: {
            status: "expired",
            companyId: params.companyId,
            count: 2,
            approvals: [],
          },
          error: null,
        };
      },
    }
  );

  assert.deepEqual(calls, [
    {
      companyId: MARQUE_TECHNOLOGIES_COMPANY_ID,
      limit: APPROVAL_EXPIRY_BATCH_LIMIT,
    },
  ]);
  assert.deepEqual(result, {
    status: 200,
    body: { ok: true, count: 2 },
  });
});

test("cron reports expiry RPC errors without leaking details", async () => {
  const logs: Array<{ stage: string; error: unknown }> = [];
  const result = await runApprovalExpiryCron(
    cronRequest(`Bearer ${CRON_SECRET}`),
    {
      cronSecret: CRON_SECRET,
      expire: async () => ({
        data: null,
        error: { message: "permission denied for function expire_due_approvals" },
      }),
      logError: (stage, error) => logs.push({ stage, error }),
    }
  );

  assert.equal(result.status, 500);
  assert.deepEqual(result.body, {
    ok: false,
    error: "Approval expiry sweep failed",
  });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].stage, "rpc");
});

test("cron rejects unexpected sweep responses", async () => {
  const logs: string[] = [];
  const invalidResponses: unknown[] = [
    null,
    {},
    { status: "expired", companyId: MARQUE_TECHNOLOGIES_COMPANY_ID, count: -1 },
    { status: "expired", companyId: MARQUE_TECHNOLOGIES_COMPANY_ID, count: 1.5 },
    { status: "expired", companyId: "another-company", count: 1 },
  ];

  for (const data of invalidResponses) {
    const result = await runApprovalExpiryCron(
      cronRequest(`Bearer ${CRON_SECRET}`),
      {
        cronSecret: CRON_SECRET,
        expire: async () => ({ data, error: null }),
        logError: (stage) => logs.push(stage),
      }
    );

    assert.equal(result.status, 502);
    assert.deepEqual(result.body, {
      ok: false,
      error: "Approval expiry sweep failed",
    });
  }

  assert.deepEqual(logs, invalidResponses.map(() => "invalid_response"));
});

test("cron distinguishes configuration failures from sweep failures", async () => {
  const configuration = await runApprovalExpiryCron(
    cronRequest(`Bearer ${CRON_SECRET}`),
    {
      cronSecret: CRON_SECRET,
      expire: async () => {
        throw new SupabaseConfigurationError(
          "Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY"
        );
      },
      logError: () => {},
    }
  );
  const failure = await runApprovalExpiryCron(
    cronRequest(`Bearer ${CRON_SECRET}`),
    {
      cronSecret: CRON_SECRET,
      expire: async () => {
        throw new Error("network unavailable");
      },
      logError: () => {},
    }
  );

  assert.equal(configuration.status, 503);
  assert.equal(failure.status, 500);
});

test("cron deployment uses protected non-cached routes and daily Vercel schedules", async () => {
  const route = await readFile(
    new URL("../src/app/api/cron/approval-expiry/route.ts", import.meta.url),
    "utf8"
  );
  const rateLimitCleanupRoute = await readFile(
    new URL(
      "../src/app/api/cron/public-chat-rate-limit-cleanup/route.ts",
      import.meta.url
    ),
    "utf8"
  );
  const vercel = JSON.parse(
    await readFile(new URL("../vercel.json", import.meta.url), "utf8")
  ) as { crons?: Array<{ path?: string; schedule?: string }> };
  const envExample = await readFile(new URL("../.env.example", import.meta.url), "utf8");

  assert.match(route, /import \{ connection \} from "next\/server";/);
  assert.match(route, /await connection\(\);/);
  assert.doesNotMatch(route, /export const dynamic/);
  assert.match(route, /runApprovalExpiryCron\(request\)/);
  assert.match(route, /Response\.json\(result\.body, \{ status: result\.status \}\)/);
  assert.doesNotMatch(route, /SUPABASE_SERVICE_ROLE_KEY|CRON_SECRET/);
  assert.match(rateLimitCleanupRoute, /await connection\(\);/);
  assert.match(rateLimitCleanupRoute, /export const maxDuration = 10;/);
  assert.match(rateLimitCleanupRoute, /runPublicChatRateLimitCleanup\(request\)/);
  assert.doesNotMatch(rateLimitCleanupRoute, /SUPABASE_SERVICE_ROLE_KEY|CRON_SECRET/);

  assert.deepEqual(vercel.crons, [
    { path: APPROVAL_EXPIRY_CRON_PATH, schedule: "0 0 * * *" },
    {
      path: "/api/cron/public-chat-rate-limit-cleanup",
      schedule: "30 0 * * *",
    },
  ]);
  assert.match(envExample, /^CRON_SECRET=$/m);
  assert.match(envExample, /^PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET=$/m);
});
