import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { Client as PgClient } from "pg";
import {
  parseAiProjectCreationClaim,
  parseAiProjectCreationExecution,
  parseAiProjectCreationReclaim,
  parseAiProjectRecord,
  parsePreparedAiProjectDraft,
  type AiProjectCreationClaim,
  type AiProjectRecord,
  type PreparedAiProjectDraft,
} from "../../src/lib/employee/aiProjectCreationContracts.ts";

const { Client } = pg;

export const MARQUE_COMPANY_ID = "3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80";

export type EmployeeRole = "viewer" | "staff" | "manager" | "admin";
export type CompanyRole = "owner" | "admin" | "operator" | "viewer" | "customer";

export interface EmployeeFixture {
  userId: string;
  email: string;
  companyId: string;
  employeeRole: EmployeeRole;
  companyRole: CompanyRole;
}

export interface EmployeeFixtureOptions {
  employeeRole?: EmployeeRole;
  companyRole?: CompanyRole;
  companyId?: string;
  email?: string;
}

interface IntegrationDatabaseConfig {
  connectionString: string;
  host: string;
  database: string;
}

export interface DraftRow {
  id: string;
  state: string;
  project_id: string | null;
  claim_token: string | null;
  lease_expires_at: Date | null;
}

export interface AuditRow {
  operation: string | null;
  outcome: string;
  replayed: string | null;
}

function fail(message: string): never {
  throw new Error(message);
}

function decodeUrlPart(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    fail(`${label} in INTEGRATION_DATABASE_URL is not valid URL encoding`);
  }
}

