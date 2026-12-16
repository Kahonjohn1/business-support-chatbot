"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ClipboardList, Loader2, RefreshCw } from "lucide-react";
import { SectionCard } from "@/components/employee/SectionCard";
import { StatusBadge } from "@/components/employee/StatusBadge";
import type { ApprovalStatus } from "@/lib/employee/operationalTypes";
import type { MyRequestListItem, MyRequestsResult } from "@/lib/employee/myRequests";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

const approvalStatuses = new Set([
  "pending",
  "approved",
  "rejected",
  "executing",
  "executed",
  "expired",
  "failed",
]);

function statusTone(status: ApprovalStatus) {
  if (status === "approved" || status === "executed") return "success" as const;
  if (status === "rejected" || status === "failed") return "danger" as const;
  if (status === "executing") return "info" as const;
  if (status === "expired") return "neutral" as const;
  return "warning" as const;
}

function parseRequests(value: unknown): MyRequestsResult | null {
  if (!isRecord(value) || !Array.isArray(value.requests)) return null;
  const requests: MyRequestListItem[] = [];
  for (const item of value.requests) {
    if (
      !isRecord(item) || item.kind !== "request" || typeof item.id !== "string" ||
      typeof item.reference !== "string" || typeof item.requestType !== "string" ||
      typeof item.summary !== "string" || typeof item.submittedAt !== "string" ||
      typeof item.approvalStatus !== "string" || !approvalStatuses.has(item.approvalStatus) ||
      typeof item.approvalStatusLabel !== "string" ||
      (item.decisionBy !== null && typeof item.decisionBy !== "string") ||
      (item.decisionAt !== null && typeof item.decisionAt !== "string") ||
      typeof item.decisionLabel !== "string" || typeof item.executionStatusLabel !== "string" ||
      (item.executionStartedAt !== null && typeof item.executionStartedAt !== "string") ||
      (item.executionCompletedAt !== null && typeof item.executionCompletedAt !== "string") ||
      (item.resultDetails !== null && typeof item.resultDetails !== "string") ||
      (item.failureReason !== null && typeof item.failureReason !== "string")
    ) return null;
    requests.push(item as unknown as MyRequestListItem);
  }
  return { requests };
}

export function RequestsWorkspace() {
  const [requests, setRequests] = useState<MyRequestsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchRequests = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch("/api/employee/requests", { cache: "no-store", signal });
    const payload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.error === "string" ? payload.error : "Requests could not be loaded.";
      throw new Error(message);
    }
    const parsed = parseRequests(payload);
    if (!parsed) throw new Error("Requests could not be loaded.");
    return parsed;
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setRequests(await fetchRequests());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Requests could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [fetchRequests]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        setRequests(await fetchRequests(controller.signal));
      } catch (caught) {
        if (!controller.signal.aborted) {
          setError(caught instanceof Error ? caught.message : "Requests could not be loaded.");
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [fetchRequests]);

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
              <p className="text-sm font-semibold text-foreground">Could not load requests</p>
              <p className="mt-1 text-xs text-muted-foreground">{error}</p>
            </div>
          </div>
        </div>
      ) : null}

      <SectionCard
        title="Submitted requests"
        description="Approval requests submitted through the AI Assistant. Execution happens only after approval."
      >
        {loading && !requests ? (
          <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading submitted requests...
          </div>
        ) : requests && requests.requests.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
            <ClipboardList className="mx-auto h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <p className="mt-3 text-sm font-medium text-foreground">No requests yet</p>
            <p className="mt-1 text-xs text-muted-foreground">Requests you submit in the AI Assistant will appear here with their results.</p>
            <Link href="/assistant" className="mt-4 inline-flex text-xs font-semibold text-action-teal hover:underline">Open AI Assistant</Link>
          </div>
        ) : (
          <div className="space-y-4">
            {(requests?.requests ?? []).map((request) => (
              <article key={request.id} className="rounded-xl border border-border bg-surface p-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">{request.requestType}</p>
                    <p className="mt-1 text-sm font-medium text-foreground">{request.summary}</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Submitted {formatDate(request.submittedAt)} · {request.reference}
                    </p>
                  </div>
                  <StatusBadge tone={statusTone(request.approvalStatus)}>{request.approvalStatusLabel}</StatusBadge>
                </div>
                <dl className="mt-4 grid gap-3 border-t border-border pt-4 text-xs sm:grid-cols-3">
                  <div>
                    <dt className="font-semibold text-foreground">Reviewer decision</dt>
                    <dd className="mt-1 text-muted-foreground">
                      {request.decisionBy || request.decisionAt
                        ? `${request.decisionBy ?? "Reviewer"}${request.decisionAt ? ` · ${formatDate(request.decisionAt)}` : ""}`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-foreground">Execution status</dt>
                    <dd className="mt-1 text-muted-foreground">{request.executionStatusLabel}</dd>
                  </div>
                  <div>
                    <dt className="font-semibold text-foreground">Executed</dt>
                    <dd className="mt-1 text-muted-foreground">{formatDate(request.executionCompletedAt || request.executionStartedAt)}</dd>
                  </div>
                </dl>
                {request.failureReason || request.resultDetails ? (
                  <div className="mt-4 rounded-lg border border-border bg-muted/40 p-3">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
                      {request.failureReason ? "Error details" : "Result details"}
                    </p>
                    <p className="mt-1 break-words text-xs text-foreground">
                      {request.failureReason ?? request.resultDetails}
                    </p>
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </SectionCard>
    </div>
  );
}
