import { MAX_MESSAGES } from "@/lib/chatLimits";

// Shared, isomorphic helpers for the employee AI assistant's saved
// conversations. Nothing here touches the database or the network so the same
// validation runs on the server and in the browser.

export const ASSISTANT_CONVERSATION_TABLE = "employee_assistant_conversations";
export const ASSISTANT_MESSAGE_TABLE = "employee_assistant_messages";

export const ASSISTANT_CONVERSATION_TITLE_MAX = 160;
export const ASSISTANT_CONVERSATION_TITLE_AUTO_MAX = 60;
export const ASSISTANT_CONVERSATION_LIST_LIMIT = 100;
export const ASSISTANT_CONVERSATION_MESSAGE_LIMIT = 500;
export const ASSISTANT_CLIENT_MESSAGE_ID_MAX = 200;
export const ASSISTANT_CONTEXT_MESSAGE_LIMIT = MAX_MESSAGES;

export type AssistantConversationRole = "user" | "assistant";
export type AssistantConversationTitleSource = "auto" | "manual";

export interface AssistantConversationSummary {
  id: string;
  title: string;
  titleSource: AssistantConversationTitleSource;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantMessageMetadata {
  usedTools?: string[];
  preparedTaskDraft?: unknown;
  preparedProjectDraft?: unknown;
  canSubmitTaskDraft?: boolean;
}

export interface AssistantStoredMessage {
  id: string;
  conversationId: string;
  role: AssistantConversationRole;
  content: string;
  clientMessageId: string;
  metadata: AssistantMessageMetadata;
  createdAt: string;
}

export type AssistantConversationGroupKey =
  | "today"
  | "yesterday"
  | "previous-7-days"
  | "previous-30-days"
  | "older";

export interface AssistantConversationDateGroup {
  key: AssistantConversationGroupKey;
  label: string;
  conversations: AssistantConversationSummary[];
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLIENT_MESSAGE_ID_PATTERN = /^[A-Za-z0-9:_-]{1,200}$/;
const NEW_CONVERSATION_TITLE = "New conversation";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isAssistantConversationId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function isAssistantClientMessageId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= ASSISTANT_CLIENT_MESSAGE_ID_MAX &&
    CLIENT_MESSAGE_ID_PATTERN.test(value)
  );
}

export function isAssistantConversationRole(
  value: unknown
): value is AssistantConversationRole {
  return value === "user" || value === "assistant";
}

export function assistantReplyClientMessageId(clientMessageId: string): string {
  return `${clientMessageId}:assistant`;
}

/**
 * Derives a readable conversation title from the first user message. The title
 * is intentionally bounded and normalised so it is safe to render and store.
 */
