import type { SupabaseClient } from "@supabase/supabase-js";
import { EMAIL_PROVIDER_ADAPTERS } from "./providers/index.ts";
import type { EmailProviderId } from "./types.ts";

export interface EmailAccountView {
  id: string;
  provider: EmailProviderId;
  providerLabel: string;
  emailAddress: string;
  displayName: string | null;
  scope: "personal" | "shared";
  status: "connected" | "disconnected" | "error";
  ownerUserId: string;
  selected: boolean;
}

export interface EmailAccountRecord {
  id: string;
  company_id: string;
  provider: EmailProviderId;
  email_address: string;
  scope: "personal" | "shared";
  status: "connected" | "disconnected" | "error";
  owner_user_id: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string | null;
  token_expires_at: string | null;
  token_scope: string | null;
  token_type: string;
  revoke_required: boolean;
  revoke_last_error: string | null;
  revoked_at: string | null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isProvider(value: unknown): value is EmailProviderId {
  return value === "gmail" || value === "outlook" || value === "zoho";
}

export async function getActiveCompanyId(
  supabase: SupabaseClient,
  userId: string
): Promise<string | null> {
  const { data, error } = await supabase
    .from("company_memberships")
    .select("company_id")
    .eq("user_id", userId)
    .eq("status", "active")
    .limit(1)
    .maybeSingle();
  if (error || !isUuid(data?.company_id)) return null;
  return data.company_id;
}

export async function hasActiveCompanyMembership(
  supabase: SupabaseClient,
  userId: string,
  companyId: string
): Promise<boolean> {
  if (!isUuid(userId) || !isUuid(companyId)) return false;
  const { data, error } = await supabase
    .from("company_memberships")
    .select("id")
    .eq("company_id", companyId)
    .eq("user_id", userId)
    .eq("status", "active")
    .maybeSingle();
  return !error && typeof data?.id === "string";
}

export async function canManageEmailAccount(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  accountId: string
): Promise<boolean> {
  if (!isUuid(userId) || !isUuid(companyId) || !isUuid(accountId)) return false;

  const accountResult = await supabase
    .from("email_accounts")
    .select("owner_user_id")
    .eq("id", accountId)
    .eq("company_id", companyId)
    .maybeSingle();
  const ownerUserId = accountResult.data?.owner_user_id;
  if (accountResult.error || !accountResult.data || typeof ownerUserId !== "string") return false;
  if (ownerUserId === userId) return true;

  const permissionResult = await supabase
    .from("email_account_permissions")
    .select("id")
    .eq("company_id", companyId)
    .eq("account_id", accountId)
    .eq("user_id", userId)
    .maybeSingle();
  return !permissionResult.error && typeof permissionResult.data?.id === "string";
}

export async function listEmailAccounts(
  supabase: SupabaseClient,
  userId: string,
  companyId: string
): Promise<EmailAccountView[]> {
  const accountResult = await supabase
    .from("email_accounts")
    .select("id, provider, email_address, display_name, scope, status, owner_user_id")
    .eq("company_id", companyId)
    .order("email_address", { ascending: true });
  if (accountResult.error || !Array.isArray(accountResult.data)) return [];

  const selectionResult = await supabase
    .from("email_account_selections")
    .select("account_id")
    .eq("company_id", companyId)
    .eq("user_id", userId)
    .maybeSingle();
  const selectedAccountId = selectionResult.data?.account_id ?? null;

  return accountResult.data
    .filter((row) => isUuid(row.id) && isProvider(row.provider))
    .map((row) => ({
      id: row.id as string,
      provider: row.provider as EmailProviderId,
      providerLabel: EMAIL_PROVIDER_ADAPTERS[row.provider as EmailProviderId].label,
      emailAddress: String(row.email_address ?? ""),
      displayName: typeof row.display_name === "string" ? row.display_name : null,
      scope: row.scope === "shared" ? "shared" : "personal",
      status: row.status === "connected" ? "connected" : row.status === "error" ? "error" : "disconnected",
      ownerUserId: String(row.owner_user_id ?? ""),
      selected: row.id === selectedAccountId,
    }));
}

export async function getAuthorizedEmailAccount(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  accountId: string
): Promise<EmailAccountRecord | null> {
  if (!isUuid(accountId)) return null;

  const accountResult = await supabase
    .from("email_accounts")
    .select(
      "id, company_id, provider, email_address, scope, status, owner_user_id, access_token_encrypted, refresh_token_encrypted, token_expires_at, token_scope, token_type, revoke_required, revoke_last_error, revoked_at"
    )
    .eq("id", accountId)
    .maybeSingle();
  const account = accountResult.data;
  if (
    accountResult.error ||
    !account ||
    !isUuid(account.id) ||
    account.company_id !== companyId ||
    !isProvider(account.provider) ||
    account.status !== "connected"
  ) {
    return null;
  }

  if (account.owner_user_id !== userId) {
    const permissionResult = await supabase
      .from("email_account_permissions")
      .select("id")
      .eq("account_id", accountId)
      .eq("user_id", userId)
      .maybeSingle();
    if (permissionResult.error || !permissionResult.data?.id) return null;
  }

  if (typeof account.access_token_encrypted !== "string" || !account.access_token_encrypted) {
    return null;
  }

  return {
    id: account.id,
    company_id: account.company_id as string,
    provider: account.provider as EmailProviderId,
    email_address: String(account.email_address ?? ""),
    scope: account.scope === "shared" ? "shared" : "personal",
    status: account.status,
    owner_user_id: String(account.owner_user_id ?? ""),
    access_token_encrypted: account.access_token_encrypted,
    refresh_token_encrypted: typeof account.refresh_token_encrypted === "string" ? account.refresh_token_encrypted : null,
    token_expires_at: typeof account.token_expires_at === "string" ? account.token_expires_at : null,
    token_scope: typeof account.token_scope === "string" ? account.token_scope : null,
    token_type: typeof account.token_type === "string" ? account.token_type : "Bearer",
    revoke_required: account.revoke_required === true,
    revoke_last_error: typeof account.revoke_last_error === "string" ? account.revoke_last_error : null,
    revoked_at: typeof account.revoked_at === "string" ? account.revoked_at : null,
  };
}

export async function getEmailAccountForRevocation(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  accountId: string
): Promise<EmailAccountRecord | null> {
  if (!isUuid(userId) || !isUuid(companyId) || !isUuid(accountId)) return null;
  if (!(await hasActiveCompanyMembership(supabase, userId, companyId))) return null;

  const accountResult = await supabase
    .from("email_accounts")
    .select(
      "id, company_id, provider, email_address, scope, status, owner_user_id, access_token_encrypted, refresh_token_encrypted, token_expires_at, token_scope, token_type, revoke_required, revoke_last_error, revoked_at"
    )
    .eq("id", accountId)
    .eq("company_id", companyId)
    .maybeSingle();
  const account = accountResult.data;
  if (
    accountResult.error ||
    !account ||
    !isUuid(account.id) ||
    !isProvider(account.provider) ||
    account.owner_user_id !== userId ||
    (account.status !== "connected" && account.revoke_required !== true) ||
    typeof account.access_token_encrypted !== "string"
  ) {
    return null;
  }

  return {
    id: account.id,
    company_id: companyId,
    provider: account.provider,
    email_address: String(account.email_address ?? ""),
    scope: account.scope === "shared" ? "shared" : "personal",
    status: account.status === "connected" ? "connected" : "disconnected",
    owner_user_id: userId,
    access_token_encrypted: account.access_token_encrypted,
    refresh_token_encrypted: typeof account.refresh_token_encrypted === "string" ? account.refresh_token_encrypted : null,
    token_expires_at: typeof account.token_expires_at === "string" ? account.token_expires_at : null,
    token_scope: typeof account.token_scope === "string" ? account.token_scope : null,
    token_type: typeof account.token_type === "string" ? account.token_type : "Bearer",
    revoke_required: account.revoke_required === true,
    revoke_last_error: typeof account.revoke_last_error === "string" ? account.revoke_last_error : null,
    revoked_at: typeof account.revoked_at === "string" ? account.revoked_at : null,
  };
}
