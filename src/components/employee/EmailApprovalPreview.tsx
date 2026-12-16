import { Mail, ShieldCheck } from "lucide-react";
import { StatusBadge } from "@/components/employee/StatusBadge";
import {
  type EmailReviewPreview,
  type EmailStatusPresentation,
} from "@/lib/employee/approvalPresentation";
import { approvalStatusTone, type ApprovalRecord } from "@/lib/employee/reviewData";

interface EmailApprovalPreviewProps {
  approval: ApprovalRecord;
  preview: EmailReviewPreview;
  statusPresentation: EmailStatusPresentation;
}

function RecipientList({ label, values }: { label: string; values: string[] }) {
  if (values.length === 0) return null;

  return (
    <div className="min-w-0">
      <dt className="font-semibold text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-all text-foreground">{values.join(", ")}</dd>
    </div>
  );
}

export function EmailApprovalPreview({
  approval,
  preview,
  statusPresentation,
}: EmailApprovalPreviewProps) {
  return (
    <section
      aria-label="Email approval preview"
      className="mt-4 overflow-hidden rounded-xl border border-border bg-surface"
    >
      <div className="flex flex-col gap-2 border-b border-border px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Mail className="h-4 w-4 shrink-0 text-action-teal" aria-hidden="true" />
          <h4 className="text-xs font-semibold text-foreground">Email message preview</h4>
          <span className="text-[11px] text-muted-foreground">{approval.ref}</span>
        </div>
        <StatusBadge tone={approvalStatusTone(approval.status)}>
          {statusPresentation.label}
        </StatusBadge>
      </div>

      <div className="space-y-3 p-3">
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {statusPresentation.explanation}
        </p>

        <dl className="grid gap-3 text-[11px] text-muted-foreground sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="font-semibold text-muted-foreground">From</dt>
            <dd className="mt-0.5 break-all text-foreground">{preview.from}</dd>
          </div>
          <RecipientList label="To" values={preview.to} />
          <RecipientList label="CC" values={preview.cc} />
          <RecipientList label="BCC" values={preview.bcc} />
          <div className="min-w-0 sm:col-span-2">
            <dt className="font-semibold text-muted-foreground">Subject</dt>
            <dd className="mt-0.5 break-words text-foreground">{preview.subject}</dd>
          </div>
          {preview.reason ? (
            <div className="min-w-0 sm:col-span-2">
              <dt className="font-semibold text-muted-foreground">Reason</dt>
              <dd className="mt-0.5 whitespace-pre-wrap break-words text-foreground">
                {preview.reason}
              </dd>
            </div>
          ) : null}
        </dl>

        <div>
          <h5 className="text-[11px] font-semibold text-foreground">Full message</h5>
          <pre
            aria-label="Full email message"
            className="mt-1 max-h-none overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background p-3 font-sans text-[11px] leading-relaxed text-foreground"
          >
            {preview.body}
          </pre>
        </div>

        <div className="flex items-start gap-2 border-t border-border pt-3">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-action-teal" aria-hidden="true" />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Read-only preview from the saved approval. Nothing is sent by opening this message; a
            decision must be recorded through the approval workflow.
          </p>
        </div>
      </div>
    </section>
  );
}
