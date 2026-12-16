import { NextResponse } from "next/server";
import { getActiveCompanyId } from "@/lib/email/accounts";
import { getEmployeeSession } from "@/lib/employee/session";
import { listMyDrafts, readDraftListErrorDiagnostics } from "@/lib/employee/myDrafts";
import { createClient } from "@/lib/supabase/server";

function errorResponse(status: number, error: string): Response {
  return NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET() {
  const session = await getEmployeeSession();
  if (!session) {
    return errorResponse(401, "Employee authentication is required.");
  }

  try {
    const supabase = await createClient();
    const companyId = await getActiveCompanyId(supabase, session.user.id);
    if (!companyId) {
      return errorResponse(403, "Active company membership is required.");
    }

    const drafts = await listMyDrafts(supabase, session.user.id, companyId);
    return NextResponse.json(drafts, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const diagnostics = readDraftListErrorDiagnostics(error);
    console.error("[employee_drafts] list failed", diagnostics);
    return errorResponse(502, "Drafts are temporarily unavailable.");
  }
}
