import { NextResponse, type NextRequest } from "next/server";
import { getActiveCompanyId } from "@/lib/email/accounts";
import { getEmailProviderConfig, isEmailProviderConfigured } from "@/lib/email/config";
import { createEmailOAuthState, safeEmailOAuthRedirectPath } from "@/lib/email/oauth";
import { EMAIL_PROVIDER_ADAPTERS, isConfiguredEmailProvider } from "@/lib/email/providers";
import { hasPermission } from "@/lib/employee/roles";
import { getEmployeeSession } from "@/lib/employee/session";
import { isSameOriginRequest } from "@/lib/http/origin";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

interface StartPayload {
  provider?: unknown;
  redirectTo?: unknown;
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }

  const session = await getEmployeeSession();
  if (!session || !hasPermission(session.user.role, "emails:send")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let payload: StartPayload;
  try {
    payload = (await request.json()) as StartPayload;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (typeof payload.provider !== "string" || !isConfiguredEmailProvider(payload.provider)) {
    return NextResponse.json({ error: "Unsupported email provider" }, { status: 400 });
  }
  if (!isEmailProviderConfigured(payload.provider)) {
    return NextResponse.json({ error: "This email provider is not configured" }, { status: 400 });
  }

  const supabase = await createClient();
  const companyId = await getActiveCompanyId(supabase, session.user.id);
  if (!companyId) {
    return NextResponse.json({ error: "Active company membership is required" }, { status: 403 });
  }

  const config = getEmailProviderConfig(payload.provider);
  const oauthState = await createEmailOAuthState(createAdminClient(), {
    companyId,
    userId: session.user.id,
    provider: payload.provider,
    redirectTo: safeEmailOAuthRedirectPath(payload.redirectTo),
  });
  const authorizationUrl = EMAIL_PROVIDER_ADAPTERS[payload.provider].authorizationUrl({
    config,
    state: oauthState.state,
    codeChallenge: oauthState.codeChallenge,
  });

  return NextResponse.json({ authorizationUrl });
}
