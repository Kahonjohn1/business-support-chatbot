import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  describeApprovalRequest,
  statusAccent,
  statusExplanation,
} from "../src/lib/employee/approvalPresentation.ts";

test("task status approvals become a readable headline and structured action", () => {
  const presentation = describeApprovalRequest({
    toolName: "request_task_status_change",
    summary: "Approval requested to change task status",
    rawArguments: JSON.stringify({ taskId: "task-42", status: "done", reason: "Client signed off" }),
    details: { taskId: "task-42", fromStatus: "in_progress", toStatus: "done", reason: "Client signed off", source: "assistant" },
  });

  assert.equal(presentation.requestType, "Task status change");
  assert.equal(presentation.headline, "Change task status to done for task task-42");
  assert.deepEqual(
    presentation.actionEntries.map((entry) => [entry.label, entry.value]),
    [
      ["Task ID", "task-42"],
      ["Current status", "in_progress"],
      ["Requested status", "done"],
      ["Reason", "Client signed off"],
    ]
  );
  assert.deepEqual(
    presentation.detailEntries.map((entry) => entry.label),
    ["Source"]
  );
  assert.equal(presentation.technicalPayload, null);
});

test("email approvals expose the message and recipients as readable detail entries", () => {
  const rawArguments = {
    accountId: "account-7",
    provider: "gmail",
    fromEmail: "manager@example.com",
    to: ["client@example.com"],
    cc: [],
    subject: "Weekly update",
    body: "Hello,\n\nThe update is ready.",
    bodySha256: "hash-123",
    reason: "Client communication",
  };
  const presentation = describeApprovalRequest({
    toolName: "send_email",
    summary: "Approval requested to send email",
    rawArguments: JSON.stringify(rawArguments),
    details: rawArguments,
  });

  assert.equal(presentation.requestType, "Email send");
  assert.equal(presentation.headline, "Send email: Weekly update → client@example.com");
  assert.deepEqual(
    presentation.actionEntries.map((entry) => entry.label),
    ["From", "To", "Subject", "Message", "Reason"]
  );
  const body = presentation.actionEntries.find((entry) => entry.label === "Message");
  assert.equal(body?.multiline, true);
  assert.match(body?.value ?? "", /The update is ready/);
  assert.deepEqual(
    presentation.detailEntries.map((entry) => entry.label),
    ["Email account ID", "Provider", "Body hash"]
  );
});

test("task creation approvals show the requested task fields", () => {
  const presentation = describeApprovalRequest({
    toolName: "request_task_creation",
    summary: "Approval requested to create task",
    rawArguments: JSON.stringify({
      projectId: "project-1",
      title: "Prepare launch checklist",
      description: "List every launch dependency.",
      assigneeId: "employee-9",
      priority: "high",
      dueDate: "2026-12-20",
    }),
    details: { source: "assistant", snapshotHash: "snapshot-hash" },
  });

  assert.equal(presentation.requestType, "Task creation");
  assert.equal(presentation.headline, "Create task: Prepare launch checklist");
  assert.deepEqual(
    presentation.actionEntries.map((entry) => entry.label),
    ["Task title", "Description", "Project ID", "Assignee ID", "Priority", "Due date"]
  );
  assert.deepEqual(
    presentation.detailEntries.map((entry) => entry.label),
    ["Source", "Snapshot hash"]
  );
});

test("unknown approval tools fall back to readable key labels and keep a technical payload", () => {
  const presentation = describeApprovalRequest({
    toolName: "custom_workflow_action",
    summary: "Approval requested for custom action",
    rawArguments: JSON.stringify({ targetId: "target-1", mode: "safe" }),
    details: null,
  });

  assert.equal(presentation.requestType, "Custom Workflow Action");
  assert.equal(presentation.headline, "Approval requested for custom action");
  assert.deepEqual(
    presentation.actionEntries.map((entry) => entry.label),
    ["Target ID", "Mode"]
  );
  assert.match(presentation.technicalPayload ?? "", /"targetId": "target-1"/);
});

test("every stored approval status has a distinct explanation and accent", () => {
  const statuses = ["pending", "approved", "rejected", "executing", "executed", "expired", "failed"] as const;
  const explanations = statuses.map((status) => statusExplanation(status));
  const accents = statuses.map((status) => statusAccent(status));

  assert.equal(new Set(explanations).size, statuses.length);
  assert.equal(new Set(accents).size, 5);
  assert.match(statusExplanation("expired"), /review window closed/);
  assert.match(statusExplanation("failed"), /execution failed/);
  assert.match(statusAccent("pending"), /border-l-\[#A15C0B\]/);
});

test("approval centre page renders the dedicated card and keeps decision guards in the page", async () => {
  const page = await readFile(
    new URL("../src/app/(employee)/approvals/page.tsx", import.meta.url),
    "utf8"
  );

  assert.match(page, /getApprovalQueue/);
  assert.match(page, /ApprovalQueueCard/);
  assert.match(page, /approval\.status === "pending" && approval\.requestedBy !== session\.user\.id/);
  assert.match(page, /approval\.status === "pending" && approval\.requestedBy === session\.user\.id/);
  assert.doesNotMatch(page, /approval\.rawArguments/);
  assert.doesNotMatch(page, /approval\.detailsLabel/);
});

test("approval queue card presents readable summaries and keeps full payloads in an expandable section", async () => {
  const card = await readFile(
    new URL("../src/components/employee/ApprovalQueueCard.tsx", import.meta.url),
    "utf8"
  );

  assert.match(card, /presentation\.headline/);
  assert.match(card, /presentation\.requestType/);
  assert.match(card, /statusExplanation\(approval\.status\)/);
  assert.match(card, /approval\.requesterLabel/);
  assert.match(card, /approval\.createdLabel/);
  assert.match(card, /approval\.expiresLabel/);
  assert.match(card, /View full request details/);
  assert.match(card, /presentation\.actionEntries/);
  assert.match(card, /presentation\.detailEntries/);
  assert.match(card, /approval\.rawArguments/);
  assert.match(card, /approval\.detailsLabel/);
  assert.match(card, /<details/);
  assert.match(card, /<summary/);
  assert.match(card, /canDecide \?/);
  assert.match(card, /isOwnRequest/);
  assert.doesNotMatch(card, /createAdminClient/);
});

test("approval queue data prepares presentation from stored fields only", async () => {
  const reviewData = await readFile(
    new URL("../src/lib/employee/reviewData.ts", import.meta.url),
    "utf8"
  );

  assert.match(reviewData, /presentation: describeApprovalRequest/);
  assert.match(reviewData, /toolName: row\.tool_name/);
  assert.match(reviewData, /rawArguments: row\.raw_arguments/);
  assert.match(reviewData, /details: row\.details/);
  assert.doesNotMatch(reviewData, /createAdminClient/);
});

test("decision route safety guards remain in place", async () => {
  const route = await readFile(
    new URL("../src/app/api/approvals/decisions/route.ts", import.meta.url),
    "utf8"
  );

  assert.match(route, /hasPermission\(session\.user\.role, "approvals:review"\)/);
  assert.match(route, /approval_company_id_for_reviewer/);
  assert.match(route, /message\.includes\("self approval"\) \|\| message\.includes\("requester cannot"\)/);
  assert.match(route, /message\.includes\("expired"\)/);
  assert.match(route, /decide_company_approval/);
  assert.match(route, /executeApprovedTaskStatusChange/);
  assert.match(route, /executeApprovedEmailSend/);
  assert.match(route, /executeApprovedAiTaskCreation/);
});
