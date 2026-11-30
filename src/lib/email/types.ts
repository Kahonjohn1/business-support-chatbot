export const EMAIL_PROVIDER_IDS = ["gmail", "outlook", "zoho"] as const;

export type EmailProviderId = (typeof EMAIL_PROVIDER_IDS)[number];

export type EmailFetch = typeof fetch;

export interface EmailOAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tenantId?: string;
  region?: string;
  scopes?: readonly string[];
}

export interface EmailOAuthAuthorizationInput {
  config: EmailOAuthConfig;
  state: string;
  codeChallenge: string;
}

export interface EmailTokenExchangeInput {
  config: EmailOAuthConfig;
  code: string;
  codeVerifier: string;
  fetchImpl?: EmailFetch;
}

export interface EmailTokenRefreshInput {
  config: EmailOAuthConfig;
  refreshToken: string;
  fetchImpl?: EmailFetch;
}

export interface EmailIdentityInput {
  accessToken: string;
  fetchImpl?: EmailFetch;
}

export interface EmailTokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string | null;
  scope: string | null;
  tokenType: string;
}

export interface EmailIdentity {
  providerAccountId: string;
  email: string;
  displayName: string | null;
}

export interface EmailSendRequest {
  fromEmail: string;
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  subject: string;
  body: string;
  idempotencyKey: string;
  attemptId: string;
}

export type EmailDeliveryState = "accepted" | "uncertain" | "failed";

export interface EmailSendResult {
  state: EmailDeliveryState;
  providerMessageId: string | null;
  providerStatus: string;
  details: Record<string, string | number | boolean | null>;
}

export interface EmailReconcileInput {
  providerMessageId: string;
  accessToken: string;
  config: EmailOAuthConfig;
  fetchImpl?: EmailFetch;
}

export type EmailReconciliationState = "accepted" | "rejected" | "not_found" | "uncertain" | "unsupported";

export interface EmailReconciliationResult {
  state: EmailReconciliationState;
  providerStatus: string;
  details: Record<string, string | number | boolean | null>;
}

export interface EmailRevocationInput {
  config: EmailOAuthConfig;
  accessToken: string | null;
  refreshToken: string | null;
  fetchImpl?: EmailFetch;
}

export type EmailRevocationState =
  | "revoked"
  | "already_invalid"
  | "unsupported"
  | "uncertain"
  | "failed";

export interface EmailRevocationResult {
  state: EmailRevocationState;
  providerStatus: string;
  details: Record<string, string | number | boolean | null>;
}

export interface EmailProviderAdapter {
  readonly id: EmailProviderId;
  readonly label: string;
  authorizationUrl(input: EmailOAuthAuthorizationInput): string;
  exchangeCode(input: EmailTokenExchangeInput): Promise<EmailTokenSet>;
  refreshAccessToken(input: EmailTokenRefreshInput): Promise<EmailTokenSet>;
  fetchIdentity(input: EmailIdentityInput, config: EmailOAuthConfig): Promise<EmailIdentity>;
  sendEmail(
    request: EmailSendRequest,
    accessToken: string,
    config: EmailOAuthConfig,
    fetchImpl?: EmailFetch
  ): Promise<EmailSendResult>;
  reconcileSend?(input: EmailReconcileInput): Promise<EmailReconciliationResult>;
  revokeAuthorization?(input: EmailRevocationInput): Promise<EmailRevocationResult>;
}

export class EmailProviderError extends Error {
  readonly status: number | null;
  readonly state: EmailDeliveryState;

  constructor(message: string, status: number | null, state: EmailDeliveryState) {
    super(message);
    this.name = "EmailProviderError";
    this.status = status;
    this.state = state;
  }
}
