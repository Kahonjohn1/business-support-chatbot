import { createHash } from "node:crypto";
import type { EmailProviderId } from "./types.ts";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HEADER_LINE_BREAK = /[\r\n]/;

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function base64UrlEncode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export function isEmailAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 3 &&
    value.length <= 254 &&
    EMAIL_PATTERN.test(value) &&
    !HEADER_LINE_BREAK.test(value)
  );
}

export function isEmailProviderId(value: unknown): value is EmailProviderId {
  return value === "gmail" || value === "outlook" || value === "zoho";
}

export function assertSafeHeaderText(value: string, label: string): void {
  if (HEADER_LINE_BREAK.test(value)) {
    throw new Error(`${label} cannot contain line breaks.`);
  }
}

export interface EmailDraft {
  accountId?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  reason?: string;
}

export interface CanonicalEmailDraft extends EmailDraft {
  accountId: string;
  provider: EmailProviderId;
  fromEmail: string;
  bodySha256: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAddressList(value: unknown, key: string, required: boolean): string[] | string {
  if (value === undefined) {
    if (required) return `${key} is required.`;
    return [];
  }
  if (!Array.isArray(value)) return `${key} must be an array of email addresses.`;
  if (value.length > 20) return `${key} cannot contain more than 20 addresses.`;
  const addresses: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isEmailAddress(item.trim())) {
      return `${key} contains an invalid email address.`;
    }
    const address = item.trim().toLowerCase();
    if (addresses.includes(address)) return `${key} contains a duplicate email address.`;
    addresses.push(address);
  }
  if (required && addresses.length === 0) return `${key} must contain at least one address.`;
  return addresses;
}

function parseDraftCommon(value: unknown, canonical: boolean):
  | { ok: true; value: EmailDraft & { accountId?: string } }
  | { ok: false; error: string } {
  if (!record(value)) return { ok: false, error: "Tool arguments must be a JSON object." };

  const allowed = canonical
    ? ["accountId", "provider", "fromEmail", "to", "cc", "bcc", "subject", "body", "bodySha256", "reason"]
    : ["accountId", "to", "cc", "bcc", "subject", "body", "reason"];
  const required = canonical
    ? ["accountId", "provider", "fromEmail", "to", "subject", "body", "bodySha256"]
    : ["to", "subject", "body"];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return { ok: false, error: `${key} is not an accepted email argument.` };
  }
  for (const key of required) {
    if (!(key in value)) return { ok: false, error: `${key} is required.` };
  }

  if (value.accountId !== undefined && !UUID_PATTERN.test(String(value.accountId))) {
    return { ok: false, error: "accountId must be a valid UUID." };
  }
  if (canonical && typeof value.fromEmail !== "string" && !isEmailAddress(value.fromEmail)) {
    return { ok: false, error: "fromEmail must be a valid email address." };
  }

  const to = parseAddressList(value.to, "to", true);
  if (typeof to === "string") return { ok: false, error: to };
  const cc = parseAddressList(value.cc, "cc", false);
  if (typeof cc === "string") return { ok: false, error: cc };
  const bcc = parseAddressList(value.bcc, "bcc", false);
  if (typeof bcc === "string") return { ok: false, error: bcc };
  if (to.length + cc.length + bcc.length > 50) {
    return { ok: false, error: "An email cannot have more than 50 recipients." };
  }

  if (typeof value.subject !== "string" || value.subject.trim().length === 0 || value.subject.length > 200) {
    return { ok: false, error: "subject must be between 1 and 200 characters." };
  }
  if (HEADER_LINE_BREAK.test(value.subject)) {
    return { ok: false, error: "subject cannot contain line breaks." };
  }
  if (typeof value.body !== "string" || value.body.trim().length === 0 || value.body.length > 10_000) {
    return { ok: false, error: "body must be between 1 and 10000 characters." };
  }
  if (value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > 500)) {
    return { ok: false, error: "reason must be at most 500 characters." };
  }

  return {
    ok: true,
    value: {
      ...(value.accountId !== undefined ? { accountId: String(value.accountId) } : {}),
      to,
      cc,
      bcc,
      subject: value.subject.trim(),
      body: value.body,
      ...(value.reason !== undefined ? { reason: value.reason.trim() } : {}),
    },
  };
}

export function parseEmailDraft(value: unknown):
  | { ok: true; value: EmailDraft }
  | { ok: false; error: string } {
  return parseDraftCommon(value, false);
}

export function parseCanonicalEmailDraft(value: unknown):
  | { ok: true; value: CanonicalEmailDraft }
  | { ok: false; error: string } {
  const parsed = parseDraftCommon(value, true);
  if (!parsed.ok) return parsed;
  const source = value as Record<string, unknown>;
  if (typeof source.fromEmail !== "string" || !isEmailAddress(source.fromEmail)) {
    return { ok: false, error: "fromEmail must be a valid email address." };
  }
  if (!isEmailProviderId(source.provider)) {
    return { ok: false, error: "provider is invalid." };
  }
  if (typeof source.bodySha256 !== "string" || !SHA256_PATTERN.test(source.bodySha256)) {
    return { ok: false, error: "bodySha256 is invalid." };
  }
  if (sha256Text(parsed.value.body) !== source.bodySha256) {
    return { ok: false, error: "bodySha256 does not match the email body." };
  }
  return {
    ok: true,
    value: {
      ...parsed.value,
      accountId: String(source.accountId),
      provider: source.provider,
      fromEmail: source.fromEmail.toLowerCase(),
      bodySha256: source.bodySha256,
    },
  };
}

export function buildRfc2822Message(input: {
  from: string;
  to: readonly string[];
  cc: readonly string[];
  bcc: readonly string[];
  subject: string;
  body: string;
}): string {
  assertSafeHeaderText(input.from, "from address");
  assertSafeHeaderText(input.subject, "subject");
  for (const address of [...input.to, ...input.cc, ...input.bcc]) {
    if (!isEmailAddress(address)) throw new Error("An email address is invalid.");
  }

  const encodedSubject = `=?UTF-8?B?${Buffer.from(input.subject, "utf8").toString("base64")}?=`;
  const headers = [
    `From: ${input.from}`,
    `To: ${input.to.join(", ")}`,
    ...(input.cc.length > 0 ? [`Cc: ${input.cc.join(", ")}`] : []),
    ...(input.bcc.length > 0 ? [`Bcc: ${input.bcc.join(", ")}`] : []),
    `Subject: ${encodedSubject}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = Buffer.from(input.body, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n");
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}
