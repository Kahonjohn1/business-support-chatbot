import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Client as PgClient } from "pg";
import {
  confirmAiProjectCreation,
  type AiProjectCreationOperations,
} from "../../src/lib/employee/aiProjectCreation.ts";
import {
  parseAiProjectCreationClaim,
  parseAiProjectCreationExecution,
  parseAiProjectCreationReclaim,
  parseAiProjectRecord,
  type AiProjectCreationConfirmation,
  type AiProjectRecord,
  type PreparedAiProjectDraft,
} from "../../src/lib/employee/aiProjectCreationContracts.ts";
import type { AssistantToolContext } from "../../src/lib/employee/assistantTools.ts";
import {
  classifyProjectRpcError,
  PROJECT_VERIFICATION_ERROR,
  type ProjectRpcFailure,
} from "../../src/lib/employee/projectRpcError.ts";
import {
  MARQUE_COMPANY_ID,
  connectAdmin,
  connectAsUser,
  countProjectsForCode,
  createEmployeeFixture,
  getAuditRows,
  prepareDraft,
  uniqueProjectCode,
  type EmployeeFixture,
} from "./postgresHarness.ts";

interface OperationOptions {
  loseResponseAfterCreate?: boolean;
}

function uncertain(): ProjectRpcFailure {
  return {
    ok: false,
    kind: "uncertain",
    status: 503,
    error: PROJECT_VERIFICATION_ERROR,
  };
}

function toFailure(error: unknown): ProjectRpcFailure {
  const candidate = error as { code?: unknown; message?: unknown };
  if (typeof candidate?.code === "string") {
    return classifyProjectRpcError(400, {
      code: candidate.code,
      message: candidate.message,
    });
  }
  return uncertain();
}

function contextFor(fixture: EmployeeFixture): AssistantToolContext {
  return {
    userId: fixture.userId,
    role: fixture.employeeRole,
    companyId: MARQUE_COMPANY_ID,
    companyRole: fixture.companyRole,
  };
}

function projectRecord(row: Record<string, unknown>): AiProjectRecord | null {
  return parseAiProjectRecord({
    id: row.id,
    projectCode: row.project_code,
    name: row.name,
    summary: row.progress_notes,
    status: row.status,
  });
}

function createOperations(
  client: PgClient,
  context: AssistantToolContext,
  options: OperationOptions = {}
): AiProjectCreationOperations {
  return {
    async claim(confirmation) {
      try {
        const { rows } = await client.query(
          `select public.claim_ai_project_creation_draft($1, $2) as result`,
          [confirmation.draftId, confirmation.snapshotHash]
        );
        const claim = parseAiProjectCreationClaim(rows[0]?.result);
        return claim ? { ok: true, claim } : uncertain();
      } catch (error) {
        return toFailure(error);
      }
    },

    async reclaim(draft, staleClaimToken) {
      try {
        const { rows } = await client.query(
          `select public.reclaim_ai_project_creation_draft($1, $2, $3) as result`,
          [draft.draftId, draft.snapshotHash, staleClaimToken]
        );
        if (rows[0]?.result === null || rows[0]?.result === undefined) {
          return uncertain();
        }
        const claimToken = parseAiProjectCreationReclaim(rows[0].result);
        return claimToken ? { ok: true, claimToken } : uncertain();
      } catch (error) {
        return toFailure(error);
      }
    },

    async findProject(draft, projectId) {
      try {
        const params: unknown[] = [context.userId, draft.draft.projectCode];
        let sql = `select id, project_code, name, status, progress_notes
                   from public.projects
                   where user_id = $1
                     and created_by = $1
                     and project_code = $2`;
        if (projectId) {
          params.push(projectId);
          sql += " and id = $3";
        }
        sql += " limit 1";

        const { rows } = await client.query(sql, params);
        if (rows.length === 0) return { ok: true, project: null };

        const project = projectRecord(rows[0]);
        return project ? { ok: true, project } : uncertain();
      } catch (error) {
        return toFailure(error);
      }
    },

    async createProject(draft, claimToken) {
      let execution: ReturnType<typeof parseAiProjectCreationExecution>;
      try {
        const { rows } = await client.query(
          `select public.execute_ai_project_creation_draft($1, $2, $3) as result`,
          [draft.draftId, draft.snapshotHash, claimToken]
        );
        execution = parseAiProjectCreationExecution(rows[0]?.result);
      } catch (error) {
        return toFailure(error);
      }

      if (!execution) return uncertain();
      if (options.loseResponseAfterCreate) {
        throw new Error("simulated lost response after the project commit");
      }
      return { ok: true, data: execution };
    },

    async complete(draft: PreparedAiProjectDraft, projectId: string) {
      try {
        const { rows } = await client.query(
          `select public.complete_ai_project_creation_draft($1, $2, $3) as result`,
          [draft.draftId, draft.snapshotHash, projectId]
        );
        return rows[0]?.result === true;
      } catch {
        return false;
      }
    },

    async release(draft: PreparedAiProjectDraft, claimToken: string) {
      try {
        const { rows } = await client.query(
          `select public.release_ai_project_creation_draft($1, $2, $3) as result`,
          [draft.draftId, draft.snapshotHash, claimToken]
        );
        return rows[0]?.result === true;
      } catch {
        return false;
      }
    },

    async audit(draft, project, replayed) {
      await client.query(
        `select public.record_audit_event(
           p_company_id => $1,
           p_action => 'tool_execution',
           p_outcome => 'executed',
           p_tool_name => 'prepare_project_draft',
           p_operation => 'create_marque_project',
           p_permission_allowed => true,
           p_required_permission => 'projects:create',
           p_details => $2::jsonb
         )`,
        [
          context.companyId,
          JSON.stringify({
            draftId: draft.draftId,
            projectId: project.id,
            projectCode: project.projectCode,
            replayed,
          }),
        ]
      );
    },
  };
}

