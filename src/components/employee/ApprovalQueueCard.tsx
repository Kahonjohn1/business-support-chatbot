import { ChevronDown, Clock3, ShieldCheck, UserRound } from "lucide-react";
import { AvatarWithName } from "@/components/employee/Avatar";
import { ApprovalDecisionActions } from "@/components/employee/ApprovalDecisionActions";
import { EmailApprovalPreview } from "@/components/employee/EmailApprovalPreview";
import { StatusBadge } from "@/components/employee/StatusBadge";
import {
  emailStatusPresentation,
  statusAccent,
  statusExplanation,
} from "@/lib/employee/approvalPresentation";
import { approvalStatusTone, type ApprovalRecord } from "@/lib/employee/reviewData";

interface ApprovalQueueCardProps {
  approval: ApprovalRecord;
  canDecide: boolean;
  isOwnRequest: boolean;
}

function DetailList({
  entries,
  emptyLabel,
}: {
  entries: { label: string; value: string; multiline?: boolean }[];
  emptyLabel: string;
}) {
  if (entries.length === 0) {
    return <p className="text-[11px] text-muted-foreground">{emptyLabel}</p>;
  }

  return (
    <dl className="grid gap-x-5 gap-y-3 text-[11px] sm:grid-cols-2">
      {entries.map((entry) => (
        <div key={entry.label} className="min-w-0">
          <dt className="font-semibold text-muted-foreground">{entry.label}</dt>
          <dd
            className={`mt-0.5 break-words text-foreground ${
              entry.multiline ? "whitespace-pre-wrap leading-relaxed" : ""
            }`}
          >
            {entry.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function ApprovalQueueCard({ approval, canDecide, isOwnRequest }: ApprovalQueueCardProps) {
  const { presentation } = approval;
  const emailStatus = emailStatusPresentation(approval.status, approval.executionResultLabel);

  return (
    <article
      className={`rounded-xl border border-border border-l-4 bg-background p-4 ${statusAccent(
        approval.status
      )}`}
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={approvalStatusTone(approval.status)}>
              {presentation.emailPreview ? emailStatus.label : approval.statusLabel}
            </StatusBadge>
            <span className="text-[11px] font-medium text-muted-foreground">{approval.ref}</span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              {presentation.requestType}
            </span>
          </div>

          <h3 className="mt-2 text-sm font-semibold leading-snug text-foreground">
            {presentation.headline}
          </h3>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {presentation.emailPreview ? emailStatus.explanation : statusExplanation(approval.status)}
          </p>

          <dl className="mt-4 grid gap-3 text-[11px] text-muted-foreground sm:grid-cols-2">
            <div className="flex items-start gap-2">
              <UserRound className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <dt className="font-semibold text-foreground">Requester</dt>
                <dd className="mt-0.5 break-all">
                  {approval.requesterLabel}
                  {approval.requestedBy ? ` · ${approval.requestedBy}` : ""}
                </dd>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Clock3 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <div>
                <dt className="font-semibold text-foreground">Submitted and expiry</dt>
                <dd className="mt-0.5">
                  {approval.createdLabel} · expires {approval.expiresLabel}
                </dd>
              </div>
            </div>
            <div className="flex items-start gap-2 sm:col-span-2">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <dt className="font-semibold text-foreground">Request reference</dt>
                <dd className="mt-0.5 break-all">
                  {approval.requestId}
                  {approval.conversationId ? ` · conversation ${approval.conversationId}` : ""}
                  {approval.taskId ? ` · task ${approval.taskId}` : ""}
                </dd>
              </div>
            </div>
          </dl>

          {presentation.emailPreview ? (
            <EmailApprovalPreview
              approval={approval}
              preview={presentation.emailPreview}
              statusPresentation={emailStatus}
            />
          ) : null}

          <details className="group mt-4 rounded-lg border border-border bg-muted/40">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-3 py-2 text-[11px] font-semibold text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
              View full request details
              <ChevronDown
                className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>
            <div className="space-y-4 border-t border-border px-3 py-3">
              <div>
                <h4 className="text-[11px] font-semibold text-foreground">Requested action</h4>
                <div className="mt-2">
                  <DetailList entries={presentation.actionEntries} emptyLabel="No action fields were recorded." />
                </div>
              </div>
              <div>
                <h4 className="text-[11px] font-semibold text-foreground">Relevant details</h4>
                <div className="mt-2">
                  <DetailList entries={presentation.detailEntries} emptyLabel="No additional details were recorded." />
                </div>
              </div>
              <div className="grid gap-2 text-[11px] text-muted-foreground sm:grid-cols-2">
                <p>Decision {approval.decisionLabel}</p>
                <p>Execution {approval.executionLabel}</p>
                <p className="break-all sm:col-span-2">Result {approval.executionResultLabel}</p>
              </div>
              {approval.failureReason ? (
                <p className="rounded-lg bg-danger-subtle px-3 py-2 text-[11px] font-medium text-danger">
                  Failure: {approval.failureReason}
                </p>
              ) : null}
              {presentation.technicalPayload ? (
                <pre className="overflow-x-auto rounded-lg bg-background p-3 text-[11px] leading-relaxed text-muted-foreground">
                  {presentation.technicalPayload}
                </pre>
              ) : null}
              {approval.rawArguments && !presentation.technicalPayload ? (
                <pre className="overflow-x-auto rounded-lg bg-background p-3 text-[11px] leading-relaxed text-muted-foreground">
                  {approval.rawArguments}
                </pre>
              ) : null}
              <pre className="overflow-x-auto rounded-lg bg-background p-3 text-[11px] leading-relaxed text-muted-foreground">
                {approval.detailsLabel}
              </pre>
            </div>
          </details>

          <div className="mt-3">
            <AvatarWithName
              name={approval.requesterLabel}
              meta={`Requested by user ${approval.requestedBy ?? "unknown"}`}
            />
          </div>
        </div>

        <div className="flex shrink-0 flex-col items-stretch gap-2">
          {canDecide ? (
            <ApprovalDecisionActions approvalId={approval.id} approvalRef={approval.ref} />
          ) : null}
          {isOwnRequest ? (
            <p className="max-w-xs text-right text-[11px] text-muted-foreground">
              You cannot approve your own request.
            </p>
          ) : null}
          {!canDecide && !isOwnRequest && approval.status !== "pending" ? (
            <p className="max-w-xs text-right text-[11px] text-muted-foreground">
              This request has already been resolved.
            </p>
          ) : null}
        </div>
      </div>
    </article>
  );
}
