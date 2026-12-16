import type { ApprovalStatus } from "@/lib/employee/operationalTypes";

export interface ApprovalDetailEntry {
  label: string;
  value: string;
  multiline?: boolean;
}

export interface EmailReviewPreview {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  reason: string | null;
  accountId: string | null;
  provider: string | null;
  bodySha256: string | null;
}

export interface ApprovalPresentation {
  requestType: string;
  headline: string;
  actionEntries: ApprovalDetailEntry[];
  detailEntries: ApprovalDetailEntry[];
  technicalPayload: string | null;
  emailPreview: EmailReviewPreview | null;
}

interface ApprovalPresentationInput {
  toolName: string;
  summary: string;
  rawArguments: string | null;
  details: unknown;
}

type JsonRecord = Record<string, unknown>;

const TOOL_LABELS: Record<string, string> = {
  request_task_status_change: "Task status change",
  send_email: "Email send",
  request_task_creation: "Task creation",
};

const ACTION_KEYS: Record<string, string[]> = {
  request_task_status_change: ["taskId", "fromStatus", "toStatus", "reason"],
  send_email: ["fromEmail", "to", "cc", "bcc", "subject", "body", "reason"],
  request_task_creation: ["title", "description", "projectId", "assigneeId", "priority", "dueDate"],
};

const DETAIL_KEYS: Record<string, string[]> = {
  request_task_status_change: ["source"],
  send_email: ["accountId", "provider", "bodySha256", "source"],
  request_task_creation: ["source", "snapshotHash"],
};

