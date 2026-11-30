import { NextResponse, type NextRequest } from "next/server";
import { executeApprovedTaskStatusChange, type ApprovalExecutionRow } from "@/lib/employee/approvalExecution";
import { companyRoleForEmployeeRole } from "@/lib/employee/companyInvitations";
import { hasPermission } from "@/lib/employee/roles";
import { getEmployeeSession } from "@/lib/employee/session";
import { emailExecutionDecisionMessage, executeApprovedEmailSend } from "@/lib/email/execution";
import { isSameOriginRequest } from "@/lib/http/origin";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

type Decision = "approved" | "rejected";

interface DecisionPayload {
  approvalId?: unknown;
  decision?: unknown;
}

interface DecisionRpcResult {
  status: "decided" | "already_decided" | "conflict" | string;
  decision: Decision | string;
  approval?: ApprovalExecutionRow | null;
  auditEventId?: string | null;
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value
    )
  );
}

function isDecision(value: unknown): value is Decision {
  return value === "approved" || value === "rejected";
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    return NextResponse.json({ error: "Invalid request origin" }, { status: 403 });
  }

  const session = await getEmployeeSession();
  if (!session || !hasPermission(session.user.role, "approvals:review")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let payload: DecisionPayload;
  try {
    payload = (await request.json()) as DecisionPayload;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  if (!isUuid(payload.approvalId) || !isDecision(payload.decision)) {
    return NextResponse.json({ error: "Invalid decision details" }, { status: 400 });
  }

  const supabase = await createClient();
  const companyLookup = await supabase.rpc("approval_company_id_for_reviewer", {
    p_approval_id: payload.approvalId,
  });
  if (!isUuid(companyLookup.data)) {
    return NextResponse.json(
      { error: "Approval review requires active membership in the requester's company" },
      { status: 403 }
    );
  }
  const approvalCompanyId = companyLookup.data;
  const approverCompanyRole = companyRoleForEmployeeRole(session.user.role);

  const decision = await supabase.rpc("decide_company_approval", {
    p_approval_id: payload.approvalId,
    p_decision: payload.decision,
    p_details: {
      approvalRef: payload.approvalId,
      approverUserId: session.user.id,
      approverEmployeeRole: session.user.role,
      approverCompanyRole,
      decision: payload.decision,
      permissionRequired: "approvals:review",
      permissionAllowed: true,
    },
  });

  if (decision.error) {
    const message = decision.error.message.toLowerCase();
    if (message.includes("self approval") || message.includes("requester cannot")) {
      return NextResponse.json({ error: "You cannot approve your own request" }, { status: 403 });
    }
    if (message.includes("expired")) {
      return NextResponse.json({ error: "Approval request has expired" }, { status: 409 });
    }
    if (message.includes("not found")) {
      return NextResponse.json({ error: "Approval request not found" }, { status: 404 });
    }
    if (message.includes("role") || message.includes("permission") || message.includes("review")) {
      return NextResponse.json({ error: "Approval review permission required" }, { status: 403 });
    }
    return NextResponse.json({ error: "Approval decision could not be recorded" }, { status: 502 });
  }

  const decisionResult = decision.data as DecisionRpcResult | null;
  const approval = decisionResult?.approval ?? null;
  if (
    !decisionResult ||
    !["decided", "already_decided"].includes(decisionResult.status) ||
    decisionResult.decision !== payload.decision ||
    !approval?.id ||
    approval.status !== payload.decision
  ) {
    return NextResponse.json({ error: "Approval request is no longer pending" }, { status: 409 });
  }

  const context = {
    userId: session.user.id,
    role: session.user.role,
    companyId: approvalCompanyId,
    companyRole: approverCompanyRole,
  };

  const response: Record<string, unknown> = {
    ok: true,
    message:
      decisionResult.status === "already_decided"
        ? `Approval was already ${payload.decision}.`
        : `Approval ${payload.decision}.`,
    replayed: decisionResult.status === "already_decided",
    auditEventId: decisionResult.auditEventId ?? null,
  };

  if (decisionResult.status === "already_decided") {
    return NextResponse.json(response);
  }

  if (payload.decision === "approved") {
    if (approval.tool_name === "send_email") {
      const execution = await executeApprovedEmailSend(supabase, createAdminClient(), context, {
        ...approval,
        status: "approved",
      });
      response.execution = execution;
      response.message = emailExecutionDecisionMessage(execution);
    } else {
      const execution = await executeApprovedTaskStatusChange(supabase, context, {
        ...approval,
        status: "approved",
      });
      response.execution = execution;
      response.message = execution.ok && execution.executed
        ? "Approval approved and the status change was applied."
        : execution.ok && execution.skipped
          ? `Approval approved. ${execution.message}`
          : "Approval approved, but the status change was not applied.";
    }
  }

  return NextResponse.json(response);
}