function getIntegrationDatabaseConfig(): IntegrationDatabaseConfig {
  const raw = process.env.INTEGRATION_DATABASE_URL;
  if (!raw) {
    fail(
      "INTEGRATION_DATABASE_URL is required. Use a disposable local PostgreSQL 17 database named marque_integration."
    );
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail("INTEGRATION_DATABASE_URL is not a valid URL");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    fail("INTEGRATION_DATABASE_URL must use postgres:// or postgresql://");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    fail(
      `Refusing non-local integration host "${host}". Only localhost, 127.0.0.1, or ::1 are allowed.`
    );
  }

  if (url.port && url.port !== "5432") {
    fail(`Refusing unexpected integration port "${url.port}". Use 5432.`);
  }

  if (decodeUrlPart(url.username, "username") !== "postgres") {
    fail("Refusing integration database: username must be postgres");
  }

  const database = decodeUrlPart(url.pathname.replace(/^\//, ""), "database name");
  if (database !== "marque_integration") {
    fail(
      `Refusing integration database "${database}". The database name must be exactly marque_integration.`
    );
  }

  if (url.hash) {
    fail("Refusing INTEGRATION_DATABASE_URL with a fragment");
  }

  for (const [key, value] of url.searchParams) {
    if (key !== "sslmode" || !["disable", "prefer"].includes(value)) {
      fail(
        `Refusing unexpected connection option "${key}=${value}". Only sslmode=disable or sslmode=prefer is allowed.`
      );
    }
  }

  return { connectionString: raw, host, database };
}

async function assertPostgres17(client: PgClient): Promise<void> {
  const { rows } = await client.query(
    "select current_setting('server_version_num')::int as version_num"
  );
  const major = Math.floor(rows[0].version_num / 10000);
  assert.equal(major, 17, `integration tests require PostgreSQL 17, got ${major}`);
}

export async function connectAdmin(): Promise<PgClient> {
  const config = getIntegrationDatabaseConfig();
  const client = new Client({
    connectionString: config.connectionString,
    application_name: "marque-postgres-integration-tests",
  });

  try {
    await client.connect();
    await assertPostgres17(client);
    await client.query("select set_config('search_path', 'public, extensions', false)");
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
}

export async function connectAsRole(role: "anon" | "authenticated"): Promise<PgClient> {
  const client = await connectAdmin();
  try {
    await client.query(`set role ${role}`);
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
}

export async function connectAsUser(
  userId: string,
  claims: Record<string, unknown> = {}
): Promise<PgClient> {
  const client = await connectAdmin();
  try {
    await client.query("select set_config('request.jwt.claim.sub', $1, false)", [userId]);
    await client.query("select set_config('request.jwt.claims', $1, false)", [
      JSON.stringify({
        sub: userId,
        role: "authenticated",
        is_anonymous: false,
        ...claims,
      }),
    ]);
    await client.query("set role authenticated");
    return client;
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  }
}

export function uniqueProjectCode(prefix = "INTG"): string {
  return `${prefix}-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
}

export async function createCompanyFixture(
  admin: PgClient,
  name = "Other Integration Company"
): Promise<string> {
  const companyId = randomUUID();
  await admin.query(
    "insert into public.companies (id, name, slug, created_by) values ($1, $2, $3, null)",
    [companyId, name, `other-${companyId}`]
  );
  return companyId;
}

export async function createEmployeeFixture(
  admin: PgClient,
  options: EmployeeFixtureOptions = {}
): Promise<EmployeeFixture> {
  const userId = randomUUID();
  const email = options.email ?? `integration-${userId}@example.test`;
  const employeeRole = options.employeeRole ?? "manager";
  const companyRole = options.companyRole ?? "admin";
  const companyId = options.companyId ?? MARQUE_COMPANY_ID;

  await admin.query(
    `insert into auth.users (
       id,
       email,
       raw_user_meta_data,
       raw_app_meta_data,
       invited_at
     )
     values ($1, $2, '{}'::jsonb, '{}'::jsonb, null)`,
    [userId, email]
  );

  await admin.query(
    `insert into public.employee_profiles (id, full_name, role, status)
     values ($1, $2, $3, 'active')`,
    [userId, `Integration ${userId.slice(0, 8)}`, employeeRole]
  );

  await admin.query(
    `insert into public.company_memberships (
       company_id,
       user_id,
       role,
       status,
       joined_at
     )
     values ($1, $2, $3, 'active', now())`,
    [companyId, userId, companyRole]
  );

  return { userId, email, companyId, employeeRole, companyRole };
}

export async function prepareDraft(
  client: PgClient,
  draft: PreparedAiProjectDraft["draft"]
): Promise<PreparedAiProjectDraft> {
  const { rows } = await client.query(
    `select public.prepare_ai_project_creation_draft($1, $2, $3, $4) as result`,
    [draft.name, draft.projectCode, draft.summary, draft.status]
  );
  const prepared = parsePreparedAiProjectDraft(rows[0]?.result);
  assert.ok(prepared, "prepare_ai_project_creation_draft returned an invalid draft");
  return prepared;
}

export async function claimDraft(
  client: PgClient,
  draftId: string,
  snapshotHash: string
): Promise<AiProjectCreationClaim> {
  const { rows } = await client.query(
    `select public.claim_ai_project_creation_draft($1, $2) as result`,
    [draftId, snapshotHash]
  );
  const claim = parseAiProjectCreationClaim(rows[0]?.result);
  assert.ok(claim, "claim_ai_project_creation_draft returned an invalid claim");
  return claim;
}

export async function reclaimDraft(
  client: PgClient,
  draftId: string,
  snapshotHash: string,
  staleClaimToken: string
): Promise<string | null> {
  const { rows } = await client.query(
    `select public.reclaim_ai_project_creation_draft($1, $2, $3) as result`,
    [draftId, snapshotHash, staleClaimToken]
  );
  if (rows[0]?.result === null || rows[0]?.result === undefined) {
    return null;
  }
  const token = parseAiProjectCreationReclaim(rows[0].result);
  assert.ok(token, "reclaim_ai_project_creation_draft returned an invalid claim token");
  return token;
}

export async function executeDraft(
  client: PgClient,
  draftId: string,
  snapshotHash: string,
  claimToken: string
): Promise<NonNullable<ReturnType<typeof parseAiProjectCreationExecution>>> {
  const { rows } = await client.query(
    `select public.execute_ai_project_creation_draft($1, $2, $3) as result`,
    [draftId, snapshotHash, claimToken]
  );
  const execution = parseAiProjectCreationExecution(rows[0]?.result);
  assert.ok(execution, "execute_ai_project_creation_draft returned an invalid execution");
  return execution;
}

export async function completeDraft(
  client: PgClient,
  draftId: string,
  snapshotHash: string,
  projectId: string
): Promise<boolean> {
  const { rows } = await client.query(
    `select public.complete_ai_project_creation_draft($1, $2, $3) as result`,
    [draftId, snapshotHash, projectId]
  );
  return rows[0]?.result === true;
}

export async function releaseDraft(
  client: PgClient,
  draftId: string,
  snapshotHash: string,
  claimToken: string
): Promise<boolean> {
  const { rows } = await client.query(
    `select public.release_ai_project_creation_draft($1, $2, $3) as result`,
    [draftId, snapshotHash, claimToken]
  );
  return rows[0]?.result === true;
}

export async function getDraftRow(
  admin: PgClient,
  draftId: string
): Promise<DraftRow> {
  const { rows } = await admin.query(
    `select id, state, project_id, claim_token, lease_expires_at
     from public.assistant_project_creation_drafts
     where id = $1`,
    [draftId]
  );
  assert.equal(rows.length, 1, "expected exactly one project draft row");
  return rows[0];
}

export async function expireDraftLease(
  admin: PgClient,
  draftId: string
): Promise<void> {
  const result = await admin.query(
    `update public.assistant_project_creation_drafts
     set lease_expires_at = now() - interval '1 second',
         updated_at = now()
     where id = $1`,
    [draftId]
  );
  assert.equal(result.rowCount, 1, "expected to expire exactly one draft lease");
}

export async function findProjectByCode(
  client: PgClient,
  userId: string,
  projectCode: string
): Promise<AiProjectRecord | null> {
  const { rows } = await client.query(
    `select id, project_code, name, status, progress_notes
     from public.projects
     where user_id = $1 and created_by = $1 and project_code = $2
     limit 1`,
    [userId, projectCode]
  );
  if (rows.length === 0) return null;

  const project = parseAiProjectRecord({
    id: rows[0].id,
    projectCode: rows[0].project_code,
    name: rows[0].name,
    summary: rows[0].progress_notes,
    status: rows[0].status,
  });
  assert.ok(project, "stored project did not match the application project contract");
  return project;
}

export async function countProjectsForCode(
  admin: PgClient,
  userId: string,
  projectCode: string
): Promise<number> {
  const { rows } = await admin.query(
    `select count(*)::int as count
     from public.projects
     where user_id = $1 and project_code = $2`,
    [userId, projectCode]
  );
  return rows[0].count;
}

export async function getAuditRows(
  admin: PgClient,
  userId: string,
  operation: string
): Promise<AuditRow[]> {
  const { rows } = await admin.query(
    `select operation, outcome, details ->> 'replayed' as replayed
     from public.audit_events
     where user_id = $1 and operation = $2
     order by occurred_at, id`,
    [userId, operation]
  );
  return rows;
}
