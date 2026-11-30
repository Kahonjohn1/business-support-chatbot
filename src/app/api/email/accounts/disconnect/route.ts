import { NextResponse, type NextRequest } from "next/server";
import { getActiveCompanyId } from "@/lib/email/accounts";
import { revokeEmailAccountAuthorization } from "@/lib/email/revocation";
import { hasPermission } from "@/lib/employee/roles";
import { getEmployeeSession } from "@/lib/employee/session";
import { isSameOriginRequest } from "@/lib/http/origin";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

interface DisconnectPayload {
  accountId?: unknown;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }
  const session = await getEmployeeSession();
  if (!session || !hasPermission(session.user.role, "emails:send")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let payload: DisconnectPayload;
  try {
    payload = (await request.json()) as DisconnectPayload;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (!isUuid(payload.accountId)) {
    return NextResponse.json({ error: "Invalid account" }, { status: 400 });
  }

  const supabase = await createClient();
  const companyId = await getActiveCompanyId(supabase, session.user.id);
  if (!companyId) {
    return NextResponse.json({ error: "Active company membership is required" }, { status: 403 });
  }

  const result = await revokeEmailAccountAuthorization(
    supabase,
    createAdminClient(),
    { userId: session.user.id, companyId, accountId: payload.accountId }
  );
  if (!result.ok) {
    return NextResponse.json(
      { error: result.message, providerRevocation: result.providerRevocation },
      { status: result.status }
    );
  }

  return NextResponse.json({
    ok: true,
    providerRevocation: result.providerRevocation,
    manualRevocationRequired: result.manualRevocationRequired ?? false,
  });
}
