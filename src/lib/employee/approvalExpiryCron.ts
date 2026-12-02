import { createHash, timingSafeEqual } from "node:crypto";
import { isSupabaseConfigurationError } from "@/lib/supabase/env";
import { MARQUE_TECHNOLOGIES_COMPANY_ID } from "./companyInvitations.ts";
import { redactForServerLog } from "./invitationOnboarding.ts";

export const APPROVAL_EXPIRY_CRON_PATH = "/api/cron/approval-expiry";
export const APPROVAL_EXPIRY_BATCH_LIMIT = 100;

export interface ApprovalExpirySweepParams {
  companyId: string;
  limit: number;
}

interface ApprovalExpirySweepResponse {
  data: unknown;
  error: { message?: string } | null;
}

type ApprovalExpirySweep = (
  params: ApprovalExpirySweepParams
) => PromiseLike<ApprovalExpirySweepResponse>;

export interface ApprovalExpiryCronDependencies {
  cronSecret?: string;
  expire?: ApprovalExpirySweep;
  companyId?: string;
  limit?: number;
  logError?: (stage: string, error: unknown) => void;
}

export interface ApprovalExpiryCronResult {
  status: number;
  body: {
    ok: boolean;
    count?: number;
    error?: string;
  };
}

function secureEquals(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left).digest();
  const rightDigest = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

export function isApprovalExpiryCronAuthorized(
  request: Request,
  secret: string | undefined
): boolean {
  if (!secret || secret.trim().length === 0) {
    return false;
  }

  const authorization = request.headers.get("authorization");
  if (!authorization) {
    return false;
  }

  return secureEquals(authorization, `Bearer ${secret}`);
}

async function expireWithAdminClient({
  companyId,
  limit,
}: ApprovalExpirySweepParams): Promise<ApprovalExpirySweepResponse> {
  const { createAdminClient } = await import("@/lib/supabase/admin");
  const { data, error } = await createAdminClient().rpc("expire_due_approvals", {
    p_company_id: companyId,
    p_limit: limit,
  });

  return { data, error };
}

function parseSweepResult(
  data: unknown,
  expectedCompanyId: string
): { count: number } | null {
  if (typeof data !== "object" || data === null) {
    return null;
  }

  const result = data as Record<string, unknown>;
  if (
    result.status !== "expired" ||
    result.companyId !== expectedCompanyId ||
    typeof result.count !== "number" ||
    !Number.isSafeInteger(result.count) ||
    result.count < 0
  ) {
    return null;
  }

  return { count: result.count };
}

function defaultLogError(stage: string, error: unknown): void {
  console.error(`[approval-expiry] ${stage}: ${redactForServerLog(error)}`);
}

export async function runApprovalExpiryCron(
  request: Request,
  dependencies: ApprovalExpiryCronDependencies = {}
): Promise<ApprovalExpiryCronResult> {
  const cronSecret = dependencies.cronSecret ?? process.env.CRON_SECRET;

  if (!cronSecret || cronSecret.trim().length === 0) {
    return {
      status: 503,
      body: { ok: false, error: "Cron authentication is not configured" },
    };
  }

  if (!isApprovalExpiryCronAuthorized(request, cronSecret)) {
    return {
      status: 401,
      body: { ok: false, error: "Unauthorized" },
    };
  }

  const companyId = dependencies.companyId ?? MARQUE_TECHNOLOGIES_COMPANY_ID;
  const limit = dependencies.limit ?? APPROVAL_EXPIRY_BATCH_LIMIT;
  const expire = dependencies.expire ?? expireWithAdminClient;
  const logError = dependencies.logError ?? defaultLogError;

  try {
    const { data, error } = await expire({ companyId, limit });

    if (error) {
      logError("rpc", error);
      return {
        status: 500,
        body: { ok: false, error: "Approval expiry sweep failed" },
      };
    }

    const result = parseSweepResult(data, companyId);
    if (!result) {
      logError("invalid_response", new Error("Unexpected expire_due_approvals response"));
      return {
        status: 502,
        body: { ok: false, error: "Approval expiry sweep failed" },
      };
    }

    return {
      status: 200,
      body: { ok: true, count: result.count },
    };
  } catch (error) {
    logError("sweep", error);
    return {
      status: isSupabaseConfigurationError(error) ? 503 : 500,
      body: { ok: false, error: "Approval expiry sweep failed" },
    };
  }
}
