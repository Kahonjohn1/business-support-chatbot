import type { Metadata } from "next";
import { connection } from "next/server";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { EmailAccountsPanel } from "@/components/employee/EmailAccountsPanel";
import { PageHeader } from "@/components/employee/PageHeader";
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
        description="Manage email connections and see other integrations when they are ready to connect."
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

      <SectionCard title="More integrations">
        <p className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted-foreground">
          More integrations coming soon. Available integrations will appear here when they are ready to connect.
        </p>
      </SectionCard>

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
              Connection status, sync times, and failures will appear here only when backed by a
              real integration service.
            </p>
          </div>
        </div>
      </SectionCard>
    </div>
  );
}
