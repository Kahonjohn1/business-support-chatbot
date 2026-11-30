import { readFile } from "node:fs/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";

import { canManageEmailAccount } from "../src/lib/email/accounts.ts";
import { buildEmailApprovalRequest, parseEmailApprovalPayload } from "../src/lib/email/approval.ts";
import { createEmailOAuthState, safeEmailOAuthRedirectPath } from "../src/lib/email/oauth.ts";
import { decryptSecret, encryptSecret } from "../src/lib/email/tokens.ts";
import { EMAIL_PROVIDER_ADAPTERS } from "../src/lib/email/providers/index.ts";
import {
  parseCanonicalEmailDraft,
  parseEmailDraft,
  sha256Base64Url,
} from "../src/lib/email/validation.ts";
import type { EmailProviderId } from "../src/lib/email/types.ts";

const COMPANY_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";
const ACCOUNT_ID = "77777777-7777-4777-8777-777777777777";
const KEY = Buffer.alloc(32, 7).toString("base64");
process.env.EMAIL_TOKEN_ENCRYPTION_KEY = KEY;

function config() {
  return {
    clientId: "client-id",
    clientSecret: "client-secret",
    redirectUri: "https://workspace.example.com/api/email/oauth/callback",
  };
}

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("provider registry exposes only the three supported providers", () => {
  assert.deepEqual(Object.keys(EMAIL_PROVIDER_ADAPTERS).sort(), ["gmail", "outlook", "zoho"]);
  for (const provider of Object.values(EMAIL_PROVIDER_ADAPTERS)) {
    const url = new URL(
      provider.authorizationUrl({
        config: config(),
        state: "state-value",
        codeChallenge: "challenge-value",
      })
    );
    assert.equal(url.searchParams.get("state"), "state-value");
    assert.equal(url.searchParams.get("code_challenge"), "challenge-value");
    assert.equal(url.searchParams.get("client_secret"), null);
    assert.match(url.toString(), /^https:/);
  }
});

test("Zoho adapter honours the configured region", () => {
  const url = new URL(
    EMAIL_PROVIDER_ADAPTERS.zoho.authorizationUrl({
      config: { ...config(), region: "eu" },
      state: "state-value",
      codeChallenge: "challenge-value",
    })
  );
  assert.equal(url.hostname, "accounts.zoho.eu");
});

test("token exchange and refresh use PKCE and keep secrets out of responses returned to UI", async () => {
  const gmail = EMAIL_PROVIDER_ADAPTERS.gmail;
  const exchanged = await gmail.exchangeCode({
    config: config(),
    code: "code-value",
    codeVerifier: "verifier-value",
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = String(init?.body ?? "");
      assert.match(url, /oauth2\.googleapis\.com\/token$/);
      assert.match(body, /code_verifier=verifier-value/);
      assert.match(body, /client_secret=client-secret/);
      return response({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
    }) as typeof fetch,
  });
  assert.equal(exchanged.accessToken, "access");
  assert.equal(exchanged.refreshToken, "refresh");

  const refreshed = await gmail.refreshAccessToken({
    config: config(),
    refreshToken: "refresh",
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      assert.match(String(init?.body ?? ""), /grant_type=refresh_token/);
      return response({ access_token: "next-access", expires_in: 1800 });
    }) as typeof fetch,
  });
  assert.equal(refreshed.accessToken, "next-access");
  assert.equal(refreshed.refreshToken, "refresh");
});

