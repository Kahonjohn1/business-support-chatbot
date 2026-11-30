import type { Metadata } from "next";
import { connection } from "next/server";
import { EmailAccountsPanel } from "@/components/employee/EmailAccountsPanel";
import { PageHeader } from "@/components/employee/PageHeader";
import { SectionCard } from "@/components/employee/SectionCard";
import {
  getActiveCompanyId,
  listEmailAccounts,
} from "@/lib/email/accounts";
import { isEmailProviderConfigured } from "@/lib/email/config";
import { EMAIL_PROVIDER_ADAPTERS } from "@/lib/email/providers";
import { EMAIL_PROVIDER_IDS } from "@/lib/email/types";
import { requireEmployee } from "@/lib/employee/access";
import { hasPermission } from "@/lib/employee/roles";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Account settings",
};

interface SettingsPageProps {
  searchParams: Promise<{ email?: string | string[] }>;
}

export default async function SettingsPage({ searchParams }: SettingsPageProps) {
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
        eyebrow="Employee account"
        title="Account settings"
        description="Connect the mailboxes that the AI assistant may draft from. Tokens stay server-side, and every send requires human approval before delivery."
      />

      <SectionCard
        title="Email accounts"
        description="Gmail, Outlook, and Zoho use the same provider-neutral connection flow. A mailbox is shown as connected only after OAuth succeeds."
      >
        <EmailAccountsPanel
          accounts={accounts}
          providers={providers}
          canSend={hasPermission(user.role, "emails:send")}
          canShare={hasPermission(user.role, "emails:share")}
          status={status}
        />
      </SectionCard>
    </div>
  );
}
