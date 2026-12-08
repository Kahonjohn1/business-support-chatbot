import "server-only";

import { createHmac } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";

export interface RateLimitConfig {
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

interface RateLimitRpcResponse {
  data: unknown;
  error: unknown;
}

export type RateLimitRpcCall = (
  keyHash: string,
  config: RateLimitConfig
) => Promise<RateLimitRpcResponse>;

export class SharedRateLimitUnavailableError extends Error {
  constructor() {
    super("Shared rate limiter unavailable");
    this.name = "SharedRateLimitUnavailableError";
  }
}

const HMAC_SECRET_ENV = "PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET";
const RATE_LIMIT_RPC_TIMEOUT_MS = 2_000;
export const CLEANUP_RPC_TIMEOUT_MS = 4_000;

export function hashRateLimitKey(clientKey: string, secret: string): string {
  if (!clientKey || clientKey.length > 256 || Buffer.byteLength(secret, "utf8") < 32) {
    throw new SharedRateLimitUnavailableError();
  }

  return createHmac("sha256", secret)
    .update("public-chat-rate-limit\0")
    .update(clientKey)
    .digest("hex");
}

function parseRateLimitResponse(data: unknown, limit: number): RateLimitResult {
  if (!Array.isArray(data) || data.length !== 1) {
    throw new SharedRateLimitUnavailableError();
  }

  const row: unknown = data[0];
  if (typeof row !== "object" || row === null) {
    throw new SharedRateLimitUnavailableError();
  }

  const result = row as Record<string, unknown>;
  const allowed = result.allowed;
  const remaining = result.remaining;
  const retryAfterSeconds = result.retry_after_seconds;

  if (
    typeof allowed !== "boolean" ||
    typeof remaining !== "number" ||
    !Number.isSafeInteger(remaining) ||
    remaining < 0 ||
    remaining > limit ||
    typeof retryAfterSeconds !== "number" ||
    !Number.isSafeInteger(retryAfterSeconds) ||
    (allowed && retryAfterSeconds !== 0) ||
    (!allowed && (remaining !== 0 || retryAfterSeconds < 1))
  ) {
    throw new SharedRateLimitUnavailableError();
  }

  return { allowed, remaining, retryAfterSeconds };
}

export async function checkRateLimitWithRpc(
  clientKey: string,
  config: RateLimitConfig,
  secret: string,
  callRpc: RateLimitRpcCall
): Promise<RateLimitResult> {
  if (
    !Number.isSafeInteger(config.limit) ||
    config.limit < 1 ||
    config.limit > 10_000 ||
    !Number.isSafeInteger(config.windowMs) ||
    config.windowMs < 1 ||
    config.windowMs > 86_400_000
  ) {
    throw new SharedRateLimitUnavailableError();
  }

  const keyHash = hashRateLimitKey(clientKey, secret);
  let response: RateLimitRpcResponse;
  try {
    response = await callRpc(keyHash, config);
  } catch {
    throw new SharedRateLimitUnavailableError();
  }

  if (response.error !== null) {
    throw new SharedRateLimitUnavailableError();
  }

  return parseRateLimitResponse(response.data, config.limit);
}

export async function checkPublicChatRateLimit(
  clientKey: string,
  config: RateLimitConfig
): Promise<RateLimitResult> {
  const secret = process.env[HMAC_SECRET_ENV]?.trim();
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new SharedRateLimitUnavailableError();
  }

  try {
    const client = createAdminClient();
    return await checkRateLimitWithRpc(
      clientKey,
      config,
      secret,
      async (keyHash, rateLimitConfig) => {
        const { data, error } = await client
          .rpc("consume_public_chat_rate_limit", {
            p_client_key_hash: keyHash,
            p_limit: rateLimitConfig.limit,
            p_window_ms: rateLimitConfig.windowMs,
          })
          .abortSignal(AbortSignal.timeout(RATE_LIMIT_RPC_TIMEOUT_MS));
        return { data, error };
      }
    );
  } catch {
    throw new SharedRateLimitUnavailableError();
  }
}

export async function cleanupPublicChatRateLimitBuckets(
  batchSize: number
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5_000) {
    throw new SharedRateLimitUnavailableError();
  }

  try {
    const client = createAdminClient();
    const { data, error } = await client
      .rpc("cleanup_public_chat_rate_limit_buckets", {
        p_batch_size: batchSize,
      })
      .abortSignal(AbortSignal.timeout(CLEANUP_RPC_TIMEOUT_MS));

    if (
      error !== null ||
      typeof data !== "number" ||
      !Number.isSafeInteger(data) ||
      data < 0 ||
      data > batchSize
    ) {
      throw new SharedRateLimitUnavailableError();
    }

    return data;
  } catch {
    throw new SharedRateLimitUnavailableError();
  }
}