test("OAuth PKCE state uses RFC 7636 S256 across all providers", async () => {
  assert.equal(
    sha256Base64Url("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
  );

  const stored: { payload?: Record<string, unknown> } = {};
  const admin = {
    from: (table: string) => {
      assert.equal(table, "email_oauth_states");
      return {
        insert: async (payload: Record<string, unknown>) => {
          stored.payload = payload;
          return { data: null, error: null };
        },
      };
    },
  } as unknown as SupabaseClient;

  const created = await createEmailOAuthState(admin, {
    companyId: COMPANY_ID,
    userId: USER_ID,
    provider: "gmail",
  });
  assert.match(created.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(stored.payload);

  const codeVerifier = decryptSecret(String(stored.payload.code_verifier_encrypted), KEY);
  assert.equal(sha256Base64Url(codeVerifier), created.codeChallenge);

  for (const provider of Object.values(EMAIL_PROVIDER_ADAPTERS)) {
    const url = new URL(
      provider.authorizationUrl({
        config: config(),
        state: created.state,
        codeChallenge: created.codeChallenge,
      })
    );
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("code_challenge"), created.codeChallenge);

    let exchangedVerifier = "";
    await provider.exchangeCode({
      config: config(),
      code: "code-value",
      codeVerifier,
      fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        exchangedVerifier = new URLSearchParams(String(init?.body ?? "")).get("code_verifier") ?? "";
        return response({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
      }) as typeof fetch,
    });
    assert.equal(exchangedVerifier, codeVerifier);
  }
});

test("token encryption is authenticated and round-trips only with the correct key", () => {
  const encrypted = encryptSecret("access-token", KEY);
  assert.notEqual(encrypted, "access-token");
  assert.equal(decryptSecret(encrypted, KEY), "access-token");
  assert.throws(() => decryptSecret(`${encrypted.slice(0, -2)}xx`, KEY));
});

test("email draft parsing rejects injection, extra keys, and duplicate recipients", () => {
  const valid = parseEmailDraft({
    to: ["client@example.com"],
    subject: "Rollup",
    body: "Hello",
  });
  assert.equal(valid.ok, true);

  const injected = parseEmailDraft({
    to: ["client@example.com"],
    subject: "Rollup\r\nBcc: attacker@example.com",
    body: "Hello",
  });
  assert.equal(injected.ok, false);

  const extra = parseEmailDraft({
    to: ["client@example.com"],
    subject: "Rollup",
    body: "Hello",
    companyId: COMPANY_ID,
  });
  assert.equal(extra.ok, false);

  const duplicate = parseEmailDraft({
    to: ["client@example.com", "client@example.com"],
    subject: "Rollup",
    body: "Hello",
  });
  assert.equal(duplicate.ok, false);
});

test("approval drafts bind every send field and reject later tampering", () => {
  const draft = buildEmailApprovalRequest(
    { userId: USER_ID, role: "staff", companyId: COMPANY_ID, companyRole: "operator" },
    {
      to: ["client@example.com"],
      cc: [],
      bcc: [],
      subject: "Rollup",
      body: "Hello",
      reason: "Client follow-up",
    },
    { id: ACCOUNT_ID, provider: "gmail" as EmailProviderId, emailAddress: "ops@marque.example.com" },
    { now: new Date("2026-11-30T10:00:00.000Z") }
  );

  assert.equal(draft.tool_name, "send_email");
  assert.equal((draft.details as Record<string, unknown>).accountId, ACCOUNT_ID);
  const accepted = parseEmailApprovalPayload({
    tool_name: draft.tool_name,
    raw_arguments: draft.raw_arguments,
    details: draft.details,
    task_id: null,
  });
  assert.equal(accepted.ok, true);

  const details = draft.details as Record<string, unknown>;
  const tampered = parseEmailApprovalPayload({
    tool_name: draft.tool_name,
    raw_arguments: draft.raw_arguments,
    details: { ...details, subject: "Different subject" },
    task_id: null,
  });
  assert.deepEqual(tampered, { ok: false, errorCode: "invalid_approval_payload" });

  const bodyTampered = parseEmailApprovalPayload({
    tool_name: draft.tool_name,
    raw_arguments: JSON.stringify({
      ...JSON.parse(draft.raw_arguments),
      body: "Different body",
    }),
    details: draft.details,
    task_id: null,
  });
  assert.equal(bodyTampered.ok, false);

  assert.equal(
    parseCanonicalEmailDraft({
      ...JSON.parse(draft.raw_arguments),
      body: "Changed after approval",
    }).ok,
    false
  );
});

test("assistant approval drafts do not expose encrypted tokens", () => {
  const draft = buildEmailApprovalRequest(
    { userId: USER_ID, role: "staff", companyId: COMPANY_ID, companyRole: "operator" },
    { to: ["client@example.com"], cc: [], bcc: [], subject: "Rollup", body: "Hello" },
    { id: ACCOUNT_ID, provider: "outlook", emailAddress: "ops@marque.example.com" }
  );
  assert.equal(JSON.stringify(draft.details).includes("encrypted"), false);
  assert.equal(JSON.stringify(draft.details).includes("access"), false);
});

test("Zoho token exchange includes the PKCE verifier", async () => {
  let body = "";
  const tokens = await EMAIL_PROVIDER_ADAPTERS.zoho.exchangeCode({
    config: { ...config(), region: "eu" },
    code: "code-value",
    codeVerifier: "verifier-value",
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = String(init?.body ?? "");
      return response({ access_token: "access", expires_in: 3600 });
    }) as typeof fetch,
  });
  assert.match(body, /code_verifier=verifier-value/);
  assert.equal(tokens.accessToken, "access");
});

