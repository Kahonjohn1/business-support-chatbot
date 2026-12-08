import { isIP } from "node:net";
import type { MessageRole } from "@/types/chat";
import {
  MAX_ATTACHMENTS,
  MAX_BODY_BYTES,
  MAX_MESSAGE_CHARS,
  MAX_MESSAGES,
  MAX_TOTAL_CHARS,
  MAX_TOTAL_FILE_BYTES,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
} from "@/lib/chatLimits";
import { parseMultipartBody, type RawFile } from "@/lib/multipart";
import { declaredBodyTooLarge, readBodyWithLimit } from "@/lib/requestBody";
import {
  checkPublicChatRateLimit,
  type RateLimitConfig,
  type RateLimitResult,
} from "@/lib/rateLimit";
import { prepareFile, type PreparedFile } from "@/lib/fileProcessing";
import {
  GroqAttachmentError,
  GroqConfigError,
  GroqProviderError,
  GroqTimeoutError,
  generateAssistantReply,
  type GroqRequestMessage,
} from "@/lib/groq";
import { retrieveKnowledge } from "@/lib/knowledge/knowledgeService";
import type { GroundingPassage } from "@/lib/knowledge/retrieval";
import {
  buildGroundedAnswer,
  buildReferenceMaterial,
  GROUNDING_INSTRUCTION,
  isCompanyQuestion,
  NO_EVIDENCE_INSTRUCTION,
} from "@/lib/knowledge/grounding";

// Stateless chat endpoint. Conversation history lives in the client store, so
// the request carries only the context needed for this turn. Text-only turns may
// be sent as JSON; turns with files are sent as multipart/form-data.

