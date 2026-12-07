"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ClipboardCheck,
  Clock,
  Copy,
  FolderKanban,
  ListTodo,
  Loader2,
  Mail,
  Pencil,
  RotateCcw,
  Send,
  Sparkles,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { MAX_MESSAGES, MAX_MESSAGE_CHARS, MAX_TOTAL_CHARS } from "@/lib/chatLimits";
import { AssistantMessageContent } from "./AssistantMessageContent";
import { Avatar } from "./Avatar";
import {
  parsePreparedAiTaskDraft,
  type PreparedAiTaskDraft,
} from "@/lib/employee/taskCreationContracts";
import { shouldOfferAssistantRetry } from "@/lib/employee/assistantRetryPolicy";
import {
  parseAiProjectRecord,
  parsePreparedAiProjectDraft,
  type AiProjectRecord,
  type PreparedAiProjectDraft,
} from "@/lib/employee/aiProjectCreationContracts";
import {
  groupConversationsByDate,
  isAssistantConversationId,
  parseConversationSummary,
  parseStoredMessage,
  type AssistantConversationSummary,
  type AssistantStoredMessage,
} from "@/lib/employee/assistantConversations";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  clientMessageId?: string;
}

type AssistantRequestMessage = Pick<ChatMessage, "role" | "content">;

interface AssistantWorkspaceProps {
  userName: string;
}

const SHORTCUTS = [
  {
    title: "Check projects",
    prompt: "Give me an update on our projects.",
    icon: FolderKanban,
  },
  {
    title: "Manage tasks",
    prompt: "Which tasks need attention?",
    icon: ListTodo,
  },
  {
    title: "Draft a task",
    prompt: "Help me prepare a task draft. Ask me for any missing details.",
    icon: ClipboardCheck,
  },
  {
    title: "Draft an email",
    prompt: "Help me draft a professional email.",
    icon: Mail,
  },
  {
    title: "Check approvals",
    prompt: "Show me pending approval requests.",
    icon: ClipboardCheck,
  },
];

function messageId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(value: unknown): string {
  if (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof value.error === "string" &&
    value.error.trim()
  ) {
    return value.error;
  }
  return "The assistant could not answer right now.";
}

function parseConversationList(value: unknown): AssistantConversationSummary[] | null {
  if (!isRecord(value) || !Array.isArray(value.conversations)) return null;
  return value.conversations
    .map(parseConversationSummary)
    .filter((conversation): conversation is AssistantConversationSummary =>
      conversation !== null
    );
}

function parseMessageList(value: unknown): AssistantStoredMessage[] | null {
  if (!isRecord(value) || !Array.isArray(value.messages)) return null;
  return value.messages
    .map(parseStoredMessage)
    .filter((message): message is AssistantStoredMessage => message !== null);
}

class AssistantRequestFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
    this.name = "AssistantRequestFailure";
  }
}

