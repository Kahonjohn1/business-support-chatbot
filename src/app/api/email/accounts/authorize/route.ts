import { NextResponse, type NextRequest } from "next/server";
import { canManageEmailAccount, getActiveCompanyId } from "@/lib/email/accounts";
import { hasPermission } from "@/lib/employee/roles";
import { getEmployeeSession } from "@/lib/employee/session";
import { isSameOriginRequest } from "@/lib/http/origin";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

interface AuthorizePayload {
  accountId?: unknown;
  userId?: unknown;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }
  const session = await getEmployeeSession();
  if (!session || !hasPermission(session.user.role, "emails:share")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let payload: AuthorizePayload;
  try {
    payload = (await request.json()) as AuthorizePayload;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (!isUuid(payload.accountId) || !isUuid(payload.userId)) {
    return NextResponse.json({ error: "Invalid authorization details" }, { status: 400 });
  }

  const supabase = await createClient();
  const companyId = await getActiveCompanyId(supabase, session.user.id);
  if (!companyId) {
    return NextResponse.json({ error: "Active company membership is required" }, { status: 403 });
  }
  const canManage = await canManageEmailAccount(
    supabase,
    session.user.id,
    companyId,
    payload.accountId
  );
  if (!canManage) {
    return NextResponse.json({ error: "Only the mailbox owner or an authorised delegate can share it" }, { status: 403 });
  }

  const admin = createAdminClient();
  const membershipResult = await admin
    .from("company_memberships")
    .select("id")
    .eq("company_id", companyId)
    .eq("user_id", payload.userId)
    .eq("status", "active")
    .maybeSingle();
  if (membershipResult.error || !membershipResult.data?.id) {
    return NextResponse.json({ error: "The employee is not an active company member" }, { status: 400 });
  }

  const permissionResult = await admin.from("email_account_permissions").upsert({
    company_id: companyId,
    account_id: payload.accountId,
    user_id: payload.userId,
    created_by: session.user.id,
  });
  if (permissionResult.error) {
    return NextResponse.json({ error: "Mailbox access could not be granted" }, { status: 502 });
  }

  await supabase.rpc("record_audit_event", {
    p_company_id: companyId,
    p_action: "tool_execution",
    p_outcome: "permitted",
    p_tool_name: "send_email",
    p_operation: "authorize_shared_email_account",
    p_permission_allowed: true,
    p_required_permission: "emails:share",
    p_error_code: null,
    p_duration_ms: null,
    p_details: {
      accountId: payload.accountId,
      grantedTo: payload.userId,
      grantedBy: session.user.id,
    },
  });

  return NextResponse.json({ ok: true });
}
