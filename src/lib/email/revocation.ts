import type { SupabaseClient } from "@supabase/supabase-js";
import { getEmailAccountForRevocation } from "./accounts.ts";
import { getEmailProviderConfig } from "./config.ts";
import { EMAIL_PROVIDER_ADAPTERS } from "./providers/index.ts";
import { decryptSecret } from "./tokens.ts";
import type { EmailFetch, EmailOAuthConfig, EmailRevocationState } from "./types.ts";

export interface EmailRevocationOutcome {
  ok: boolean;
  status: number;
  providerRevocation: EmailRevocationState;
  message: string;
  manualRevocationRequired?: boolean;
}

interface RevocationOptions {
  fetchImpl?: EmailFetch;
}

function decryptToken(value: string | null): string | null {
  if (!value) return null;
  try {
    return decryptSecret(value);
  } catch {
    return null;
  }
}

export async function revokeEmailAccountAuthorization(
  supabase: SupabaseClient,
  admin: SupabaseClient,
  input: {
    userId: string;
    companyId: string;
    accountId: string;
  },
  options: RevocationOptions = {}
): Promise<EmailRevocationOutcome> {
  const { userId, companyId, accountId } = input;
  const account = await getEmailAccountForRevocation(
    admin,
    userId,
    companyId,
    accountId
  );
  if (!account) {
    return { ok: false, status: 404, providerRevocation: "failed", message: "Email account not found" };
  }
  if (account.owner_user_id !== userId) {
    return { ok: false, status: 403, providerRevocation: "failed", message: "Only the mailbox owner can disconnect it" };
  }

  let config: EmailOAuthConfig | null = null;
  try {
    config = getEmailProviderConfig(account.provider);
  } catch {
    config = null;
  }

  const adapter = EMAIL_PROVIDER_ADAPTERS[account.provider];
  let providerRevocation: EmailRevocationState = "failed";
  if (config && adapter.revokeAuthorization) {
    const accessToken = decryptToken(account.access_token_encrypted);
    const refreshToken = decryptToken(account.refresh_token_encrypted);
    try {
      const result = await adapter.revokeAuthorization({
        config,
        accessToken,
        refreshToken,
        fetchImpl: options.fetchImpl,
      });
      providerRevocation = result.state;
    } catch {
      providerRevocation = "uncertain";
    }
  } else if (!adapter.revokeAuthorization) {
    providerRevocation = "unsupported";
  }

  const revoked = providerRevocation === "revoked" || providerRevocation === "already_invalid";
  const retryRequired = providerRevocation === "failed" || providerRevocation === "uncertain";
  const now = new Date().toISOString();
  const accountResult = await admin
    .from("email_accounts")
    .update({
      status: "disconnected",
      last_error_at: retryRequired ? now : null,
      revoke_required: retryRequired,
      revoke_attempted_at: now,
      revoke_last_error: retryRequired ? `provider_revocation_${providerRevocation}` : null,
      revoked_at: revoked ? now : null,
    })
    .eq("id", account.id)
    .eq("company_id", companyId);
  if (accountResult.error) {
    return { ok: false, status: 502, providerRevocation, message: "Email account could not be disconnected" };
  }

  const permissionResult = await admin
    .from("email_account_permissions")
    .delete()
    .eq("account_id", account.id)
    .eq("company_id", companyId);
  const selectionResult = await admin
    .from("email_account_selections")
    .delete()
    .eq("account_id", account.id)
    .eq("company_id", companyId);
  if (permissionResult.error || selectionResult.error) {
    return { ok: false, status: 502, providerRevocation, message: "Email account access could not be disabled" };
  }

  const revocationStateResult = await admin.rpc("mark_email_account_revocation_state", {
    p_account_id: account.id,
    p_company_id: companyId,
    p_state: revoked ? "revoked" : retryRequired ? "retry_required" : "unsupported",
    p_provider_result: providerRevocation,
    p_actor_user_id: userId,
    p_error: retryRequired ? `provider_revocation_${providerRevocation}` : null,
  });
  if (revocationStateResult.error) {
    return {
      ok: false,
      status: 502,
      providerRevocation,
      message: "Provider revocation state could not be recorded",
    };
  }

  const auditResult = await supabase.rpc("record_audit_event", {
    p_company_id: companyId,
    p_action: "tool_execution",
    p_outcome: retryRequired ? "failed" : "executed",
    p_tool_name: "send_email",
    p_operation: "disconnect_email_account",
    p_permission_allowed: true,
    p_error_code: retryRequired ? `provider_revocation_${providerRevocation}` : null,
    p_details: {
      accountId: account.id,
      disconnectedBy: userId,
      providerRevocation,
    },
  });
  if (auditResult.error) {
    return { ok: false, status: 502, providerRevocation, message: "Security audit could not be recorded" };
  }

  if (retryRequired) {
    return {
      ok: false,
      status: 502,
      providerRevocation,
      message: "Provider authorization could not be revoked; local access was disabled and revocation will be retried.",
    };
  }

  return {
    ok: true,
    status: 200,
    providerRevocation,
    message:
      providerRevocation === "unsupported"
        ? "Local mailbox access was disabled. Manual provider revocation is required."
        : "Email account disconnected and provider authorization revoked.",
    manualRevocationRequired: providerRevocation === "unsupported",
  };
}
