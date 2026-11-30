import { assertSafeHeaderText, isEmailAddress } from "../validation.ts";
import {
  EmailProviderError,
  type EmailProviderAdapter,
  type EmailReconciliationResult,
  type EmailRevocationResult,
  type EmailSendResult,
} from "../types.ts";
import { postForm, readJsonResponse, tokenSetFromResponse } from "../providerHttp.ts";

const DEFAULT_SCOPES = ["offline_access", "User.Read", "Mail.Send"];

function tenant(config: { tenantId?: string }): string {
  return config.tenantId && config.tenantId !== "common" ? config.tenantId : "common";
}

function assertAddresses(values: readonly string[]): void {
  for (const value of values) {
    if (!isEmailAddress(value)) throw new EmailProviderError("An email address is invalid.", null, "failed");
  }
}

export const outlookAdapter: EmailProviderAdapter = {
  id: "outlook",
  label: "Outlook / Microsoft 365",

  authorizationUrl({ config, state, codeChallenge }) {
    const url = new URL(`https://login.microsoftonline.com/${tenant(config)}/oauth2/v2.0/authorize`);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", (config.scopes ?? DEFAULT_SCOPES).join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  },

  async exchangeCode({ config, code, codeVerifier, fetchImpl }) {
    const body = await postForm(
      `https://login.microsoftonline.com/${tenant(config)}/oauth2/v2.0/token`,
      {
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        code_verifier: codeVerifier,
        grant_type: "authorization_code",
        redirect_uri: config.redirectUri,
      },
      fetchImpl
    );
    return tokenSetFromResponse(body);
  },

  async refreshAccessToken({ config, refreshToken, fetchImpl }) {
    const body = await postForm(
      `https://login.microsoftonline.com/${tenant(config)}/oauth2/v2.0/token`,
      {
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
        scope: (config.scopes ?? DEFAULT_SCOPES).join(" "),
      },
      fetchImpl
    );
    return tokenSetFromResponse(body, refreshToken);
  },

  async fetchIdentity({ accessToken, fetchImpl = fetch }) {
    let response: Response;
    try {
      response = await fetchImpl("https://graph.microsoft.com/v1.0/me", {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch {
      throw new EmailProviderError("The provider could not be reached.", null, "failed");
    }
    if (!response.ok) {
      throw new EmailProviderError("The provider account could not be read.", response.status, "failed");
    }
    const body = await readJsonResponse(response, "Account lookup");
    const email = typeof body.mail === "string" ? body.mail : body.userPrincipalName;
    if (typeof body.id !== "string" || typeof email !== "string") {
      throw new EmailProviderError("The provider account response was invalid.", response.status, "failed");
    }
    return {
      providerAccountId: body.id,
      email: email.toLowerCase(),
      displayName: typeof body.displayName === "string" ? body.displayName : null,
    };
  },

  async sendEmail(request, accessToken, _config, fetchImpl = fetch): Promise<EmailSendResult> {
    assertAddresses(request.to);
    assertAddresses(request.cc);
    assertAddresses(request.bcc);
    assertSafeHeaderText(request.subject, "subject");
    if (!isEmailAddress(request.fromEmail)) {
      throw new EmailProviderError("The from address is invalid.", null, "failed");
    }

    const payload = {
      message: {
        subject: request.subject,
        body: { contentType: "Text", content: request.body },
        toRecipients: request.to.map((address) => ({ emailAddress: { address: address } })),
        ...(request.cc.length > 0
          ? { ccRecipients: request.cc.map((address) => ({ emailAddress: { address: address } })) }
          : {}),
        ...(request.bcc.length > 0
          ? { bccRecipients: request.bcc.map((address) => ({ emailAddress: { address: address } })) }
          : {}),
      },
    };

    let response: Response;
    try {
      response = await fetchImpl("https://graph.microsoft.com/v1.0/me/sendMail", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    } catch {
      return {
        state: "uncertain",
        providerMessageId: null,
        providerStatus: "network_error",
        details: { reason: "network_error" },
      };
    }
    if (!response.ok) {
      return {
        state:
          response.status >= 500 || response.status === 408 || response.status === 429 ? "uncertain" : "failed",
        providerMessageId: null,
        providerStatus: String(response.status),
        details: { reason: "provider_rejected" },
      };
    }
    return {
      state: "accepted",
      providerMessageId: null,
      providerStatus: String(response.status),
      details: { reason: "accepted" },
    };
  },

  async reconcileSend({ providerMessageId, accessToken, fetchImpl = fetch }): Promise<EmailReconciliationResult> {
    if (!providerMessageId) {
      return { state: "uncertain", providerStatus: "missing_message_id", details: { reason: "missing_message_id" } };
    }
    let response: Response;
    try {
      response = await fetchImpl(`https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(providerMessageId)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch {
      return { state: "uncertain", providerStatus: "network_error", details: { reason: "network_error" } };
    }
    if (response.status === 404) {
      return { state: "not_found", providerStatus: "404", details: { reason: "not_found" } };
    }
    if (response.status === 410) {
      return { state: "rejected", providerStatus: "410", details: { reason: "provider_rejected" } };
    }
    if (response.ok) {
      return { state: "accepted", providerStatus: String(response.status), details: { reason: "accepted" } };
    }
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      return { state: "uncertain", providerStatus: String(response.status), details: { reason: "provider_unavailable" } };
    }
    return { state: "rejected", providerStatus: String(response.status), details: { reason: "provider_rejected" } };
  },

  async revokeAuthorization(): Promise<EmailRevocationResult> {
    return {
      state: "unsupported",
      providerStatus: "manual_revocation_required",
      details: { reason: "manual_revocation_required" },
    };
  },
};
