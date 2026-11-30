import { base64UrlEncode, buildRfc2822Message } from "../validation.ts";
import {
  EmailProviderError,
  type EmailIdentity,
  type EmailProviderAdapter,
  type EmailReconciliationResult,
  type EmailRevocationResult,
  type EmailSendResult,
  type EmailTokenSet,
} from "../types.ts";
import { postForm, postFormResponse, readJsonResponse, tokenSetFromResponse } from "../providerHttp.ts";

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
const SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const DEFAULT_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/gmail.send"];

export const gmailAdapter: EmailProviderAdapter = {
  id: "gmail",
  label: "Gmail / Google Workspace",

  authorizationUrl({ config, state, codeChallenge }) {
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", (config.scopes ?? DEFAULT_SCOPES).join(" "));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  },

  async exchangeCode({ config, code, codeVerifier, fetchImpl }) {
    const body = await postForm(
      TOKEN_URL,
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
      TOKEN_URL,
      {
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      },
      fetchImpl
    );
    return tokenSetFromResponse(body, refreshToken) as EmailTokenSet;
  },

  async fetchIdentity({ accessToken, fetchImpl = fetch }): Promise<EmailIdentity> {
    let response: Response;
    try {
      response = await fetchImpl(USERINFO_URL, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch {
      throw new EmailProviderError("The provider could not be reached.", null, "failed");
    }
    if (!response.ok) {
      throw new EmailProviderError("The provider account could not be read.", response.status, "failed");
    }
    const body = await readJsonResponse(response, "Account lookup");
    if (typeof body.email !== "string" || typeof body.sub !== "string") {
      throw new EmailProviderError("The provider account response was invalid.", response.status, "failed");
    }
    return {
      providerAccountId: body.sub,
      email: body.email.toLowerCase(),
      displayName: typeof body.name === "string" ? body.name : null,
    };
  },

  async sendEmail(request, accessToken, _config, fetchImpl = fetch): Promise<EmailSendResult> {
    const raw = base64UrlEncode(
      buildRfc2822Message({
        from: request.fromEmail,
        to: request.to,
        cc: request.cc,
        bcc: request.bcc,
        subject: request.subject,
        body: request.body,
      })
    );
    let response: Response;
    try {
      response = await fetchImpl(SEND_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ raw }),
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
        state: response.status >= 500 || response.status === 408 || response.status === 429 ? "uncertain" : "failed",
        providerMessageId: null,
        providerStatus: String(response.status),
        details: { reason: "provider_rejected" },
      };
    }
    const body = await readJsonResponse(response, "Gmail send");
    return {
      state: "accepted",
      providerMessageId: typeof body.id === "string" ? body.id : null,
      providerStatus: String(response.status),
      details: { labelIds: Array.isArray(body.labelIds) ? body.labelIds.join(",") : null },
    };
  },

  async reconcileSend({ providerMessageId, accessToken, fetchImpl = fetch }): Promise<EmailReconciliationResult> {
    if (!providerMessageId) {
      return { state: "unsupported", providerStatus: "missing_message_id", details: { reason: "missing_message_id" } };
    }
    let response: Response;
    try {
      response = await fetchImpl(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(providerMessageId)}?format=minimal`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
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

  async revokeAuthorization({ accessToken, refreshToken, fetchImpl = fetch }): Promise<EmailRevocationResult> {
    const token = refreshToken ?? accessToken;
    if (!token) {
      return { state: "failed", providerStatus: "missing_token", details: { reason: "missing_token" } };
    }
    let response: Response;
    try {
      response = await postFormResponse(REVOKE_URL, { token }, {}, fetchImpl);
    } catch {
      return { state: "uncertain", providerStatus: "network_error", details: { reason: "network_error" } };
    }
    if (response.ok || response.status === 400) {
      return {
        state: response.ok ? "revoked" : "already_invalid",
        providerStatus: String(response.status),
        details: { reason: response.ok ? "revoked" : "already_invalid" },
      };
    }
    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      return { state: "uncertain", providerStatus: String(response.status), details: { reason: "provider_unavailable" } };
    }
    return { state: "failed", providerStatus: String(response.status), details: { reason: "provider_rejected" } };
  },
};