test("OAuth callback redirects are restricted to the settings allowlist", () => {
  assert.equal(safeEmailOAuthRedirectPath("/settings"), "/settings");
  assert.equal(safeEmailOAuthRedirectPath("https://evil.example.com"), "/settings");
  assert.equal(safeEmailOAuthRedirectPath("//evil.example.com"), "/settings");
  assert.equal(safeEmailOAuthRedirectPath("/settings/../admin"), "/settings");
  assert.equal(safeEmailOAuthRedirectPath(undefined), "/settings");
});

function authorizationClient(ownerUserId: string | null, hasPermission: boolean): SupabaseClient {
  function permissionBuilder() {
    const builder = {
      select: () => builder,
      eq: () => builder,
      maybeSingle: async () => ({
        data: hasPermission ? { id: "permission-id" } : null,
        error: null,
      }),
    };
    return builder;
  }
  return {
    from: (table: string) => {
      if (table === "email_accounts") {
        const builder = {
          select: () => builder,
          eq: () => builder,
          maybeSingle: async () => ({
            data: ownerUserId ? { owner_user_id: ownerUserId } : null,
            error: null,
          }),
        };
        return { ...builder, eq: () => ({ eq: () => builder }) };
      }
      if (table === "email_account_permissions") return permissionBuilder();
      throw new Error(`Unexpected table: ${table}`);
    },
  } as unknown as SupabaseClient;
}

test("mailbox sharing requires an owner or explicit delegate", async () => {
  assert.equal(await canManageEmailAccount(authorizationClient(USER_ID, false), USER_ID, COMPANY_ID, ACCOUNT_ID), true);
  assert.equal(await canManageEmailAccount(authorizationClient("other-user", true), USER_ID, COMPANY_ID, ACCOUNT_ID), true);
  assert.equal(await canManageEmailAccount(authorizationClient("other-user", false), USER_ID, COMPANY_ID, ACCOUNT_ID), false);
});

test("OAuth callback and sharing routes enforce session, membership and owner checks", async () => {
  const callback = await readFile(
    new URL("../src/app/api/email/oauth/callback/route.ts", import.meta.url),
    "utf8"
  );
  const authorize = await readFile(
    new URL("../src/app/api/email/accounts/authorize/route.ts", import.meta.url),
    "utf8"
  );
  const disconnect = await readFile(
    new URL("../src/app/api/email/accounts/disconnect/route.ts", import.meta.url),
    "utf8"
  );
  const revocation = await readFile(
    new URL("../src/lib/email/revocation.ts", import.meta.url),
    "utf8"
  );

  assert.match(callback, /hasPermission\(session\.user\.role, "emails:send"\)/);
  assert.match(callback, /hasActiveCompanyMembership/);
  assert.match(callback, /consumeEmailOAuthState/);
  assert.doesNotMatch(callback, /console\./);
  assert.match(authorize, /canManageEmailAccount/);
  assert.doesNotMatch(authorize, /Only the mailbox owner or a manager can disconnect/);
  assert.match(disconnect, /revokeEmailAccountAuthorization/);
  assert.match(revocation, /account\.owner_user_id !== userId/);
  assert.match(revocation, /adapter\.revokeAuthorization/);
});

test("all token-bearing account reads use the server admin client", async () => {
  const files: Array<[string, RegExp]> = [
    ["../src/lib/email/execution.ts", /getAuthorizedEmailAccount\(\s*admin/],
    ["../src/lib/employee/assistantToolRuntime.ts", /getAuthorizedEmailAccount\(\s*admin/],
    ["../src/lib/email/revocation.ts", /getEmailAccountForRevocation\(\s*admin/],
    ["../src/app/api/email/accounts/select/route.ts", /getAuthorizedEmailAccount\(\s*admin/],
  ];
  for (const [file, pattern] of files) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.match(source, pattern, file);
    assert.doesNotMatch(source, /getAuthorizedEmailAccount\(\s*supabase/, file);
  }
});
