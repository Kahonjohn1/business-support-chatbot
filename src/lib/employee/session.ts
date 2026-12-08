import { connection } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { MARQUE_TECHNOLOGIES_COMPANY_ID } from "./companyInvitations";
import { isEmployeeInviteUser } from "./invitationOnboarding";
import { resolveEmployeeSessionRole, type EmployeeRole } from "./roles";

export interface EmployeeSession {
  user: {
    id: string;
    email: string | null;
    name: string;
    role: EmployeeRole;
  };
}

export async function getEmployeeSession(): Promise<EmployeeSession | null> {
  await connection();
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;

  if (error || !claims?.sub) return null;
  if (
    isEmployeeInviteUser({
      user_metadata: claims.user_metadata as Record<string, unknown> | undefined,
    })
  ) {
    return null;
  }

  const { data: profile, error: profileError } = await supabase
    .from("employee_profiles")
    .select("full_name, role, status")
    .eq("id", claims.sub)
    .maybeSingle();

  if (profileError || !profile) return null;

  const { data: membership, error: membershipError } = await supabase
    .from("company_memberships")
    .select("company_id, role, status")
    .eq("company_id", MARQUE_TECHNOLOGIES_COMPANY_ID)
    .eq("user_id", claims.sub)
    .eq("status", "active")
    .maybeSingle();

  if (membershipError) return null;

  const role = resolveEmployeeSessionRole(
    profile,
    membership
      ? {
          companyId: membership.company_id,
          role: membership.role,
          status: membership.status,
        }
      : null,
    MARQUE_TECHNOLOGIES_COMPANY_ID
  );
  if (!role) return null;

  const metadata = claims.user_metadata as Record<string, unknown> | undefined;
  const metadataName = typeof metadata?.full_name === "string" ? metadata.full_name : null;
  const profileName = typeof profile.full_name === "string" ? profile.full_name : "";
  const email = typeof claims.email === "string" ? claims.email : null;
  const name = profileName.trim() || metadataName?.trim() || email?.split("@")[0] || "Employee";

  return {
    user: {
      id: claims.sub,
      email,
      name,
      role,
    },
  };
}
