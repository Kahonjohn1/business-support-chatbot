import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

const migrationUrl = new URL(
  "../supabase/migrations/20261208000000_secure_employee_profile_membership_authorization.sql",
  import.meta.url
);
const taskDelegationMigrationUrl = new URL(
  "../supabase/migrations/20261125020000_employee_task_delegation.sql",
  import.meta.url
);

async function migrationSql(): Promise<string> {
  return readFile(migrationUrl, "utf8");
}

function currentEmployeeRoleFunction(migration: string): string {
  const match = migration.match(
    /create or replace function public\.current_employee_role\(\)[\s\S]*?\$function\$;/i
  );
  assert.ok(match, "current_employee_role() definition is missing");
  return match[0];
}

test("pending Admin invitations cannot produce an employee role", async () => {
  const roleFunction = currentEmployeeRoleFunction(await migrationSql());

  assert.match(roleFunction, /ep\.status = 'active'/i);
  assert.match(roleFunction, /cm\.status = 'active'/i);
  assert.doesNotMatch(roleFunction, /cm\.status\s*=\s*'invited'/i);
  assert.match(
    roleFunction,
    /cm\.company_id = '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid/i
  );
  assert.match(roleFunction, /ep\.id = \(select auth\.uid\(\)\)/i);
});

test("active Admin membership preserves the Admin and Manager profile roles", async () => {
  const roleFunction = currentEmployeeRoleFunction(await migrationSql());

  assert.match(
    roleFunction,
    /when cm\.role in \([\s\S]*?'owner'::public\.company_role,[\s\S]*?'admin'::public\.company_role[\s\S]*?\) then ep\.role/i
  );
});

test("active lower-role memberships cap database privileges", async () => {
  const roleFunction = currentEmployeeRoleFunction(await migrationSql());

  assert.match(
    roleFunction,
    /when cm\.role = 'operator'::public\.company_role then[\s\S]*?when ep\.role = 'viewer'::public\.employee_role then ep\.role[\s\S]*?else 'staff'::public\.employee_role/i
  );
  assert.match(
    roleFunction,
    /when cm\.role = 'viewer'::public\.company_role then\s+'viewer'::public\.employee_role/i
  );
});

test("membership in another company cannot authorize Marque employee access", async () => {
  const roleFunction = currentEmployeeRoleFunction(await migrationSql());

  assert.match(
    roleFunction,
    /cm\.company_id = '3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80'::uuid/i
  );
  assert.match(roleFunction, /join public\.company_memberships as cm/i);
});

test("employee-profile policies require the secured role helper", async () => {
  const migration = await migrationSql();
  const delegationMigration = await readFile(taskDelegationMigrationUrl, "utf8");

  assert.match(
    migration,
    /drop policy if exists "Managers and admins can read employee profiles"/i
  );
  assert.match(
    migration,
    /create policy "Employees can read their own profile"[\s\S]*?\(select auth\.uid\(\)\) = id[\s\S]*?current_employee_role\(\) is not null/i
  );
  assert.match(
    migration,
    /create policy "Admins can update employee profiles"[\s\S]*?current_employee_role\(\) = 'admin'::public\.employee_role[\s\S]*?with check[\s\S]*?current_employee_role\(\) = 'admin'::public\.employee_role/i
  );
  assert.match(
    delegationMigration,
    /create policy "Authorised task managers can read active company employees"[\s\S]*?public\.can_assign_task_to\(id\)/i
  );
  assert.match(
    delegationMigration,
    /function public\.can_assign_task_to\([\s\S]*?public\.current_employee_role\(\) in \([\s\S]*?'manager'::public\.employee_role[\s\S]*?'admin'::public\.employee_role[\s\S]*?manager_membership\.status = 'active'/i
  );
});

test("the helper is secured without widening table grants or allowing unknown permissive policies", async () => {
  const migration = await migrationSql();

  assert.match(
    migration,
    /security definer[\s\S]*?set search_path = ''/i
  );
  assert.match(
    migration,
    /alter function public\.current_employee_role\(\) owner to postgres/i
  );
  assert.match(
    migration,
    /revoke all on function public\.current_employee_role\(\)\s+from public, anon, authenticated, service_role/i
  );
  assert.match(
    migration,
    /grant execute on function public\.current_employee_role\(\) to authenticated/i
  );
  assert.match(
    migration,
    /revoke all on table public\.employee_profiles from public, anon/i
  );
  assert.match(
    migration,
    /from pg_catalog\.pg_policies[\s\S]*?permissive = 'PERMISSIVE'[\s\S]*?policyname not in/i
  );
  assert.doesNotMatch(migration, /grant (?:all|select|update).*public\.employee_profiles/i);
});