function errorResponse(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

function rateLimitUnavailableResponse(): Response {
  return Response.json(
    { error: "Chat is temporarily unavailable. Please try again shortly." },
    { status: 503, headers: { "Retry-After": "10" } }
  );
}

// Oversized-body response: the request body may be left unconsumed, so close the
// connection after the response rather than reusing it with unread bytes.
function oversizedResponse(): Response {
  return Response.json(
    { error: "The request is too large." },
    { status: 413, headers: { Connection: "close" } }
  );
}

function readEnvInt(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

const rateLimitConfig: RateLimitConfig = {
  limit: readEnvInt("RATE_LIMIT_MAX", RATE_LIMIT_MAX),
  windowMs: readEnvInt("RATE_LIMIT_WINDOW_MS", RATE_LIMIT_WINDOW_MS),
};

function readTrustProxyHops(): number {
  const value = Number(process.env.TRUST_PROXY_HOPS);
  return Number.isSafeInteger(value) && value >= 1 ? value : 1;
}

function firstHeaderValue(value: string | null): string | null {
  const first = value?.split(",")[0]?.trim();
  return first || null;
}

function forwardedHeaderValue(value: string | null, hops: number): string | null {
  if (!value) return null;
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const index = entries.length - hops;
  return index >= 0 ? entries[index] : null;
}

// Vercel overwrites x-forwarded-for, x-real-ip, and x-vercel-forwarded-for with
// the client IP, so those headers are trusted automatically on Vercel. On other
// deployments, trust X-Forwarded-For only when TRUST_PROXY is explicitly enabled
// behind a proxy that appends the client address. TRUST_PROXY_HOPS controls how
// many trusted proxy hops are counted from the right of X-Forwarded-For.
function getClientKey(request: Request): string | null {
  const onVercel = process.env.VERCEL === "1";
  const explicitlyTrusted = /^(1|true|yes)$/i.test(
    process.env.TRUST_PROXY?.trim() ?? ""
  );

  if (onVercel) {
    const vercelForwarded = normalizeClientIp(
      firstHeaderValue(request.headers.get("x-vercel-forwarded-for")) ?? ""
    );
    if (vercelForwarded) return vercelForwarded;

    const forwarded = normalizeClientIp(
      firstHeaderValue(request.headers.get("x-forwarded-for")) ?? ""
    );
    if (forwarded) return forwarded;
  } else if (explicitlyTrusted) {
    const forwarded = normalizeClientIp(
      forwardedHeaderValue(
        request.headers.get("x-forwarded-for"),
        readTrustProxyHops()
      ) ?? ""
    );
    if (forwarded) return forwarded;
  }

  if (onVercel) {
    const realIp = normalizeClientIp(
      request.headers.get("x-real-ip")?.trim() ?? ""
    );
    if (realIp) return realIp;
  }

  // Do not silently put every unidentified production client into one shared
  // bucket, since one caller could exhaust it for everyone. Non-production runs
  // keep the shared fallback for local development and tests.
  return process.env.NODE_ENV === "production" ? null : "global";
}

function parseIpv6Groups(value: string): number[] | null {
  const address = value.split("%")[0];
  const sections = address.split("::");
  if (sections.length > 2) return null;

  const parseSection = (section: string): number[] | null => {
    if (!section) return [];

    const groups: number[] = [];
    const parts = section.split(":");
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (part.includes(".")) {
        if (index !== parts.length - 1 || isIP(part) !== 4) return null;
        const octets = part.split(".").map(Number);
        groups.push(
          (octets[0] << 8) | octets[1],
          (octets[2] << 8) | octets[3]
        );
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };

  const left = parseSection(sections[0]);
  if (!left) return null;

  if (sections.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSection(sections[1]);
  if (!right) return null;

  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function normalizeClientIp(value: string): string | null {
  const candidate = value.trim();
  const family = isIP(candidate);
  if (family === 4) return candidate;
  if (family !== 6) return null;

  const groups = parseIpv6Groups(candidate);
  if (!groups) return null;

  const isIpv4Mapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  if (isIpv4Mapped) {
    return [
      groups[6] >> 8,
      groups[6] & 0xff,
      groups[7] >> 8,
      groups[7] & 0xff,
    ].join(".");
  }

  // Key IPv6 clients by their /64 prefix so a client cannot bypass the limit by
  // rotating addresses within its normal allocation.
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseAttachmentIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim() && !ids.includes(entry)) {
      ids.push(entry);
    }
  }
  return ids;
}

interface ParsedMessage {
  role: MessageRole;
  content: string;
  attachmentIds: string[];
}

type MessagesResult =
  | { ok: true; messages: ParsedMessage[] }
  | { ok: false; status: number; message: string };

function parseMessages(payload: unknown): MessagesResult {
  if (!isRecord(payload)) {
    return { ok: false, status: 400, message: "Invalid request body." };
  }

  const rawMessages = payload.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return { ok: false, status: 400, message: "At least one message is required." };
  }
  if (rawMessages.length > MAX_MESSAGES) {
    return { ok: false, status: 413, message: "Too many messages in this request." };
  }

  const messages: ParsedMessage[] = [];
  let totalChars = 0;

  for (const raw of rawMessages) {
    if (!isRecord(raw)) {
      return { ok: false, status: 400, message: "Invalid message format." };
    }

    const { role, content } = raw;
    if (role !== "user" && role !== "assistant") {
      return { ok: false, status: 400, message: "Invalid message role." };
    }
    if (typeof content !== "string") {
      return { ok: false, status: 400, message: "Invalid message content." };
    }

    // Attachments are only meaningful on user turns.
    const attachmentIds =
      role === "user" ? parseAttachmentIds(raw.attachmentIds) : [];
    const trimmed = content.trim();

    if (!trimmed && attachmentIds.length === 0) {
      return { ok: false, status: 400, message: "Message content cannot be empty." };
    }
    if (trimmed.length > MAX_MESSAGE_CHARS) {
      return { ok: false, status: 413, message: "A message is too long." };
    }

    totalChars += trimmed.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      return { ok: false, status: 413, message: "The conversation is too large." };
    }

    messages.push({ role, content: trimmed, attachmentIds });
  }

  return { ok: true, messages };
}

export async function POST(request: Request): Promise<Response> {
  const tReq0 = Date.now();
  const reqId = "api" + Math.random().toString(36).slice(2,8);
  const clientKey = getClientKey(request);
  if (!clientKey) {
    console.error("[public-chat] unable to determine a trusted client IP");
    return rateLimitUnavailableResponse();
  }

  let rate: RateLimitResult;
  try {
    rate = await checkPublicChatRateLimit(clientKey, rateLimitConfig);
  } catch {
    console.error("[public-chat] shared rate limiter unavailable");
    return rateLimitUnavailableResponse();
  }

  if (!rate.allowed) {
    return Response.json(
      { error: "Too many requests. Please wait a moment and try again." },
      {
        status: 429,
        headers: { "Retry-After": String(rate.retryAfterSeconds) },
      }
    );
  }

  // Reject an oversized body early when the header declares one.
  if (
    declaredBodyTooLarge(request.headers.get("content-length"), MAX_BODY_BYTES)
  ) {
    return oversizedResponse();
  }

  // Read the body ourselves, enforcing the limit even without Content-Length.
  const body = await readBodyWithLimit(request.body, MAX_BODY_BYTES);
  if (!body.ok) {
    if (body.reason === "too-large") {
      return oversizedResponse();
    }
    return errorResponse(400, "Invalid request body.");
  }

  const contentType = request.headers.get("content-type") ?? "";
  const lowerContentType = contentType.toLowerCase();

  let payload: unknown;
  let files = new Map<string, RawFile>();

  if (lowerContentType.includes("multipart/form-data")) {
    const parsed = await parseMultipartBody(body.bytes, contentType);
    if (!parsed.ok) {
      return errorResponse(parsed.status, parsed.message);
    }
    payload = parsed.payload;
    files = parsed.files;
  } else if (lowerContentType.includes("application/json")) {
    try {
      payload = JSON.parse(new TextDecoder().decode(body.bytes));
    } catch {
      return errorResponse(400, "Invalid request body.");
    }
  } else {
    return errorResponse(415, "Unsupported content type.");
  }

  const messageResult = parseMessages(payload);
  if (!messageResult.ok) {
    return errorResponse(messageResult.status, messageResult.message);
  }
  const messages = messageResult.messages;

  const lastMessage = messages[messages.length - 1];
  if (lastMessage.role !== "user") {
    return errorResponse(400, "The last message must be from the user.");
  }

  // Resolve the referenced files, preserving first-seen order.
  const referencedIds: string[] = [];
  for (const message of messages) {
    for (const id of message.attachmentIds) {
      if (!referencedIds.includes(id)) referencedIds.push(id);
    }
  }

  if (referencedIds.length > MAX_ATTACHMENTS) {
    return errorResponse(413, "Too many attachments in this request.");
  }
  if (referencedIds.length > 0 && files.size === 0) {
    return errorResponse(400, "The attached files are missing from the request.");
  }

  let totalBytes = 0;
  const prepared = new Map<string, PreparedFile>();
  for (const id of referencedIds) {
    const raw = files.get(id);
    if (!raw) {
      return errorResponse(400, "An attached file is missing from the request.");
    }

    totalBytes += raw.bytes.length;
    if (totalBytes > MAX_TOTAL_FILE_BYTES) {
      return errorResponse(413, "The attached files are too large.");
    }

    const result = prepareFile({
      id,
      name: raw.name,
      declaredMime: raw.type,
      bytes: raw.bytes,
    });
    if (!result.ok) {
      return errorResponse(result.status, result.message);
    }
    prepared.set(id, result.file);
  }

  const groqMessages: GroqRequestMessage[] = messages.map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.attachmentIds.length > 0
      ? {
          files: message.attachmentIds
            .map((id) => prepared.get(id))
            .filter((file): file is PreparedFile => file !== undefined),
        }
      : {}),
  }));

  const tPrep = Date.now();
  try {
    const totalCharsApi = messages.reduce((n,m)=>n + (m.content?.trim().length||0), 0);
    console.log(JSON.stringify({level:"info",reqId,phase:"api.prep",durMs:tPrep - tReq0,ctx:{msgCount:messages.length,totalChars:totalCharsApi,attachCount:referencedIds.length,totalAttachBytes:totalBytes}}));
  } catch {}

  // Grounded retrieval runs only for questions about Marque Technologies, its
  // services, or Marque Contact. General technical and attachment questions
  // keep working exactly as before, without the company documents.
  const query = lastMessage.content;
  const companyQuestion = isCompanyQuestion(query);
  let passages: GroundingPassage[] = [];
  let referenceMaterial: string | undefined;
  let groundingInstruction: string | undefined;

  try {
    if (companyQuestion) {
      const retrieval = await retrieveKnowledge(query);
      passages = retrieval.passages;
      if (passages.length > 0) {
        referenceMaterial = buildReferenceMaterial(passages);
        groundingInstruction = GROUNDING_INSTRUCTION;
      } else {
        groundingInstruction = NO_EVIDENCE_INSTRUCTION;
      }
      // Counts only: neither the question nor the passages are logged.
      try { console.log(JSON.stringify({level:"info",reqId,phase:"api.retrieval",passageCount:passages.length,docCount:retrieval.documentIds.length})); } catch {}
    }

    const reply = await generateAssistantReply(groqMessages, request.signal, {
      referenceMaterial,
      groundingInstruction,
    });
    const grounded = buildGroundedAnswer(reply, passages, query, companyQuestion);
    try { console.log(JSON.stringify({level:"info",reqId,phase:"api.total.ok",totalMs:Date.now()-tReq0})); } catch {}
    return Response.json({
      message: {
        role: "assistant",
        content: grounded.content,
        ...(grounded.sources.length > 0 ? { sources: grounded.sources } : {}),
        ...(grounded.insufficientEvidence
          ? { insufficientEvidence: true }
          : {}),
      },
    });
  } catch (error) {
    try { console.log(JSON.stringify({level:"error",reqId,phase:"api.total.fail",totalMs:Date.now()-tReq0})); } catch {}
    if (error instanceof GroqAttachmentError) {
      console.error("[api/chat] attachment error:", error.message);
      return errorResponse(400, error.message);
    }
    if (error instanceof GroqConfigError) {
      console.error("[api/chat] configuration error:", error.message);
      return errorResponse(500, "The chat service is not configured.");
    }
    if (error instanceof GroqTimeoutError) {
      console.error("[api/chat] timeout:", error.message);
      return errorResponse(
        504,
        "The assistant took too long to respond. Please try again."
      );
    }
    if (error instanceof GroqProviderError) {
      console.error("[api/chat] provider error:", error.message);
      return errorResponse(
        502,
        "The assistant is unavailable right now. Please try again."
      );
    }
    console.error(
      "[api/chat] unexpected error:",
      error instanceof Error ? error.message : "unknown error"
    );
    return errorResponse(500, "Something went wrong. Please try again.");
  }
}