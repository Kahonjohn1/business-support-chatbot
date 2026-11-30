import { EMAIL_PROVIDER_IDS, type EmailOAuthConfig, type EmailProviderId } from "./types.ts";

function clean(value: string | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
}

function scopesFromEnv(value: string | undefined, separator: "space" | "comma"): readonly string[] | undefined {
  const raw = clean(value);
  if (!raw) return undefined;
  const scopes = raw
    .split(separator === "comma" ? "," : /\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean);
  return scopes.length > 0 ? scopes : undefined;
}

export function getEmailTokenEncryptionKey(): string {
  const key = clean(process.env.EMAIL_TOKEN_ENCRYPTION_KEY);
  if (!key) throw new Error("Missing EMAIL_TOKEN_ENCRYPTION_KEY");
  return key;
}

export function getEmailOAuthRedirectUri(): string {
  const redirectUri = clean(process.env.EMAIL_OAUTH_REDIRECT_URI);
  if (!redirectUri) throw new Error("Missing EMAIL_OAUTH_REDIRECT_URI");
  return redirectUri;
}

export function isEmailProviderConfigured(id: EmailProviderId): boolean {
  const clientId =
    id === "gmail"
      ? process.env.GMAIL_CLIENT_ID
      : id === "outlook"
        ? process.env.OUTLOOK_CLIENT_ID
        : process.env.ZOHO_CLIENT_ID;
  const clientSecret =
    id === "gmail"
      ? process.env.GMAIL_CLIENT_SECRET
      : id === "outlook"
        ? process.env.OUTLOOK_CLIENT_SECRET
        : process.env.ZOHO_CLIENT_SECRET;

  return Boolean(
    clean(clientId) &&
      clean(clientSecret) &&
      clean(process.env.EMAIL_OAUTH_REDIRECT_URI) &&
      clean(process.env.EMAIL_TOKEN_ENCRYPTION_KEY)
  );
}

export function getEmailProviderConfig(id: EmailProviderId): EmailOAuthConfig {
  const clientId =
    id === "gmail"
      ? clean(process.env.GMAIL_CLIENT_ID)
      : id === "outlook"
        ? clean(process.env.OUTLOOK_CLIENT_ID)
        : clean(process.env.ZOHO_CLIENT_ID);
  const clientSecret =
    id === "gmail"
      ? clean(process.env.GMAIL_CLIENT_SECRET)
      : id === "outlook"
        ? clean(process.env.OUTLOOK_CLIENT_SECRET)
        : clean(process.env.ZOHO_CLIENT_SECRET);

  if (!clientId || !clientSecret) {
    throw new Error(`${id} OAuth credentials are not configured.`);
  }

  return {
    clientId,
    clientSecret,
    redirectUri: getEmailOAuthRedirectUri(),
    ...(id === "outlook" && clean(process.env.OUTLOOK_TENANT_ID)
      ? { tenantId: clean(process.env.OUTLOOK_TENANT_ID) ?? undefined }
      : {}),
    ...(id === "zoho" && clean(process.env.ZOHO_REGION)
      ? { region: clean(process.env.ZOHO_REGION) ?? undefined }
      : {}),
    ...(id === "gmail"
      ? { scopes: scopesFromEnv(process.env.GMAIL_SCOPES, "space") }
      : id === "outlook"
        ? { scopes: scopesFromEnv(process.env.OUTLOOK_SCOPES, "space") }
        : { scopes: scopesFromEnv(process.env.ZOHO_SCOPES, "comma") }),
  };
}

export function configuredEmailProviderIds(): readonly EmailProviderId[] {
  return EMAIL_PROVIDER_IDS.filter(isEmailProviderConfigured);
}