export function generateConversationTitle(content: string): string {
  const cleaned = cleanText(content);
  if (!cleaned) return NEW_CONVERSATION_TITLE;

  const unquoted = cleaned.replace(/^["'`]+/, "").replace(/["'`]+$/, "").trim();
  const candidate = unquoted || cleaned;
  if (candidate.length <= ASSISTANT_CONVERSATION_TITLE_AUTO_MAX) return candidate;

  const clipped = candidate.slice(0, ASSISTANT_CONVERSATION_TITLE_AUTO_MAX);
  const lastSpace = clipped.lastIndexOf(" ");
  const bounded = (lastSpace > 20 ? clipped.slice(0, lastSpace) : clipped).trim();
  return `${bounded || clipped.trim()}…`;
}

/** Validates and normalises an employee-supplied conversation title. */
export function normalizeConversationTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = cleanText(value);
  if (
    cleaned.length === 0 ||
    cleaned.length > ASSISTANT_CONVERSATION_TITLE_MAX
  ) {
    return null;
  }
  return cleaned;
}

export function parseAssistantMessageMetadata(
  value: unknown
): AssistantMessageMetadata {
  if (!isRecord(value)) return {};

  const metadata: AssistantMessageMetadata = {};
  if (Array.isArray(value.usedTools)) {
    const usedTools = value.usedTools.filter(
      (tool): tool is string => typeof tool === "string" && tool.trim().length > 0
    );
    if (usedTools.length > 0) metadata.usedTools = usedTools;
  }
  if (value.preparedTaskDraft !== undefined && value.preparedTaskDraft !== null) {
    metadata.preparedTaskDraft = value.preparedTaskDraft;
  }
  if (
    value.preparedProjectDraft !== undefined &&
    value.preparedProjectDraft !== null
  ) {
    metadata.preparedProjectDraft = value.preparedProjectDraft;
  }
  if (typeof value.canSubmitTaskDraft === "boolean") {
    metadata.canSubmitTaskDraft = value.canSubmitTaskDraft;
  }
  return metadata;
}

export function parseConversationSummary(
  value: unknown
): AssistantConversationSummary | null {
  if (!isRecord(value)) return null;
  if (!isAssistantConversationId(value.id)) return null;
  if (typeof value.title !== "string") return null;
  const title = value.title.trim();
  if (title.length === 0 || title.length > ASSISTANT_CONVERSATION_TITLE_MAX) {
    return null;
  }
  const titleSource =
    value.titleSource === "manual" ? "manual" : "auto";
  if (
    typeof value.createdAt !== "string" ||
    Number.isNaN(Date.parse(value.createdAt)) ||
    typeof value.updatedAt !== "string" ||
    Number.isNaN(Date.parse(value.updatedAt))
  ) {
    return null;
  }
  return {
    id: value.id,
    title,
    titleSource,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function parseStoredMessage(value: unknown): AssistantStoredMessage | null {
  if (!isRecord(value)) return null;
  if (!isAssistantConversationId(value.id)) return null;
  if (!isAssistantConversationId(value.conversationId)) return null;
  if (!isAssistantConversationRole(value.role)) return null;
  if (typeof value.content !== "string" || value.content.length === 0) return null;
  if (!isAssistantClientMessageId(value.clientMessageId)) return null;
  if (
    typeof value.createdAt !== "string" ||
    Number.isNaN(Date.parse(value.createdAt))
  ) {
    return null;
  }
  return {
    id: value.id,
    conversationId: value.conversationId,
    role: value.role,
    content: value.content,
    clientMessageId: value.clientMessageId,
    metadata: parseAssistantMessageMetadata(value.metadata),
    createdAt: value.createdAt,
  };
}

function startOfLocalDay(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

const DAY_MS = 24 * 60 * 60 * 1000;

function groupForDate(updatedAt: string, now: Date): AssistantConversationGroupKey {
  const timestamp = Date.parse(updatedAt);
  if (Number.isNaN(timestamp)) return "older";

  const today = startOfLocalDay(now);
  if (timestamp >= today) return "today";
  if (timestamp >= today - DAY_MS) return "yesterday";
  if (timestamp >= today - 7 * DAY_MS) return "previous-7-days";
  if (timestamp >= today - 30 * DAY_MS) return "previous-30-days";
  return "older";
}

const GROUP_LABELS: Record<AssistantConversationGroupKey, string> = {
  today: "Today",
  yesterday: "Yesterday",
  "previous-7-days": "Previous 7 days",
  "previous-30-days": "Previous 30 days",
  older: "Older",
};

const GROUP_ORDER: AssistantConversationGroupKey[] = [
  "today",
  "yesterday",
  "previous-7-days",
  "previous-30-days",
  "older",
];

/**
 * Groups conversations by the local calendar date of their last activity.
 * Empty groups are omitted and each group is ordered most-recent first.
 */
export function groupConversationsByDate(
  conversations: readonly AssistantConversationSummary[],
  now: Date = new Date()
): AssistantConversationDateGroup[] {
  const buckets = new Map<AssistantConversationGroupKey, AssistantConversationSummary[]>();
  for (const conversation of conversations) {
    const key = groupForDate(conversation.updatedAt, now);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(conversation);
    else buckets.set(key, [conversation]);
  }

  const groups: AssistantConversationDateGroup[] = [];
  for (const key of GROUP_ORDER) {
    const bucket = buckets.get(key);
    if (!bucket || bucket.length === 0) continue;
    bucket.sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt)
    );
    groups.push({ key, label: GROUP_LABELS[key], conversations: bucket });
  }
  return groups;
}