const CUSTOM_LABELS: Record<string, string> = {
  taskId: "Task ID",
  fromStatus: "Current status",
  toStatus: "Requested status",
  status: "Requested status",
  reason: "Reason",
  fromEmail: "From",
  to: "To",
  cc: "CC",
  bcc: "BCC",
  subject: "Subject",
  body: "Message",
  accountId: "Email account ID",
  provider: "Provider",
  bodySha256: "Body hash",
  title: "Task title",
  description: "Description",
  projectId: "Project ID",
  assigneeId: "Assignee ID",
  priority: "Priority",
  dueDate: "Due date",
  snapshotHash: "Snapshot hash",
  source: "Source",
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function titleCase(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function labelFor(key: string): string {
  if (CUSTOM_LABELS[key]) return CUSTOM_LABELS[key];
  const spaced = titleCase(key.replace(/([a-z0-9])([A-Z])/g, "$1 $2"));
  return spaced.replace(/\bId\b/g, "ID");
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(formatValue).join(", ");
  if (isRecord(value)) {
    try {
      return JSON.stringify(value);
    } catch {
      return "—";
    }
  }
  return String(value);
}

function parseJsonRecord(value: string | null): JsonRecord | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function prettyJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  try {
    return JSON.stringify(value, null, 2) ?? null;
  } catch {
    return null;
  }
}

function textValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function addressList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function emailPreviewFrom(source: JsonRecord): EmailReviewPreview | null {
  const from = textValue(source.fromEmail);
  const subject = textValue(source.subject);
  const body = textValue(source.body);
  if (!from || !subject || !body) return null;

  return {
    from,
    to: addressList(source.to),
    cc: addressList(source.cc),
    bcc: addressList(source.bcc),
    subject,
    body,
    reason: textValue(source.reason),
    accountId: textValue(source.accountId),
    provider: textValue(source.provider),
    bodySha256: textValue(source.bodySha256),
  };
}

function entriesFor(source: JsonRecord, keys: string[], multilineKeys: string[] = []): ApprovalDetailEntry[] {
  const entries: ApprovalDetailEntry[] = [];
  for (const key of keys) {
    const value = source[key];
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    entries.push({
      label: labelFor(key),
      value: formatValue(value),
      ...(multilineKeys.includes(key) ? { multiline: true } : {}),
    });
  }
  return entries;
}

function headlineFor(tool: string, source: JsonRecord, fallback: string): string {
  const summary = fallback.trim() || "Approval request";
  if (tool === "request_task_status_change") {
    const toStatus = source.toStatus ?? source.status;
    const taskId = source.taskId;
    if (typeof toStatus === "string" && toStatus.trim()) {
      return typeof taskId === "string" && taskId.trim()
        ? `Change task status to ${toStatus} for task ${taskId}`
        : `Change task status to ${toStatus}`;
    }
    return summary;
  }
  if (tool === "request_task_creation" && typeof source.title === "string" && source.title.trim()) {
    return `Create task: ${source.title.trim()}`;
  }
  if (tool === "send_email") {
    const subject = typeof source.subject === "string" && source.subject.trim() ? source.subject.trim() : "";
    const recipient = formatValue(source.to);
    if (subject && recipient && recipient !== "—") return `Send email: ${subject} → ${recipient}`;
    if (subject) return `Send email: ${subject}`;
  }
  return summary;
}

export function describeApprovalRequest(input: ApprovalPresentationInput): ApprovalPresentation {
  const tool = input.toolName.trim().toLowerCase();
  const parsedArguments = parseJsonRecord(input.rawArguments);
  const parsedDetails = isRecord(input.details) ? input.details : null;
  const source: JsonRecord = { ...(parsedArguments ?? {}), ...(parsedDetails ?? {}) };
  const knownTool = Boolean(ACTION_KEYS[tool]);

  if (!knownTool) {
    const allEntries = entriesFor(source, Object.keys(source), ["body", "description"]);
    return {
      requestType: titleCase(tool || "approval request"),
      headline: headlineFor(tool, source, input.summary),
      actionEntries: allEntries,
      detailEntries: [],
      technicalPayload: prettyJson(parsedArguments ?? parsedDetails),
      emailPreview: tool === "send_email" ? emailPreviewFrom(source) : null,
    };
  }

  return {
    requestType: TOOL_LABELS[tool] ?? titleCase(tool),
    headline: headlineFor(tool, source, input.summary),
    actionEntries: entriesFor(source, ACTION_KEYS[tool], ["body", "description"]),
    detailEntries: entriesFor(source, DETAIL_KEYS[tool] ?? []),
    technicalPayload: null,
    emailPreview: tool === "send_email" ? emailPreviewFrom(source) : null,
  };
}

export interface EmailStatusPresentation {
  label: string;
  explanation: string;
}

function executionResultRecord(value: string | null | undefined): JsonRecord | null {
  if (!value || value === "—") return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function emailStatusPresentation(
  status: ApprovalStatus,
  executionResultLabel: string | null | undefined
): EmailStatusPresentation {
  const result = executionResultRecord(executionResultLabel);
  const deliveryStatus = typeof result?.status === "string" ? result.status.toLowerCase() : null;

  if (status === "pending") {
    return {
      label: "Pending — not sent",
      explanation: "Waiting for an authorised reviewer. No email has been sent.",
    };
  }
  if (status === "approved") {
    if (deliveryStatus === "accepted") {
      return {
        label: "Approved — provider accepted",
        explanation: "The provider accepted the email, but final completion could not be recorded.",
      };
    }
    return {
      label: "Approved — awaiting send",
      explanation: "Approved by a reviewer. Delivery has not been confirmed as sent.",
    };
  }
  if (status === "executing") {
    return {
      label: "Sending",
      explanation: "Approved and currently being sent.",
    };
  }
  if (status === "executed") {
    return {
      label: "Sent",
      explanation: "The approved email was sent and the execution was recorded.",
    };
  }
  if (status === "rejected") {
    return {
      label: "Rejected — not sent",
      explanation: "Rejected by a reviewer. No email was sent.",
    };
  }
  if (status === "expired") {
    return {
      label: "Expired — not sent",
      explanation: "The review window closed before a decision. No email was sent.",
    };
  }
  if (deliveryStatus === "uncertain") {
    return {
      label: "Delivery unconfirmed",
      explanation: "The provider response was not confirmed. Do not assume delivery or retry blindly.",
    };
  }
  if (deliveryStatus === "accepted") {
    return {
      label: "Provider accepted — incomplete",
      explanation: "The provider accepted the email, but final completion could not be recorded.",
    };
  }
  return {
    label: "Send failed",
    explanation: "The approved email was not confirmed as sent. Review the failure below.",
  };
}

export function statusAccent(status: ApprovalStatus): string {
  if (status === "approved" || status === "executed") return "border-l-[#24703A]";
  if (status === "rejected" || status === "failed") return "border-l-danger";
  if (status === "executing") return "border-l-action-teal";
  if (status === "expired") return "border-l-muted-foreground";
  return "border-l-[#A15C0B]";
}

export function statusExplanation(status: ApprovalStatus): string {
  if (status === "pending") return "Waiting for a manager or admin decision.";
  if (status === "approved") return "Approved by a reviewer and queued for execution.";
  if (status === "rejected") return "Rejected by a reviewer. No action was executed.";
  if (status === "executing") return "Approved and currently running.";
  if (status === "executed") return "Completed successfully.";
  if (status === "expired") return "The review window closed before a decision was made.";
  return "Approved, but execution failed. Review the error below.";
}
