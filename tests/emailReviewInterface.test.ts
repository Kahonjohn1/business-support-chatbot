import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { describeApprovalRequest, emailStatusPresentation } from "../src/lib/employee/approvalPresentation.ts";
import { buildEmailApprovalRequest } from "../src/lib/email/approval.ts";
import { assertToolExecutionAllowed, type AssistantToolContext } from "../src/lib/employee/assistantTools.ts";

const REQUESTER: AssistantToolContext = {
  userId: "55555555-5555-4555-8555-555555555555",
  role: "staff",
  companyId: "22222222-2222-4222-8222-222222222222",
  companyRole: "operator",
};

function emailPayload() {
  return buildEmailApprovalRequest(
    REQUESTER,
    {
      to: ["client@example.com", "finance@example.com"],
      cc: ["manager@example.com"],
      bcc: ["audit@example.com"],
      subject: "Quarterly rollup",
      body: "Hello team,\n\nThe rollup is attached.\n\n regards",
      reason: "Client follow-up",
    },
    {
      id: "77777777-7777-4777-8777-777777777777",
      provider: "gmail",
      emailAddress: "ops@marque.example.com",
    },
    { approvalRef: "appr_email_review", requestId: "request_email_review" }
  );
}

test("email approval payload produces a complete read-only reviewer preview", () => {
  const draft = emailPayload();
  const presentation = describeApprovalRequest({
    toolName: draft.tool_name,
    summary: draft.summary,
    rawArguments: draft.raw_arguments,
    details: draft.details,
  });

  assert.equal(presentation.requestType, "Email send");
  assert.deepEqual(presentation.emailPreview, {
    from: "ops@marque.example.com",
    to: ["client@example.com", "finance@example.com"],
    cc: ["manager@example.com"],
    bcc: ["audit@example.com"],
    subject: "Quarterly rollup",
    body: "Hello team,\n\nThe rollup is attached.\n\n regards",
    reason: "Client follow-up",
    accountId: "77777777-7777-4777-8777-777777777777",
    provider: "gmail",
    bodySha256: JSON.parse(draft.raw_arguments ?? "{}").bodySha256,
  });
  assert.equal(presentation.technicalPayload, null);
  assert.deepEqual(
    presentation.actionEntries.map((entry) => entry.label),
    ["From", "To", "CC", "BCC", "Subject", "Message", "Reason"]
  );
  const message = presentation.actionEntries.find((entry) => entry.label === "Message");
  assert.equal(message?.multiline, true);
  assert.equal(message?.value, "Hello team,\n\nThe rollup is attached.\n\n regards");
});

test("email status presentation distinguishes approval from confirmed delivery", () => {
  const statuses = ["pending", "approved", "executing", "executed", "rejected", "expired", "failed"] as const;
  const labels = statuses.map((status) => emailStatusPresentation(status, null).label);

  assert.equal(new Set(labels).size, statuses.length);
  assert.match(emailStatusPresentation("pending", null).label, /not sent/);
  assert.match(emailStatusPresentation("approved", null).label, /awaiting send/);
  assert.match(emailStatusPresentation("executed", null).label, /^Sent$/);
  assert.match(emailStatusPresentation("rejected", null).label, /not sent/);
  assert.match(emailStatusPresentation("expired", null).label, /not sent/);
  assert.match(emailStatusPresentation("failed", null).label, /Send failed/);

  const uncertain = emailStatusPresentation(
    "failed",
    JSON.stringify({ kind: "email_send", status: "uncertain", emailSendId: "send-1" })
  );
  assert.equal(uncertain.label, "Delivery unconfirmed");
  assert.doesNotMatch(uncertain.explanation, /^The approved email was sent/);
  assert.match(uncertain.explanation, /Do not assume delivery or retry blindly/);

  const acceptedButIncomplete = emailStatusPresentation(
    "approved",
    JSON.stringify({ kind: "email_send", status: "accepted", emailSendId: "send-1" })
  );
  assert.equal(acceptedButIncomplete.label, "Approved — provider accepted");
  assert.match(acceptedButIncomplete.explanation, /final completion could not be recorded/);
});

