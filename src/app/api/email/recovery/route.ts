import { NextResponse, type NextRequest } from "next/server";
import { hasPermission } from "@/lib/employee/roles";
import { getEmployeeSession } from "@/lib/employee/session";
import { getActiveCompanyId } from "@/lib/email/accounts";
import { recoverStuckEmailSends } from "@/lib/email/recovery";
import { isSameOriginRequest } from "@/lib/http/origin";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }

  const session = await getEmployeeSession();
  if (!session || !hasPermission(session.user.role, "approvals:review")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const supabase = await createClient();
  const companyId = await getActiveCompanyId(supabase, session.user.id);
  if (!companyId) {
    return NextResponse.json({ error: "Active company membership is required" }, { status: 403 });
  }

  const result = await recoverStuckEmailSends(supabase, createAdminClient(), {
    userId: session.user.id,
    companyId,
  });

  return NextResponse.json({ ok: true, results: result.results });
}
