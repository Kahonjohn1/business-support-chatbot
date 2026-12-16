"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ClipboardList, FolderKanban, Loader2, RefreshCw } from "lucide-react";
import { SectionCard } from "@/components/employee/SectionCard";
import type { MyDraftsResult, MyProjectDraftListItem, MyTaskDraftListItem } from "@/lib/employee/myDrafts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown date";
  return new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" }).format(date);
}

function taskStatusLabel(status: MyTaskDraftListItem["status"]): string {
  const labels: Record<MyTaskDraftListItem["status"], string> = {
    draft: "Draft",
    submitted: "Submitted",
    approved: "Approved",
    executed: "Executed",
    rejected: "Rejected",
    expired: "Expired",
    failed: "Failed",
    cancelled: "Cancelled",
  };
  return labels[status];
}

function projectStatusLabel(status: MyProjectDraftListItem["status"]): string {
  const labels: Record<MyProjectDraftListItem["status"], string> = {
    prepared: "Prepared",
    creating: "Creating",
    created: "Created",
    expired: "Expired",
    superseded: "Superseded",
  };
  return labels[status];
}

function parseDrafts(value: unknown): MyDraftsResult | null {
  if (!isRecord(value) || !Array.isArray(value.taskDrafts) || !Array.isArray(value.projectDrafts)) return null;
  const taskDrafts: MyTaskDraftListItem[] = [];
  for (const item of value.taskDrafts) {
    if (
      !isRecord(item) || item.kind !== "task" || typeof item.id !== "string" || typeof item.title !== "string" ||
      typeof item.projectName !== "string" || (item.projectCode !== null && typeof item.projectCode !== "string") ||
      (item.assigneeName !== null && typeof item.assigneeName !== "string") || typeof item.status !== "string" ||
      typeof item.createdAt !== "string"
    ) return null;
    taskDrafts.push(item as unknown as MyTaskDraftListItem);
  }
  const projectDrafts: MyProjectDraftListItem[] = [];
  for (const item of value.projectDrafts) {
    if (
      !isRecord(item) || item.kind !== "project" || typeof item.id !== "string" || typeof item.name !== "string" ||
      (item.projectCode !== null && typeof item.projectCode !== "string") || typeof item.status !== "string" ||
      typeof item.createdAt !== "string"
    ) return null;
    projectDrafts.push(item as unknown as MyProjectDraftListItem);
  }
  return { taskDrafts, projectDrafts };
}

export function DraftsWorkspace() {
  const [drafts, setDrafts] = useState<MyDraftsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchDrafts = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch("/api/employee/drafts", { cache: "no-store", signal });
    const payload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.error === "string" ? payload.error : "Drafts could not be loaded.";
      throw new Error(message);
    }
    const parsed = parseDrafts(payload);
    if (!parsed) throw new Error("Drafts could not be loaded.");
    return parsed;
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setDrafts(await fetchDrafts());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Drafts could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [fetchDrafts]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        setDrafts(await fetchDrafts(controller.signal));
      } catch (caught) {
        if (!controller.signal.aborted) {
          setError(caught instanceof Error ? caught.message : "Drafts could not be loaded.");
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [fetchDrafts]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-muted disabled:opacity-60"
        >
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
          Refresh
        </button>
      </div>

      {error ? (
        <div className="rounded-2xl border border-border bg-surface p-5 shadow-xs" role="alert">
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#A15C0B]" aria-hidden="true" />
            <div>
              <p className="text-sm font-semibold text-foreground">Could not load drafts</p>
              <p className="mt-1 text-xs text-muted-foreground">{error}</p>
            </div>
          </div>
        </div>
      ) : null}

      <SectionCard
        title="Task drafts"
        description="AI-prepared task drafts you created. Submitting a draft still requires approval before any task is created."
      >
        {loading && !drafts ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading task drafts...
          </div>
        ) : drafts && drafts.taskDrafts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
            <ClipboardList className="mx-auto h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <p className="mt-3 text-sm font-medium text-foreground">No task drafts yet</p>
            <p className="mt-1 text-xs text-muted-foreground">Task drafts you prepare in the AI Assistant will appear here.</p>
            <Link href="/assistant" className="mt-4 inline-flex text-xs font-semibold text-action-teal hover:underline">Open AI Assistant</Link>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-left">
              <thead>
                <tr className="border-b border-border text-[11px] uppercase tracking-[0.1em] text-muted-foreground">
                  <th className="px-3 py-3 font-semibold">Task</th>
                  <th className="px-3 py-3 font-semibold">Project</th>
                  <th className="px-3 py-3 font-semibold">Assignee</th>
                  <th className="px-3 py-3 font-semibold">Status</th>
                  <th className="px-3 py-3 font-semibold">Created</th>
                </tr>
              </thead>
              <tbody>
                {(drafts?.taskDrafts ?? []).map((draft) => (
                  <tr key={draft.id} className="border-b border-border/70 last:border-0">
                    <td className="px-3 py-3 text-sm font-medium text-foreground">{draft.title}</td>
                    <td className="px-3 py-3 text-xs text-muted-foreground">{draft.projectCode ? `${draft.projectCode} · ` : ""}{draft.projectName}</td>
                    <td className="px-3 py-3 text-xs text-muted-foreground">{draft.assigneeName ?? "Unassigned"}</td>
                    <td className="px-3 py-3"><span className="inline-flex rounded-full bg-muted px-2.5 py-1 text-[10px] font-semibold text-foreground">{taskStatusLabel(draft.status)}</span></td>
                    <td className="px-3 py-3 text-xs text-muted-foreground">{formatDate(draft.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      <SectionCard
        title="Project drafts"
        description="AI-prepared project drafts you created. Project creation only happens after explicit confirmation in the assistant."
      >
        {loading && !drafts ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading project drafts...
          </div>
        ) : drafts && drafts.projectDrafts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
            <FolderKanban className="mx-auto h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <p className="mt-3 text-sm font-medium text-foreground">No project drafts yet</p>
            <p className="mt-1 text-xs text-muted-foreground">Project drafts you prepare in the AI Assistant will appear here.</p>
            <Link href="/assistant" className="mt-4 inline-flex text-xs font-semibold text-action-teal hover:underline">Open AI Assistant</Link>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-collapse text-left">
              <thead>
                <tr className="border-b border-border text-[11px] uppercase tracking-[0.1em] text-muted-foreground">
                  <th className="px-3 py-3 font-semibold">Project</th>
                  <th className="px-3 py-3 font-semibold">Project code</th>
                  <th className="px-3 py-3 font-semibold">Status</th>
                  <th className="px-3 py-3 font-semibold">Created</th>
                </tr>
              </thead>
              <tbody>
                {(drafts?.projectDrafts ?? []).map((draft) => (
                  <tr key={draft.id} className="border-b border-border/70 last:border-0">
                    <td className="px-3 py-3 text-sm font-medium text-foreground">{draft.name}</td>
                    <td className="px-3 py-3 text-xs text-muted-foreground">{draft.projectCode ?? "—"}</td>
                    <td className="px-3 py-3"><span className="inline-flex rounded-full bg-muted px-2.5 py-1 text-[10px] font-semibold text-foreground">{projectStatusLabel(draft.status)}</span></td>
                    <td className="px-3 py-3 text-xs text-muted-foreground">{formatDate(draft.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
    </div>
  );
}
