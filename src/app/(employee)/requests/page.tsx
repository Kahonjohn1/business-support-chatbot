import type { Metadata } from "next";
import { PageHeader } from "@/components/employee/PageHeader";
import { RequestsWorkspace } from "@/components/employee/RequestsWorkspace";
import { requireEmployee } from "@/lib/employee/access";

export const metadata: Metadata = {
  title: "My Requests",
};

export default async function RequestsPage() {
  await requireEmployee();

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="AI requests"
        title="My requests & results"
        description="Track the requests you submitted, their approval decisions, execution status, and outcomes. Only your own requests are shown."
      />
      <RequestsWorkspace />
    </div>
  );
}
