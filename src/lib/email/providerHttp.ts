import { EmailProviderError, type EmailFetch, type EmailTokenSet } from "./types.ts";

export async function readJsonResponse(
  response: Response,
  operation: string
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new EmailProviderError(`${operation} returned an invalid response.`, response.status, "failed");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new EmailProviderError(`${operation} returned an invalid response.`, response.status, "failed");
  }
  return body as Record<string, unknown>;
}

export function tokenSetFromResponse(
  body: Record<string, unknown>,
  existingRefreshToken: string | null = null
): EmailTokenSet {
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new EmailProviderError("The provider token response was invalid.", null, "failed");
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 3600;
  const refreshToken =
    typeof body.refresh_token === "string" && body.refresh_token
      ? body.refresh_token
      : existingRefreshToken;

  return {
    accessToken: body.access_token,
    refreshToken,
    expiresAt: new Date(Date.now() + Math.max(0, expiresIn) * 1000).toISOString(),
    scope: typeof body.scope === "string" ? body.scope : null,
    tokenType: typeof body.token_type === "string" ? body.token_type : "Bearer",
  };
}

export async function postFormResponse(
  url: string,
  values: Record<string, string>,
  headers: Record<string, string>,
  fetchImpl: EmailFetch = fetch
): Promise<Response> {
  const body = new URLSearchParams(values);
  try {
    return await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body,
    });
  } catch {
    throw new EmailProviderError("The provider could not be reached.", null, "uncertain");
  }
}

export async function postForm(
  url: string,
  values: Record<string, string>,
  fetchImpl: EmailFetch = fetch
): Promise<Record<string, unknown>> {
  const response = await postFormResponse(url, values, {}, fetchImpl);
  if (!response.ok) {
    throw new EmailProviderError("The provider rejected the token request.", response.status, "failed");
  }
  return readJsonResponse(response, "Token exchange");
}
