import { NextResponse, type NextRequest } from "next/server";
import {
  getActiveCompanyId,
  getAuthorizedEmailAccount,
} from "@/lib/email/accounts";
import { hasPermission } from "@/lib/employee/roles";
import { getEmployeeSession } from "@/lib/employee/session";
import { isSameOriginRequest } from "@/lib/http/origin";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

interface SelectPayload {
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

  let payload: SelectPayload;
  try {
    payload = (await request.json()) as SelectPayload;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (!isUuid(payload.accountId)) {
    return NextResponse.json({ error: "Invalid account" }, { status: 400 });
  }

  const supabase = await createClient();
  const admin = createAdminClient();
  const companyId = await getActiveCompanyId(supabase, session.user.id);
  if (!companyId) {
    return NextResponse.json({ error: "Active company membership is required" }, { status: 403 });
  }
  const account = await getAuthorizedEmailAccount(admin, session.user.id, companyId, payload.accountId);
  if (!account) {
    return NextResponse.json({ error: "Email account not found" }, { status: 404 });
  }

  const result = await admin.from("email_account_selections").upsert({
    company_id: companyId,
    user_id: session.user.id,
    account_id: account.id,
    updated_at: new Date().toISOString(),
  });
  if (result.error) {
    return NextResponse.json({ error: "Selected email account could not be saved" }, { status: 502 });
  }

  return NextResponse.json({ ok: true, accountId: account.id });
}
