import type { Metadata } from "next";
import { connection } from "next/server";
import { Plug, RefreshCw, ShieldCheck } from "lucide-react";
import { integrations } from "@/lib/employee/mockData";
import { EmailAccountsPanel } from "@/components/employee/EmailAccountsPanel";
import { IntegrationCard } from "@/components/employee/IntegrationCard";
import { PageHeader } from "@/components/employee/PageHeader";
import { PreviewButton } from "@/components/employee/PreviewButton";
import { SectionCard } from "@/components/employee/SectionCard";
import { getActiveCompanyId, listEmailAccounts } from "@/lib/email/accounts";
import { isEmailProviderConfigured } from "@/lib/email/config";
import { EMAIL_PROVIDER_ADAPTERS } from "@/lib/email/providers";
import { EMAIL_PROVIDER_IDS } from "@/lib/email/types";
import { requireEmployee } from "@/lib/employee/access";
import { hasPermission } from "@/lib/employee/roles";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Integrations",
};

interface IntegrationsPageProps {
  searchParams: Promise<{ email?: string | string[] }>;
}

export default async function IntegrationsPage({ searchParams }: IntegrationsPageProps) {
  await connection();
  const { user } = await requireEmployee();
  const params = await searchParams;
  const status = typeof params.email === "string" ? params.email : undefined;
  const connectedCount = integrations.filter((item) => item.status === "Connected").length;
  const attentionCount = integrations.filter((item) => item.status === "Needs attention").length;
  const supabase = await createClient();
  const companyId = await getActiveCompanyId(supabase, user.id);
  const accounts = companyId ? await listEmailAccounts(supabase, user.id, companyId) : [];
  const providers = EMAIL_PROVIDER_IDS.map((id) => ({
    id,
    label: EMAIL_PROVIDER_ADAPTERS[id].label,
    configured: isEmailProviderConfigured(id),
  }));

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Connected systems"
        title="Integrations"
        description="Preview the system map for delivery, communication, data, and AI providers used across Marque."
        actions={<PreviewButton icon={Plug}>Add integration</PreviewButton>}
      />

      <SectionCard
        title="Operational email accounts"
        description="Connected mailboxes are available to the AI assistant for approval-gated email drafts."
      >
        <EmailAccountsPanel
          accounts={accounts}
          providers={providers}
          canSend={hasPermission(user.role, "emails:send")}
          canShare={hasPermission(user.role, "emails:share")}
          status={status}
        />
      </SectionCard>

      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-border bg-surface p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">Available integrations</p>
          <p className="mt-2 text-2xl font-semibold text-foreground">
            {String(integrations.length).padStart(2, "0")}
          </p>
          <p className="mt-2 text-[11px] text-muted-foreground">Illustrative system catalogue</p>
        </div>
        <div className="rounded-2xl border border-border bg-surface p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">Connected</p>
          <p className="mt-2 text-2xl font-semibold text-foreground">
            {String(connectedCount).padStart(2, "0")}
          </p>
          <p className="mt-2 text-[11px] text-muted-foreground">Status preview only</p>
        </div>
        <div className="rounded-2xl border border-border bg-surface p-4 shadow-xs">
          <p className="text-xs text-muted-foreground">Needs attention</p>
          <p className="mt-2 text-2xl font-semibold text-foreground">
            {String(attentionCount).padStart(2, "0")}
          </p>
          <p className="mt-2 text-[11px] text-muted-foreground">Review before production use</p>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {integrations.map((integration) => (
          <IntegrationCard key={integration.id} integration={integration} />
        ))}
      </div>

      <SectionCard
        title="Connection posture"
        description="Requirements for the eventual operational integration layer."
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex gap-2.5">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-action-teal" aria-hidden="true" />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Connections must use scoped credentials, least-privilege permissions, and auditable
              ownership records.
            </p>
          </div>
          <div className="flex gap-2.5">
            <RefreshCw className="mt-0.5 h-4 w-4 shrink-0 text-action-teal" aria-hidden="true" />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Sync status, timestamps, and failures will require a real integration service before
              these cards become live.
            </p>
          </div>
        </div>
      </SectionCard>
    </div>
  );
}