test("send_email remains approval-gated before execution", () => {
  const denied = assertToolExecutionAllowed(REQUESTER, "send_email", null);
  const executing = assertToolExecutionAllowed(REQUESTER, "send_email", "executing");
  const approved = assertToolExecutionAllowed(REQUESTER, "send_email", "approved");

  assert.equal(denied.ok, false);
  assert.match(denied.reason ?? "", /approved request/);
  assert.equal(executing.ok, false);
  assert.equal(approved.ok, true);
});

test("reviewer page uses the shared approval queue and permission gate", async () => {
  const page = await readFile(
    new URL("../src/app/(employee)/approvals/page.tsx", import.meta.url),
    "utf8"
  );

  assert.match(page, /requirePermission\("approvals:review"\)/);
  assert.match(page, /getApprovalQueue/);
  assert.match(page, /ApprovalQueueCard/);
  assert.doesNotMatch(page, /createAdminClient/);
  assert.doesNotMatch(page, /fetch\("\/api\/email/);
});

test("email preview is read-only and renders the complete saved message", async () => {
  const preview = await readFile(
    new URL("../src/components/employee/EmailApprovalPreview.tsx", import.meta.url),
    "utf8"
  );
  const card = await readFile(
    new URL("../src/components/employee/ApprovalQueueCard.tsx", import.meta.url),
    "utf8"
  );

  assert.match(preview, /Email message preview/);
  assert.match(preview, /Full message/);
  assert.match(preview, /\{preview\.body\}/);
  assert.match(preview, /whitespace-pre-wrap/);
  assert.match(preview, /Read-only preview/);
  assert.doesNotMatch(preview, /"use client"/);
  assert.doesNotMatch(preview, /fetch\(/);
  assert.doesNotMatch(preview, /createAdminClient/);
  assert.doesNotMatch(preview, /access_token|refresh_token|client_secret/);
  assert.match(card, /EmailApprovalPreview/);
  assert.match(card, /canDecide \?/);
  assert.doesNotMatch(card, /"\/api\/email/);
});

test("email submission and shared decision execution protections remain intact", async () => {
  const runtime = await readFile(
    new URL("../src/lib/employee/assistantToolRuntime.ts", import.meta.url),
    "utf8"
  );
  const route = await readFile(
    new URL("../src/app/api/approvals/decisions/route.ts", import.meta.url),
    "utf8"
  );
  const execution = await readFile(
    new URL("../src/lib/email/execution.ts", import.meta.url),
    "utf8"
  );

  assert.match(runtime, /submitEmailApproval/);
  assert.match(runtime, /buildEmailApprovalRequest/);
  assert.doesNotMatch(runtime, /executeApprovedEmailSend/);

  assert.match(route, /isSameOriginRequest\(request\)/);
  assert.match(route, /hasPermission\(session\.user\.role, "approvals:review"\)/);
  assert.match(route, /approval_company_id_for_reviewer/);
  assert.match(route, /message\.includes\("self approval"\)/);
  assert.match(route, /message\.includes\("expired"\)/);
  assert.match(route, /recoverableEmailApproval/);
  assert.match(route, /executeApprovedEmailSend/);

  assert.match(execution, /parseEmailApprovalPayload\(row\)/);
  assert.match(execution, /activeExecutions/);
  assert.match(execution, /begin_company_approval_execution/);
  assert.match(execution, /acquire_email_send_attempt/);
  assert.match(execution, /mark_email_send_provider_contacted/);
  assert.match(execution, /persist_email_send_attempt_result/);
  assert.match(execution, /complete_company_approval_execution/);
  assert.match(execution, /email_delivery_uncertain/);
});
