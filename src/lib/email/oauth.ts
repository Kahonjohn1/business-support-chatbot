import { randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmailOAuthConfig, EmailProviderId, EmailTokenSet } from "./types.ts";
import { EMAIL_PROVIDER_ADAPTERS } from "./providers/index.ts";
import { decryptSecret, encryptSecret } from "./tokens.ts";
import { sha256Base64Url, sha256Text } from "./validation.ts";
import type { EmailAccountRecord } from "./accounts.ts";

export interface EmailOAuthState {
  state: string;
  codeChallenge: string;
}

export interface EmailOAuthStateRecord {
  companyId: string;
  userId: string;
  provider: EmailProviderId;
  codeVerifier: string;
  redirectTo: string;
}

const OAUTH_REDIRECT_ALLOWLIST = new Set(["/settings"]);

function isProvider(value: unknown): value is EmailProviderId {
  return value === "gmail" || value === "outlook" || value === "zoho";
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function safeEmailOAuthRedirectPath(value: unknown): string {
  if (typeof value !== "string") return "/settings";
  const candidate = value.trim();
  return OAUTH_REDIRECT_ALLOWLIST.has(candidate) ? candidate : "/settings";
}

export async function createEmailOAuthState(
  admin: SupabaseClient,
  input: {
    companyId: string;
    userId: string;
    provider: EmailProviderId;
    redirectTo?: string;
  }
): Promise<EmailOAuthState> {
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = sha256Base64Url(codeVerifier);

  const result = await admin.from("email_oauth_states").insert({
    state_hash: sha256Text(state),
    company_id: input.companyId,
    user_id: input.userId,
    provider: input.provider,
    code_verifier_encrypted: encryptSecret(codeVerifier),
    redirect_to: safeEmailOAuthRedirectPath(input.redirectTo),
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
  });
  if (result.error) throw new Error("OAuth state could not be created.");

  return { state, codeChallenge };
}

export async function consumeEmailOAuthState(
  admin: SupabaseClient,
  state: string
): Promise<EmailOAuthStateRecord | null> {
  if (typeof state !== "string" || state.length < 32 || state.length > 256 || !/^[A-Za-z0-9_-]+$/.test(state)) {
    return null;
  }

  const result = await admin
    .from("email_oauth_states")
    .update({ consumed_at: new Date().toISOString() })
    .eq("state_hash", sha256Text(state))
    .is("consumed_at", null)
    .gte("expires_at", new Date().toISOString())
    .select("company_id, user_id, provider, code_verifier_encrypted, redirect_to")
    .maybeSingle();

  const row = result.data;
  if (
    result.error ||
    !row ||
    !isUuid(row.company_id) ||
    !isUuid(row.user_id) ||
    !isProvider(row.provider) ||
    typeof row.code_verifier_encrypted !== "string"
  ) {
    return null;
  }

  let codeVerifier: string;
  try {
    codeVerifier = decryptSecret(row.code_verifier_encrypted);
  } catch {
    return null;
  }

  return {
    companyId: row.company_id,
    userId: row.user_id,
    provider: row.provider,
    codeVerifier,
    redirectTo: safeEmailOAuthRedirectPath(row.redirect_to),
  };
}

export async function storeConnectedEmailAccount(
  admin: SupabaseClient,
  input: {
    companyId: string;
    userId: string;
    provider: EmailProviderId;
    providerAccountId: string;
    emailAddress: string;
    displayName: string | null;
    scope: "personal" | "shared";
    tokens: EmailTokenSet;
  }
): Promise<string> {
  const accountResult = await admin
    .from("email_accounts")
    .upsert(
      {
        company_id: input.companyId,
        provider: input.provider,
        provider_account_id: input.providerAccountId,
        email_address: input.emailAddress.toLowerCase(),
        display_name: input.displayName,
        scope: input.scope,
        status: "connected",
        owner_user_id: input.userId,
        access_token_encrypted: encryptSecret(input.tokens.accessToken),
        refresh_token_encrypted: input.tokens.refreshToken ? encryptSecret(input.tokens.refreshToken) : null,
        token_expires_at: input.tokens.expiresAt,
        token_scope: input.tokens.scope,
        token_type: input.tokens.tokenType || "Bearer",
        last_connected_at: new Date().toISOString(),
        last_error_at: null,
      },
      { onConflict: "company_id,provider,email_address" }
    )
    .select("id")
    .maybeSingle();

  const accountId = accountResult.data?.id;
  if (accountResult.error || typeof accountId !== "string") {
    throw new Error("Connected email account could not be saved.");
  }

  const selectionResult = await admin.from("email_account_selections").upsert({
    company_id: input.companyId,
    user_id: input.userId,
    account_id: accountId,
    updated_at: new Date().toISOString(),
  });
  if (selectionResult.error) throw new Error("Default email account could not be saved.");

  return accountId;
}

export async function getUsableAccessToken(
  admin: SupabaseClient,
  account: EmailAccountRecord,
  config: EmailOAuthConfig,
  fetchImpl: typeof fetch = fetch
): Promise<{ accessToken: string; refreshed: boolean }> {
  const expiresAt = account.token_expires_at ? Date.parse(account.token_expires_at) : Number.NaN;
  const accessToken = decryptSecret(account.access_token_encrypted);
  if (!Number.isFinite(expiresAt) || expiresAt > Date.now() + 60_000) {
    return { accessToken, refreshed: false };
  }

  const refreshToken = account.refresh_token_encrypted ? decryptSecret(account.refresh_token_encrypted) : null;
  if (!refreshToken) throw new Error("The connected email account needs to be reconnected.");

  const adapter = EMAIL_PROVIDER_ADAPTERS[account.provider];
  const tokens = await adapter.refreshAccessToken({ config, refreshToken, fetchImpl });
  const nextRefreshToken = tokens.refreshToken ?? refreshToken;

  const updateResult = await admin
    .from("email_accounts")
    .update({
      access_token_encrypted: encryptSecret(tokens.accessToken),
      refresh_token_encrypted: encryptSecret(nextRefreshToken),
      token_expires_at: tokens.expiresAt,
      token_scope: tokens.scope,
      token_type: tokens.tokenType,
      last_error_at: null,
    })
    .eq("id", account.id)
    .eq("company_id", account.company_id);
  if (updateResult.error) throw new Error("Refreshed email tokens could not be saved.");

  return { accessToken: tokens.accessToken, refreshed: true };
}
