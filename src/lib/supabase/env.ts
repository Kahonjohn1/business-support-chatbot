import { redactForServerLog } from "../employee/invitationOnboarding.ts";

export class SupabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SupabaseConfigurationError";
  }
}

export class SupabaseAuthUnavailableError extends Error {
  readonly cause: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "SupabaseAuthUnavailableError";
    this.cause = cause;
  }
}

export function isSupabaseConfigurationError(error: unknown): error is SupabaseConfigurationError {
  return error instanceof SupabaseConfigurationError;
}

export function isSupabaseAuthUnavailableError(
  error: unknown
): error is SupabaseAuthUnavailableError {
  return error instanceof SupabaseAuthUnavailableError;
}

function requireUrl(value: string | undefined, missingMessage: string, name: string): string {
  const url = value?.trim();
  if (!url) {
    throw new SupabaseConfigurationError(missingMessage);
  }

  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("invalid protocol");
    }
  } catch {
    throw new SupabaseConfigurationError(`Invalid ${name}`);
  }

  return url;
}

function requireKey(value: string | undefined, missingMessage: string): string {
  const key = value?.trim();
  if (!key) {
    throw new SupabaseConfigurationError(missingMessage);
  }

  return key;
}

export function logSupabaseAuthError(stage: string, error: unknown): void {
  const source = isSupabaseAuthUnavailableError(error) ? error.cause : error;
  const message = redactForServerLog(source).replace(/https?:\/\/[^\s)]+/gi, "[url]");
  console.error(`[supabase-auth] ${stage}: ${message}`);
}

export function getSupabasePublicEnv(): { url: string; key: string } {
  const missingMessage =
    "Missing NEXT_PUBLIC_SUPABASE_URL or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY";
  const url = requireUrl(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    missingMessage,
    "NEXT_PUBLIC_SUPABASE_URL"
  );
  const key = requireKey(
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    missingMessage
  );

  return { url, key };
}

export function getSupabaseAdminEnv(): { url: string; key: string } {
  const missingMessage = "Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY";
  const url = requireUrl(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    missingMessage,
    "NEXT_PUBLIC_SUPABASE_URL"
  );
  const key = requireKey(process.env.SUPABASE_SERVICE_ROLE_KEY, missingMessage);

  return { url, key };
}
