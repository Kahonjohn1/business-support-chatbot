import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  acceptMarqueInvitation,
  MARQUE_TECHNOLOGIES_COMPANY_ID,
} from "../src/lib/employee/companyInvitations.ts";
import { hasPermission, resolveEmployeeSessionRole } from "../src/lib/employee/roles.ts";

const activeAdminProfile = { role: "admin", status: "active" };

function membership(
  role: string,
  status: string,
  companyId = MARQUE_TECHNOLOGIES_COMPANY_ID
) {
  return { companyId, role, status };
}

test("pending elevated-role membership cannot create an employee admin session", () => {
  const role = resolveEmployeeSessionRole(
    activeAdminProfile,
    membership("admin", "invited"),
    MARQUE_TECHNOLOGIES_COMPANY_ID
  );

  assert.equal(role, null);
  assert.equal(role !== null && hasPermission(role, "employees:invite"), false);
});

test("active company membership and the matching employee role retain admin access", () => {
  const role = resolveEmployeeSessionRole(
    activeAdminProfile,
    membership("admin", "active"),
    MARQUE_TECHNOLOGIES_COMPANY_ID
  );

  assert.equal(role, "admin");
  assert.equal(role !== null && hasPermission(role, "employees:invite"), true);
});

test("accepting a pending invitation enables access only after membership activation", async () => {
  let status = "invited";
  const client = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      assert.equal(name, "accept_company_invitation");
      assert.deepEqual(args, { p_company_id: MARQUE_TECHNOLOGIES_COMPANY_ID });
      status = "active";
      return { data: true, error: null };
    },
  } as unknown as SupabaseClient;

  assert.equal(
    resolveEmployeeSessionRole(
      activeAdminProfile,
      membership("admin", status),
      MARQUE_TECHNOLOGIES_COMPANY_ID
    ),
    null
  );

  assert.equal(await acceptMarqueInvitation(client), true);
  const role = resolveEmployeeSessionRole(
    activeAdminProfile,
    membership("admin", status),
    MARQUE_TECHNOLOGIES_COMPANY_ID
  );

  assert.equal(role, "admin");
  assert.equal(role !== null && hasPermission(role, "employees:invite"), true);
});

test("an active membership in another company cannot authorize a Marque session", () => {
  const role = resolveEmployeeSessionRole(
    activeAdminProfile,
    membership("admin", "active", "other-company-id"),
    MARQUE_TECHNOLOGIES_COMPANY_ID
  );

  assert.equal(role, null);
  assert.equal(role !== null && hasPermission(role, "employees:invite"), false);
});

test("employee profile permissions cannot exceed the active membership role", () => {
  const role = resolveEmployeeSessionRole(
    activeAdminProfile,
    membership("operator", "active"),
    MARQUE_TECHNOLOGIES_COMPANY_ID
  );

  assert.equal(role, "staff");
  assert.equal(role !== null && hasPermission(role, "employees:invite"), false);
});
