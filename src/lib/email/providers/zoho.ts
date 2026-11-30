import { assertSafeHeaderText, isEmailAddress } from "../validation.ts";
import {
  EmailProviderError,
  type EmailProviderAdapter,
  type EmailReconciliationResult,
  type EmailRevocationResult,
  type EmailSendResult,
} from "../types.ts";
import { postForm, postFormResponse, readJsonResponse, tokenSetFromResponse } from "../providerHttp.ts";

const DEFAULT_SCOPES = ["ZohoMail.accounts.READ", "ZohoMail.messages.CREATE"];
const SUPPORTED_REGIONS = new Set(["com", "eu", "in", "com.au", "jp"]);

function region(config: { region?: string }): string {
  return config.region && SUPPORTED_REGIONS.has(config.region) ? config.region : "com";
}

function assertAddresses(values: readonly string[]): void {
  for (const value of values) {
    if (!isEmailAddress(value)) throw new EmailProviderError("An email address is invalid.", null, "failed");
  }
}

export const zohoAdapter: EmailProviderAdapter = {
  id: "zoho",
  label: "Zoho Mail",

  authorizationUrl({ config, state, codeChallenge }) {
    const suffix = region(config);
    const url = new URL(`https://accounts.zoho.${suffix}/oauth/v2/auth`);
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", (config.scopes ?? DEFAULT_SCOPES).join(","));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    return url.toString();
  },

  async exchangeCode({ config, code, codeVerifier, fetchImpl }) {
    const body = await postForm(
      `https://accounts.zoho.${region(config)}/oauth/v2/token`,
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
      `https://accounts.zoho.${region(config)}/oauth/v2/token`,
      {
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      },
      fetchImpl
    );
    return tokenSetFromResponse(body, refreshToken);
  },

  async fetchIdentity({ accessToken, fetchImpl = fetch }, config) {
    const response = await fetchImpl(`https://www.zohoapis.${region(config)}/mail/v1/accounts`, {
      headers: { Authorization: `Zoho-oauthtoken ${accessToken}` },
    }).catch(() => {
      throw new EmailProviderError("The provider could not be reached.", null, "failed");
    });
    if (!response.ok) {
      throw new EmailProviderError("The provider account could not be read.", response.status, "failed");
    }
    const body = await readJsonResponse(response, "Account lookup");
    const first = Array.isArray(body.data) && body.data[0] && typeof body.data[0] === "object" ? body.data[0] : null;
    if (!first || typeof first !== "object") {
      throw new EmailProviderError("The provider account response was invalid.", response.status, "failed");
    }
    const account = first as Record<string, unknown>;
    if (typeof account.emailAddress !== "string") {
      throw new EmailProviderError("The provider account response was invalid.", response.status, "failed");
    }
    return {
      providerAccountId:
        typeof account.accountId === "string" ? account.accountId : account.emailAddress.toLowerCase(),
      email: account.emailAddress.toLowerCase(),
      displayName: typeof account.name === "string" ? account.name : null,
    };
  },

  async sendEmail(request, accessToken, config, fetchImpl = fetch): Promise<EmailSendResult> {
    assertAddresses(request.to);
    assertAddresses(request.cc);
    assertAddresses(request.bcc);
    assertSafeHeaderText(request.subject, "subject");
    if (!isEmailAddress(request.fromEmail)) {
      throw new EmailProviderError("The from address is invalid.", null, "failed");
    }

    const payload = {
      fromAddress: request.fromEmail,
      toAddress: request.to.join(","),
      ccAddress: request.cc.join(","),
      bccAddress: request.bcc.join(","),
      subject: request.subject,
      content: request.body,
      isHtml: false,
    };

    let response: Response;
    try {
      response = await fetchImpl(`https://www.zohoapis.${region(config)}/mail/v1/messages`, {
        method: "POST",
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`,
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
    const body = await readJsonResponse(response, "Zoho send").catch(() => ({}) as Record<string, unknown>);
    const first = Array.isArray(body.data) && body.data[0] && typeof body.data[0] === "object" ? body.data[0] : null;
    const messageId = first && typeof first === "object" && typeof first.messageId === "string" ? first.messageId : null;
    return {
      state: "accepted",
      providerMessageId: messageId,
      providerStatus: String(response.status),
      details: { reason: "accepted" },
    };
  },

  async reconcileSend({ providerMessageId, accessToken, config, fetchImpl = fetch }): Promise<EmailReconciliationResult> {
    if (!providerMessageId) {
      return { state: "uncertain", providerStatus: "missing_message_id", details: { reason: "missing_message_id" } };
    }
    let response: Response;
    try {
      response = await fetchImpl(
        `https://www.zohoapis.${region(config)}/mail/v1/messages/${encodeURIComponent(providerMessageId)}`,
        { headers: { Authorization: `Zoho-oauthtoken ${accessToken}` } }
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

  async revokeAuthorization({ config, accessToken, refreshToken, fetchImpl = fetch }): Promise<EmailRevocationResult> {
    const token = refreshToken ?? accessToken;
    if (!token) {
      return { state: "failed", providerStatus: "missing_token", details: { reason: "missing_token" } };
    }
    const credentials = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64");
    let response: Response;
    try {
      response = await postFormResponse(
        `https://accounts.zoho.${region(config)}/oauth/v2/revoke`,
        { token },
        { Authorization: `Basic ${credentials}` },
        fetchImpl
      );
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