export function AssistantWorkspace({ userName }: AssistantWorkspaceProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedRequest, setFailedRequest] = useState<AssistantRequestMessage[] | null>(null);
  const [errorRetryable, setErrorRetryable] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [usedTools, setUsedTools] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [preparedTaskDraft, setPreparedTaskDraft] = useState<PreparedAiTaskDraft | null>(null);
  const [canSubmitTaskDraft, setCanSubmitTaskDraft] = useState(false);
  const [submittingTaskDraft, setSubmittingTaskDraft] = useState(false);
  const [taskApprovalRef, setTaskApprovalRef] = useState<string | null>(null);
  const [preparedProjectDraft, setPreparedProjectDraft] = useState<PreparedAiProjectDraft | null>(null);
  const [createdProject, setCreatedProject] = useState<AiProjectRecord | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);

  const [conversationId, setConversationId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [conversations, setConversations] = useState<AssistantConversationSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renameSaving, setRenameSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const requestInFlightRef = useRef(false);
  const projectCreationInFlightRef = useRef(false);
  const pendingTurnRef = useRef<{
    clientMessageId: string;
    conversationId: string | null;
  } | null>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [messages, loading, editingId]);

  async function loadConversations(options: { silent?: boolean } = {}) {
    if (!options.silent) setHistoryLoading(true);
    setHistoryError(null);
    try {
      const response = await fetch("/api/employee/assistant/conversations");
      const payload = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) throw new Error(errorText(payload));
      const parsed = parseConversationList(payload);
      if (!parsed) throw new Error("The conversation history could not be loaded.");
      setConversations(parsed);
    } catch (caught) {
      if (!options.silent) {
        setHistoryError(
          caught instanceof Error
            ? caught.message
            : "The conversation history could not be loaded."
        );
      }
    } finally {
      if (!options.silent) setHistoryLoading(false);
    }
  }

  function toggleHistory() {
    const next = !historyOpen;
    setHistoryOpen(next);
    if (next) void loadConversations();
  }

  async function openConversation(conversation: AssistantConversationSummary) {
    if (loading || creatingProject || projectCreationInFlightRef.current) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const response = await fetch(
        `/api/employee/assistant/conversations/${conversation.id}`
      );
      const payload = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) throw new Error(errorText(payload));
      const stored = parseMessageList(payload);
      if (!stored) throw new Error("The conversation could not be loaded.");

      const lastAssistant = [...stored]
        .reverse()
        .find((message) => message.role === "assistant");

      let restoredTaskDraft: PreparedAiTaskDraft | null = null;
      if (lastAssistant?.metadata.preparedTaskDraft !== undefined) {
        const prepared = parsePreparedAiTaskDraft(
          lastAssistant.metadata.preparedTaskDraft
        );
        if (prepared.ok) restoredTaskDraft = prepared.value;
      }
      const restoredProjectDraft =
        lastAssistant?.metadata.preparedProjectDraft !== undefined
          ? parsePreparedAiProjectDraft(lastAssistant.metadata.preparedProjectDraft)
          : null;

      setConversationId(conversation.id);
      setMessages(
        stored.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          clientMessageId: message.clientMessageId,
        }))
      );
      setPreparedTaskDraft(restoredTaskDraft);
      setPreparedProjectDraft(restoredProjectDraft);
      setCanSubmitTaskDraft(
        isRecord(payload) && payload.canSubmitTaskDraft === true
      );
      setTaskApprovalRef(null);
      setCreatedProject(null);
      setUsedTools(lastAssistant?.metadata.usedTools ?? []);
      setInput("");
      setError(null);
      setErrorRetryable(false);
      setFailedRequest(null);
      setEditingId(null);
      setEditValue("");
      setCopiedId(null);
      pendingTurnRef.current = null;
      setHistoryOpen(false);
    } catch (caught) {
      setHistoryError(
        caught instanceof Error
          ? caught.message
          : "The conversation could not be loaded."
      );
    } finally {
      setHistoryLoading(false);
    }
  }

  function startRenaming(conversation: AssistantConversationSummary) {
    setRenamingId(conversation.id);
    setRenameValue(conversation.title);
    setHistoryError(null);
  }

  function cancelRenaming() {
    setRenamingId(null);
    setRenameValue("");
  }

  async function saveRename(id: string) {
    const title = renameValue.trim();
    if (!title || renameSaving) return;
    setRenameSaving(true);
    setHistoryError(null);
    try {
      const response = await fetch(`/api/employee/assistant/conversations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      const payload = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) throw new Error(errorText(payload));
      const updated = isRecord(payload)
        ? parseConversationSummary(payload.conversation)
        : null;
      if (!updated) throw new Error("The conversation title could not be verified.");
      setConversations((current) =>
        current.map((conversation) =>
          conversation.id === id ? updated : conversation
        )
      );
      cancelRenaming();
    } catch (caught) {
      setHistoryError(
        caught instanceof Error
          ? caught.message
          : "The conversation could not be renamed."
      );
    } finally {
      setRenameSaving(false);
    }
  }

  async function removeConversation(conversation: AssistantConversationSummary) {
    if (deletingId) return;
    setDeletingId(conversation.id);
    setHistoryError(null);
    try {
      const response = await fetch(
        `/api/employee/assistant/conversations/${conversation.id}`,
        { method: "DELETE" }
      );
      if (!response.ok && response.status !== 404) {
        const payload = (await response.json().catch(() => null)) as unknown;
        throw new Error(errorText(payload));
      }
      setConversations((current) =>
        current.filter((item) => item.id !== conversation.id)
      );
      if (conversationId === conversation.id) {
        startNewChat();
      }
    } catch (caught) {
      setHistoryError(
        caught instanceof Error
          ? caught.message
          : "The conversation could not be deleted."
      );
    } finally {
      setDeletingId(null);
    }
  }

  async function requestAssistantAnswer(
    requestMessages: AssistantRequestMessage[],
    readOnlyRetry: boolean
  ) {
    if (requestInFlightRef.current) return;
    requestInFlightRef.current = true;
    setLoading(true);
    setRetrying(readOnlyRetry);
    setError(null);
    setErrorRetryable(false);

    try {
      const turn = pendingTurnRef.current;
      const requestBody: Record<string, unknown> = {
        messages: requestMessages,
        retryMode: readOnlyRetry,
      };
      if (turn) {
        requestBody.clientMessageId = turn.clientMessageId;
        if (turn.conversationId) requestBody.conversationId = turn.conversationId;
      }

      const response = await fetch("/api/employee/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      const payload = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) {
        if (
          pendingTurnRef.current &&
          isRecord(payload) &&
          isAssistantConversationId(payload.conversationId)
        ) {
          pendingTurnRef.current = {
            ...pendingTurnRef.current,
            conversationId: payload.conversationId,
          };
        }
        throw new AssistantRequestFailure(
          errorText(payload),
          shouldOfferAssistantRetry(payload, response.status)
        );
      }

      if (
        typeof payload !== "object" ||
        payload === null ||
        !("message" in payload) ||
        typeof payload.message !== "string" ||
        !payload.message.trim()
      ) {
        throw new AssistantRequestFailure(
          "The assistant returned an incomplete response.",
          true
        );
      }

      const answer = payload.message;
      const tools =
        "usedTools" in payload && Array.isArray(payload.usedTools)
          ? payload.usedTools.filter((tool): tool is string => typeof tool === "string")
          : [];

      if ("preparedTaskDraft" in payload && payload.preparedTaskDraft !== null) {
        const prepared = parsePreparedAiTaskDraft(payload.preparedTaskDraft);
        if (!prepared.ok) {
          throw new AssistantRequestFailure(
            "The prepared task draft could not be verified.",
            true
          );
        }
        setPreparedTaskDraft(prepared.value);
        setTaskApprovalRef(null);
      }
      if ("preparedProjectDraft" in payload && payload.preparedProjectDraft !== null) {
        const prepared = parsePreparedAiProjectDraft(payload.preparedProjectDraft);
        if (!prepared) {
          throw new AssistantRequestFailure(
            "The prepared project draft could not be verified.",
            true
          );
        }
        setPreparedProjectDraft(prepared);
        setCreatedProject(null);
      }
      if (
        "canSubmitTaskDraft" in payload &&
        typeof payload.canSubmitTaskDraft === "boolean"
      ) {
        setCanSubmitTaskDraft(payload.canSubmitTaskDraft);
      }
      if ("conversationId" in payload && isAssistantConversationId(payload.conversationId)) {
        const serverConversationId = payload.conversationId;
        setConversationId(serverConversationId);
        if (pendingTurnRef.current) {
          pendingTurnRef.current = {
            ...pendingTurnRef.current,
            conversationId: serverConversationId,
          };
        }
      }

      setMessages((current) => [
        ...current,
        { id: messageId(), role: "assistant", content: answer },
      ]);
      setUsedTools(tools);
      setFailedRequest(null);
      setErrorRetryable(false);
    } catch (caught) {
      const retryable =
        caught instanceof AssistantRequestFailure
          ? caught.retryable
          : caught instanceof TypeError;
      const message =
        caught instanceof AssistantRequestFailure
          ? caught.message
          : retryable
            ? "The connection was interrupted. You can retry safely; retries are read-only and cannot create projects, tasks, email requests, or status changes."
            : "The assistant could not answer right now.";
      setError(message);
      setErrorRetryable(retryable);
      setFailedRequest(retryable ? requestMessages : null);
    } finally {
      requestInFlightRef.current = false;
      setLoading(false);
      setRetrying(false);
    }
  }

  async function sendMessage(text: string) {
    if (requestInFlightRef.current || projectCreationInFlightRef.current) return;
    const content = text.trim();
    if (!content || loading) return;

    const clientMessageId = messageId();
    const userMessage: ChatMessage = {
      id: clientMessageId,
      role: "user",
      content,
      clientMessageId,
    };
    let history = [...messages, userMessage].slice(-MAX_MESSAGES);
    let totalChars = history.reduce(
      (total, message) => total + message.content.length,
      0
    );
    while (history.length > 1 && totalChars > MAX_TOTAL_CHARS) {
      totalChars -= history[0].content.length;
      history = history.slice(1);
    }
    const requestMessages = history.map(({ role, content: messageContent }) => ({
      role,
      content: messageContent,
    }));

    pendingTurnRef.current = { clientMessageId, conversationId };
    setMessages(history);
    setInput("");
    setError(null);
    setErrorRetryable(false);
    setFailedRequest(null);
    setUsedTools([]);
    setPreparedProjectDraft(null);
    setCreatedProject(null);
    setEditingId(null);
    setCopiedId(null);
    await requestAssistantAnswer(requestMessages, false);
  }

  async function retryFailedRequest() {
    if (!failedRequest || !errorRetryable || requestInFlightRef.current) return;
    await requestAssistantAnswer(failedRequest, true);
  }

  async function submitPreparedTaskDraft() {
    if (!preparedTaskDraft || !canSubmitTaskDraft || submittingTaskDraft || taskApprovalRef) return;

    setSubmittingTaskDraft(true);
    setError(null);
    setErrorRetryable(false);
    setFailedRequest(null);
    try {
      const response = await fetch("/api/employee/assistant/task-drafts/submit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workflowId: preparedTaskDraft.workflowId,
          draftId: preparedTaskDraft.draftId,
          snapshotVersion: preparedTaskDraft.snapshotVersion,
          snapshotHash: preparedTaskDraft.snapshotHash,
        }),
      });
      const payload = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) throw new Error(errorText(payload));
      if (
        typeof payload !== "object" ||
        payload === null ||
        !("approvalRef" in payload) ||
        typeof payload.approvalRef !== "string" ||
        !payload.approvalRef.trim()
      ) {
        throw new Error("The approval submission could not be verified.");
      }
      setTaskApprovalRef(payload.approvalRef);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The task draft could not be submitted.");
    } finally {
      setSubmittingTaskDraft(false);
    }
  }

  async function confirmPreparedProjectDraft() {
    if (
      !preparedProjectDraft ||
      creatingProject ||
      loading ||
      requestInFlightRef.current ||
      projectCreationInFlightRef.current
    ) {
      return;
    }

    projectCreationInFlightRef.current = true;
    setCreatingProject(true);
    setError(null);
    setErrorRetryable(false);
    setFailedRequest(null);
    try {
      const response = await fetch("/api/employee/assistant/project-drafts/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          draftId: preparedProjectDraft.draftId,
          snapshotHash: preparedProjectDraft.snapshotHash,
        }),
      });
      const payload = (await response.json().catch(() => null)) as unknown;
      if (!response.ok) {
        const message = errorText(payload);
        if (
          response.status === 409 &&
          !message.toLowerCase().includes("already in progress")
        ) {
          setPreparedProjectDraft(null);
        }
        throw new Error(message);
      }
      const project =
        typeof payload === "object" && payload !== null && "project" in payload
          ? parseAiProjectRecord(payload.project)
          : null;
      if (!project) {
        throw new Error("The project was saved, but its details could not be verified. Confirm again to check the result.");
      }

      setCreatedProject(project);
      setPreparedProjectDraft(null);
      setMessages((current) => [
        ...current,
        {
          id: messageId(),
          role: "assistant",
          content: `Project created: ${project.name} (${project.projectCode}), ID ${project.id}.`,
        },
      ]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The project could not be created.");
    } finally {
      projectCreationInFlightRef.current = false;
      setCreatingProject(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void sendMessage(input);
  }

  function startNewChat() {
    if (loading || creatingProject || projectCreationInFlightRef.current) return;
    setConversationId(null);
    setMessages([]);
    setError(null);
    setErrorRetryable(false);
    setFailedRequest(null);
    setUsedTools([]);
    setPreparedTaskDraft(null);
    setCanSubmitTaskDraft(false);
    setTaskApprovalRef(null);
    setPreparedProjectDraft(null);
    setCreatedProject(null);
    setInput("");
    setEditingId(null);
    setEditValue("");
    setCopiedId(null);
    setRenamingId(null);
    setRenameValue("");
    setHistoryOpen(false);
    setHistoryError(null);
    pendingTurnRef.current = null;
  }

  function startEditing(message: ChatMessage) {
    setEditingId(message.id);
    setEditValue(message.content);
    setCopiedId(null);
  }

  function saveEdit() {
    if (!editingId || !editValue.trim()) return;
    setMessages((current) =>
      current.map((message) =>
        message.id === editingId ? { ...message, content: editValue.trim() } : message
      )
    );
    setEditingId(null);
    setEditValue("");
  }

  async function copyMessage(message: ChatMessage) {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopiedId(message.id);
    } catch {
      setCopiedId(null);
    }
  }

  const conversationGroups = groupConversationsByDate(conversations);

  return (
    <div className="flex min-h-[560px] flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-xs">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-surface px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-selected-teal text-brand-teal dark:bg-[#102A2E] dark:text-[#7FD9E2]">
            <Sparkles className="h-4 w-4" aria-hidden="true" />
          </span>
          <p className="text-xs font-semibold text-foreground">Conversation</p>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Chat history"
            title="Chat history"
            aria-expanded={historyOpen}
            aria-controls="assistant-conversation-history"
            onClick={toggleHistory}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Clock className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="New chat"
            title="New chat"
            disabled={loading || creatingProject}
            onClick={startNewChat}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            <SquarePen className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {historyOpen ? (
        <section
          id="assistant-conversation-history"
          aria-label="Chat history"
          className="max-h-72 overflow-y-auto border-b border-border bg-background px-2 py-2"
        >
          {historyLoading ? (
            <div className="flex items-center gap-2 px-2 py-3 text-[11px] text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              Loading conversations...
            </div>
          ) : historyError ? (
            <div className="flex items-start gap-2 px-2 py-3 text-[11px] text-danger">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="flex-1">{historyError}</span>
              <button
                type="button"
                onClick={() => void loadConversations()}
                className="shrink-0 font-semibold underline-offset-2 hover:underline"
              >
                Retry
              </button>
            </div>
          ) : conversations.length === 0 ? (
            <p className="px-2 py-3 text-[11px] text-muted-foreground">
              No saved conversations yet.
            </p>
          ) : (
            <div className="space-y-2">
              {conversationGroups.map((group) => (
                <div key={group.key}>
                  <p className="px-2 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                    {group.label}
                  </p>
                  <ul className="space-y-0.5">
                    {group.conversations.map((conversation) => {
                      const isCurrent = conversation.id === conversationId;
                      const isRenaming = renamingId === conversation.id;
                      return (
                        <li key={conversation.id}>
                          <div
                            className={`flex items-center gap-1 rounded-lg px-1 ${
                              isCurrent ? "bg-selected-teal/40" : "hover:bg-muted"
                            }`}
                          >
                            {isRenaming ? (
                              <>
                                <input
                                  value={renameValue}
                                  onChange={(event) => setRenameValue(event.target.value)}
                                  maxLength={160}
                                  aria-label="Conversation title"
                                  className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-foreground focus:outline-none"
                                  autoFocus
                                />
                                <button
                                  type="button"
                                  aria-label="Save title"
                                  title="Save title"
                                  disabled={renameSaving || !renameValue.trim()}
                                  onClick={() => void saveRename(conversation.id)}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  {renameSaving ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  aria-label="Cancel rename"
                                  title="Cancel rename"
                                  onClick={cancelRenaming}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                                >
                                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void openConversation(conversation)}
                                  disabled={loading || creatingProject}
                                  title={conversation.title}
                                  className="min-w-0 flex-1 truncate py-1.5 text-left text-[11px] font-medium text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                  {conversation.title}
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Rename ${conversation.title}`}
                                  title="Rename"
                                  onClick={() => startRenaming(conversation)}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
                                >
                                  <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                                </button>
                                <button
                                  type="button"
                                  aria-label={`Delete ${conversation.title}`}
                                  title="Delete"
                                  disabled={deletingId === conversation.id}
                                  onClick={() => void removeConversation(conversation)}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:text-danger disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  {deletingId === conversation.id ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                  )}
                                </button>
                              </>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      <div ref={scrollRef} className="flex-1 space-y-4 overflow-y-auto px-4 py-6" aria-live="polite">
        {messages.length === 0 ? (
          <div className="mx-auto w-full max-w-3xl">
            <div className="grid gap-2.5 sm:grid-cols-2">
              {SHORTCUTS.map((shortcut) => {
                const Icon = shortcut.icon;
                return (
                  <button
                    key={shortcut.title}
                    type="button"
                    disabled={loading || creatingProject}
                    onClick={() => void sendMessage(shortcut.prompt)}
                    className="rounded-xl border border-border bg-surface px-3.5 py-3 text-left transition-colors hover:border-action-teal hover:bg-selected-teal/40 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <span className="flex items-center gap-2">
                      <Icon className="h-4 w-4 text-action-teal" aria-hidden="true" />
                      <span className="text-xs font-semibold text-foreground">{shortcut.title}</span>
                    </span>
                    <span className="mt-1.5 block text-[11px] leading-relaxed text-muted-foreground">
                      {shortcut.prompt}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {messages.map((message) => {
          const isAssistant = message.role === "assistant";
          return (
            <div key={message.id} className={`flex gap-2.5 ${isAssistant ? "" : "flex-row-reverse"}`}>
              {isAssistant ? (
                <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-selected-teal text-brand-teal dark:bg-[#102A2E] dark:text-[#7FD9E2]">
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              ) : (
                <Avatar name={userName} size="sm" />
              )}
              <div className={`min-w-0 max-w-[85%] ${isAssistant ? "" : "text-right"}`}>
                {isAssistant && editingId === message.id ? (
                  <div className="rounded-2xl rounded-tl-sm border border-border bg-surface p-2.5">
                    <textarea
                      value={editValue}
                      onChange={(event) => setEditValue(event.target.value)}
                      rows={5}
                      aria-label="Edit assistant draft"
                      className="w-full resize-y bg-transparent text-xs leading-relaxed text-foreground focus:outline-none"
                    />
                    <div className="mt-2 flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        className="rounded-lg px-2 py-1 text-[10px] font-semibold text-muted-foreground hover:text-foreground"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={saveEdit}
                        className="rounded-lg bg-primary px-2 py-1 text-[10px] font-semibold text-primary-foreground hover:bg-primary-hover"
                      >
                        Save
                      </button>
                    </div>
                  </div>
                ) : (
                  <div
                    className={`min-w-0 rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${
                      isAssistant
                        ? "break-words rounded-tl-sm border border-border bg-surface text-foreground"
                        : "whitespace-pre-wrap break-words rounded-tr-sm bg-primary text-primary-foreground"
                    }`}
                  >
                    {isAssistant ? <AssistantMessageContent value={message.content} /> : message.content}
                  </div>
                )}
                <div className="mt-1 flex items-center gap-2 text-[10px] text-muted-foreground">
                  <span>{isAssistant ? "Assistant" : userName}</span>
                  {isAssistant && editingId !== message.id ? (
                    <>
                      <button
                        type="button"
                        onClick={() => void copyMessage(message)}
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        <Copy className="h-3 w-3" aria-hidden="true" />
                        {copiedId === message.id ? "Copied" : "Copy"}
                      </button>
                      <button
                        type="button"
                        onClick={() => startEditing(message)}
                        className="inline-flex items-center gap-1 hover:text-foreground"
                      >
                        <Pencil className="h-3 w-3" aria-hidden="true" />
                        Edit
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}

        {preparedTaskDraft ? (
          <section
            className="mx-auto w-full max-w-3xl rounded-xl border border-action-teal/40 bg-selected-teal/20 p-4"
            aria-label="Prepared task draft"
          >
            <div className="flex items-start gap-2.5">
              <ClipboardCheck className="mt-0.5 h-4 w-4 shrink-0 text-action-teal" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-foreground">Review task draft</p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {preparedTaskDraft.projectCode} · {preparedTaskDraft.projectName}
                </p>
                <p className="mt-2 text-sm font-semibold text-foreground">
                  {preparedTaskDraft.draft.title}
                </p>
                {preparedTaskDraft.draft.description ? (
                  <p className="mt-1 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                    {preparedTaskDraft.draft.description}
                  </p>
                ) : null}
                <div className="mt-3 grid gap-1 text-[11px] text-muted-foreground sm:grid-cols-2">
                  <p>Assigned to {preparedTaskDraft.assigneeName}</p>
                  <p>Priority: {preparedTaskDraft.draft.priority}</p>
                  <p>Deadline: {preparedTaskDraft.draft.dueDate ?? "None"}</p>
                </div>
                {taskApprovalRef ? (
                  <p className="mt-3 text-xs font-medium text-action-teal" role="status">
                    Submitted for approval · {taskApprovalRef}. No task has been created.
                  </p>
                ) : canSubmitTaskDraft ? (
                  <button
                    type="button"
                    onClick={() => void submitPreparedTaskDraft()}
                    disabled={submittingTaskDraft}
                    className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {submittingTaskDraft ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Confirm and submit for approval
                  </button>
                ) : (
                  <p className="mt-3 text-[11px] text-muted-foreground">
                    Your role can prepare task drafts but cannot submit them for approval.
                  </p>
                )}
              </div>
            </div>
          </section>
        ) : null}

        {preparedProjectDraft ? (
          <section
            className="mx-auto w-full max-w-3xl rounded-xl border border-action-teal/40 bg-selected-teal/20 p-4"
            aria-label="Prepared project draft"
          >
            <div className="flex items-start gap-2.5">
              <FolderKanban className="mt-0.5 h-4 w-4 shrink-0 text-action-teal" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-foreground">Review project draft</p>
                <p className="mt-2 text-sm font-semibold text-foreground">
                  {preparedProjectDraft.draft.name}
                </p>
                <div className="mt-2 grid gap-1 text-[11px] text-muted-foreground sm:grid-cols-2">
                  <p>Project code: {preparedProjectDraft.draft.projectCode}</p>
                  <p>Status: {preparedProjectDraft.draft.status}</p>
                </div>
                <p className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                  {preparedProjectDraft.draft.summary || "No description provided."}
                </p>
                <p className="mt-3 text-xs font-medium text-foreground">
                  Would you like me to create this project?
                </p>
                <button
                  type="button"
                  onClick={() => void confirmPreparedProjectDraft()}
                  disabled={creatingProject || loading}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {creatingProject ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <FolderKanban className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {creatingProject ? "Creating project..." : "Confirm and create project"}
                </button>
              </div>
            </div>
          </section>
        ) : null}

        {createdProject ? (
          <section
            className="mx-auto w-full max-w-3xl rounded-xl border border-action-teal/40 bg-selected-teal/20 p-4"
            aria-label="Created project"
            role="status"
          >
            <p className="text-xs font-semibold text-foreground">Project created and verified</p>
            <p className="mt-1 text-sm font-semibold text-foreground">{createdProject.name}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              Code: {createdProject.projectCode} · ID: {createdProject.id}
            </p>
          </section>
        ) : null}

        {loading ? (
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            {retrying ? "Retrying safely..." : "Checking..."}
          </div>
        ) : null}
      </div>

      {error ? (
        <div className="border-t border-border bg-danger-subtle px-4 py-2.5 text-[11px] text-danger">
          <div className="flex items-start gap-2">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
          {failedRequest && errorRetryable ? (
            <div className="ml-5 mt-2">
              <p className="mb-1.5 text-[10px] text-muted-foreground">
                Safe retry uses read-only tools and will not repeat task, email, or status-change actions.
              </p>
              <button
                type="button"
                disabled={loading}
                onClick={() => void retryFailedRequest()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-danger/30 bg-surface px-2.5 py-1.5 text-[11px] font-semibold text-danger transition-colors hover:bg-danger-subtle disabled:cursor-not-allowed disabled:opacity-60"
              >
                {retrying ? (
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                ) : (
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                )}
                Retry safely
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {usedTools.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border bg-surface px-4 py-2">
          <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
            Checked
          </span>
          {usedTools.map((tool) => (
            <span
              key={tool}
              className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
            >
              {tool.replaceAll("_", " ")}
            </span>
          ))}
        </div>
      ) : null}

      <div className="border-t border-border bg-surface px-4 py-3">
        <form onSubmit={handleSubmit} className="flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-2.5">
          <input
            type="text"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            maxLength={MAX_MESSAGE_CHARS}
            placeholder="Ask a question, prepare a project or task, or draft an email..."
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            aria-label="Assistant message"
          />
          <button
            type="submit"
            disabled={loading || creatingProject || !input.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1.5 text-[11px] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            Send
          </button>
        </form>
      </div>
    </div>
  );
}
