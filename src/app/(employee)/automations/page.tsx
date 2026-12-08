import type { Metadata } from "next";
import { Workflow } from "lucide-react";
import { PageHeader } from "@/components/employee/PageHeader";
import { PreviewButton } from "@/components/employee/PreviewButton";
import { SectionCard } from "@/components/employee/SectionCard";
import { requirePermission } from "@/lib/employee/access";

export const metadata: Metadata = {
  title: "Automations",
};

export default async function AutomationsPage() {
  await requirePermission("automations:manage");

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Workflow operations"
        title="Automations"
        description="Automation workflows are not yet available in this workspace."
        actions={<PreviewButton icon={Workflow}>New automation</PreviewButton>}
      />

      <SectionCard
        title="Workflow library"
        bodyClassName="p-4 sm:p-5"
      >
        <div className="flex min-h-56 flex-col items-center justify-center rounded-xl border border-dashed border-border px-6 py-10 text-center">
          <Workflow className="mb-3 h-8 w-8 text-muted-foreground" aria-hidden="true" />
          <p className="text-sm font-semibold text-foreground">
            No automations configured yet.
          </p>
          <p className="mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
            Automation workflows will appear here when they are implemented and configured.
          </p>
        </div>
      </SectionCard>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_360px]">
        <SectionCard
          title="Operational guidance"
          description="Suggested controls for the future automation system."
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-xl border border-border bg-background p-4">
              <p className="text-xs font-semibold text-foreground">Human approval gates</p>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                Require review before workflows publish customer-facing content or change access.
              </p>
            </div>
            <div className="rounded-xl border border-border bg-background p-4">
              <p className="text-xs font-semibold text-foreground">Failure visibility</p>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                Surface failed runs, retries, and owners in the activity timeline.
              </p>
            </div>
          </div>
        </SectionCard>
      </div>
    </div>
  );
}
