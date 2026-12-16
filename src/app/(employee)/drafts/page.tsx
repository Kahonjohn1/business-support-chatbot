import type { Metadata } from "next";
import { PageHeader } from "@/components/employee/PageHeader";
import { DraftsWorkspace } from "@/components/employee/DraftsWorkspace";
import { requireEmployee } from "@/lib/employee/access";

export const metadata: Metadata = {
  title: "My Drafts",
};

export default async function DraftsPage() {
  await requireEmployee();

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="AI drafts"
        title="My drafts"
        description="Review your AI-prepared task and project drafts. Drafts stay private to your account."
      />
      <DraftsWorkspace />
    </div>
  );
}