function confirmationFor(draft: PreparedAiProjectDraft): AiProjectCreationConfirmation {
  return { draftId: draft.draftId, snapshotHash: draft.snapshotHash };
}

describe("[app/audit] AI project creation state machine and audit events", () => {
  test("duplicate confirmation replays and records both audit events", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const fixture = await createEmployeeFixture(admin, {
      employeeRole: "manager",
      companyRole: "admin",
    });
    const user = await connectAsUser(fixture.userId, { email: fixture.email });
    t.after(() => user.end());

    const input = {
      name: "Integration App Project",
      projectCode: uniqueProjectCode("APP"),
      summary: "Created through the application state machine.",
      status: "planned" as const,
    };
    const draft = await prepareDraft(user, input);
    const context = contextFor(fixture);
    const operations = createOperations(user, context);

    const first = await confirmAiProjectCreation(
      context,
      confirmationFor(draft),
      operations
    );
    assert.ok(first.ok);
    assert.equal(first.replayed, false);

    const second = await confirmAiProjectCreation(
      context,
      confirmationFor(draft),
      operations
    );
    assert.ok(second.ok);
    assert.equal(second.replayed, true);
    assert.equal(second.project.id, first.project.id);

    assert.equal(
      await countProjectsForCode(admin, fixture.userId, input.projectCode),
      1
    );

    const audits = await getAuditRows(admin, fixture.userId, "create_marque_project");
    assert.equal(audits.length, 2);
    assert.deepEqual(
      audits.map((row) => row.replayed),
      ["false", "true"]
    );
    assert.ok(audits.every((row) => row.outcome === "executed"));
  });

  test("a lost create response verifies the committed project without duplicating it", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const fixture = await createEmployeeFixture(admin, {
      employeeRole: "admin",
      companyRole: "owner",
    });
    const user = await connectAsUser(fixture.userId, { email: fixture.email });
    t.after(() => user.end());

    const input = {
      name: "Integration Lost Response Project",
      projectCode: uniqueProjectCode("LOST"),
      summary: "The execute response is deliberately discarded after commit.",
      status: "active" as const,
    };
    const draft = await prepareDraft(user, input);
    const context = contextFor(fixture);
    const operations = createOperations(user, context, {
      loseResponseAfterCreate: true,
    });

    const result = await confirmAiProjectCreation(
      context,
      confirmationFor(draft),
      operations
    );
    assert.ok(result.ok);
    assert.equal(result.replayed, true);

    assert.equal(
      await countProjectsForCode(admin, fixture.userId, input.projectCode),
      1
    );

    const audits = await getAuditRows(admin, fixture.userId, "create_marque_project");
    assert.equal(audits.length, 1);
    assert.equal(audits[0].replayed, "true");
    assert.equal(audits[0].outcome, "executed");
  });
});
