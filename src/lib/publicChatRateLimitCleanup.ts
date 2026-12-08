import "server-only";

import { isApprovalExpiryCronAuthorized } from "@/lib/employee/approvalExpiryCron";
import {
  CLEANUP_RPC_TIMEOUT_MS,
  cleanupPublicChatRateLimitBuckets,
} from "@/lib/rateLimit";

const CLEANUP_BATCH_SIZE = 5_000;
const MAX_CLEANUP_BATCHES = 50;
const CLEANUP_TIME_BUDGET_MS = 8_000;

export interface PublicChatRateLimitCleanupResult {
  status: number;
  body: {
    ok: boolean;
    deleted?: number;
    moreMayRemain?: boolean;
    error?: string;
  };
}

export interface PublicChatRateLimitCleanupDependencies {
  cronSecret?: string;
  cleanup?: (batchSize: number) => Promise<number>;
  logError?: (stage: string) => void;
  now?: () => number;
  timeBudgetMs?: number;
}

export async function runPublicChatRateLimitCleanup(
  request: Request,
  dependencies: PublicChatRateLimitCleanupDependencies = {}
): Promise<PublicChatRateLimitCleanupResult> {
  const cronSecret = dependencies.cronSecret ?? process.env.CRON_SECRET;
  if (!cronSecret || cronSecret.trim().length === 0) {
    return {
      status: 503,
      body: { ok: false, error: "Cron authentication is not configured" },
    };
  }

  if (!isApprovalExpiryCronAuthorized(request, cronSecret)) {
    return { status: 401, body: { ok: false, error: "Unauthorized" } };
  }

  const cleanup = dependencies.cleanup ?? cleanupPublicChatRateLimitBuckets;
  const logError = dependencies.logError ?? ((stage) => {
    console.error(`[public-chat-rate-limit-cleanup] ${stage}`);
  });
  const now = dependencies.now ?? Date.now;
  const configuredTimeBudget = dependencies.timeBudgetMs ?? CLEANUP_TIME_BUDGET_MS;
  const timeBudgetMs =
    Number.isFinite(configuredTimeBudget) && configuredTimeBudget >= 0
      ? configuredTimeBudget
      : CLEANUP_TIME_BUDGET_MS;
  const deadline = now() + timeBudgetMs;

  try {
    let deleted = 0;
    for (let batch = 0; batch < MAX_CLEANUP_BATCHES; batch += 1) {
      if (now() + CLEANUP_RPC_TIMEOUT_MS > deadline) {
        return { status: 200, body: { ok: true, deleted, moreMayRemain: true } };
      }

      const count = await cleanup(CLEANUP_BATCH_SIZE);
      if (!Number.isSafeInteger(count) || count < 0 || count > CLEANUP_BATCH_SIZE) {
        logError("invalid_rpc_response");
        return {
          status: 502,
          body: { ok: false, error: "Rate-limit cleanup failed" },
        };
      }

      deleted += count;
      if (count < CLEANUP_BATCH_SIZE) {
        return { status: 200, body: { ok: true, deleted, moreMayRemain: false } };
      }
    }

    return { status: 200, body: { ok: true, deleted, moreMayRemain: true } };
  } catch {
    logError("rpc_failed");
    return {
      status: 503,
      body: { ok: false, error: "Rate-limit cleanup is unavailable" },
    };
  }
}
