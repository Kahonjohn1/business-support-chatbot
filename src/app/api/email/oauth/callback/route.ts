import { NextResponse, type NextRequest } from "next/server";
import { hasActiveCompanyMembership } from "@/lib/email/accounts";
import { getEmailProviderConfig, isEmailProviderConfigured } from "@/lib/email/config";
import { consumeEmailOAuthState, storeConnectedEmailAccount } from "@/lib/email/oauth";
import { EMAIL_PROVIDER_ADAPTERS } from "@/lib/email/providers";
import { hasPermission } from "@/lib/employee/roles";
import { getEmployeeSession } from "@/lib/employee/session";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

function redirectToStatus(
  request: NextRequest,
  path: string,
  status: string
): NextResponse {
  const url = new URL(path, request.url);
  url.searchParams.set("email", status);
  return NextResponse.redirect(url);
}

function isValidCallbackValue(value: string | null, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(value);
}

export async function GET(request: NextRequest) {
  const session = await getEmployeeSession();
  if (!session) return redirectToStatus(request, "/settings", "authentication_required");
  if (!hasPermission(session.user.role, "emails:send")) {
    return redirectToStatus(request, "/settings", "authorization_required");
  }

  const params = request.nextUrl.searchParams;
  const state = params.get("state");
  const code = params.get("code");
  if (params.get("error") || !isValidCallbackValue(state, 256) || !isValidCallbackValue(code, 4096)) {
    return redirectToStatus(request, "/settings", "connection_cancelled");
  }

  const admin = createAdminClient();
  const stateRecord = await consumeEmailOAuthState(admin, state);
  if (!stateRecord || stateRecord.userId !== session.user.id) {
    return redirectToStatus(request, "/settings", "invalid_state");
  }

  try {
    const supabase = await createClient();
    const activeMembership = await hasActiveCompanyMembership(
      supabase,
      session.user.id,
      stateRecord.companyId
    );
    if (!activeMembership) {
      return redirectToStatus(request, stateRecord.redirectTo, "authorization_required");
    }
    if (!isEmailProviderConfigured(stateRecord.provider)) {
      return redirectToStatus(request, stateRecord.redirectTo, "connection_failed");
    }

    const config = getEmailProviderConfig(stateRecord.provider);
    const adapter = EMAIL_PROVIDER_ADAPTERS[stateRecord.provider];
    const tokens = await adapter.exchangeCode({
      config,
      code,
      codeVerifier: stateRecord.codeVerifier,
    });
    const identity = await adapter.fetchIdentity({ accessToken: tokens.accessToken }, config);
    await storeConnectedEmailAccount(admin, {
      companyId: stateRecord.companyId,
      userId: session.user.id,
      provider: stateRecord.provider,
      providerAccountId: identity.providerAccountId,
      emailAddress: identity.email,
      displayName: identity.displayName,
      scope: "personal",
      tokens,
    });
    return redirectToStatus(request, stateRecord.redirectTo, "connected");
  } catch {
    return redirectToStatus(request, "/settings", "connection_failed");
  }
}
