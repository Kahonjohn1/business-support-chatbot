import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  claimDraft,
  completeDraft,
  connectAdmin,
  connectAsRole,
  connectAsUser,
  countProjectsForCode,
  createCompanyFixture,
  createEmployeeFixture,
  executeDraft,
  expireDraftLease,
  findProjectByCode,
  getDraftRow,
  prepareDraft,
  reclaimDraft,
  uniqueProjectCode,
  type CompanyRole,
  type EmployeeRole,
} from "./postgresHarness.ts";

function draftInput(prefix: string) {
  return {
    name: `Integration Project ${prefix}`,
    projectCode: uniqueProjectCode(prefix),
    summary: `Summary for ${prefix}.`,
    status: "planned" as const,
  };
}

describe("[sql/rpc] PostgreSQL 17 migration baseline", () => {
  test("applies the combined historical and current migration chain", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const version = await admin.query(
      "select current_setting('server_version_num')::int as version_num"
    );
    assert.equal(Math.floor(version.rows[0].version_num / 10000), 17);

    const pgcrypto = await admin.query(
      "select extname from pg_extension where extname = 'pgcrypto'"
    );
    assert.equal(pgcrypto.rows.length, 1);

    const targetTable = await admin.query(
      "select to_regclass('public.assistant_project_creation_drafts') as target"
    );
    assert.ok(targetTable.rows[0].target);

    const targetRpc = await admin.query(
      "select to_regprocedure('public.execute_ai_project_creation_draft(uuid,text,uuid)') as target"
    );
    assert.ok(targetRpc.rows[0].target);

    const company = await admin.query(
      "select count(*)::int as count from public.companies where id = $1",
      ["3f8a2d64-9c1e-4f5b-a7d0-6b2e1c9f4a80"]
    );
    assert.equal(company.rows[0].count, 1);
  });
});

describe("[sql/rpc] AI project creation RPCs", () => {
  test("Manager and Admin can prepare, claim, and execute a project draft", async (t) => {
    const roles: Array<[EmployeeRole, CompanyRole]> = [
      ["manager", "admin"],
      ["admin", "owner"],
    ];

    for (const [employeeRole, companyRole] of roles) {
      const admin = await connectAdmin();
      t.after(() => admin.end());

      const fixture = await createEmployeeFixture(admin, { employeeRole, companyRole });
      const user = await connectAsUser(fixture.userId, { email: fixture.email });
      t.after(() => user.end());

      const input = draftInput("OK");
      const draft = await prepareDraft(user, input);
      assert.equal(draft.draft.projectCode, input.projectCode);

      const claim = await claimDraft(user, draft.draftId, draft.snapshotHash);
      assert.equal(claim.state, "claimed");
      assert.equal(claim.shouldExecute, true);
      assert.ok(claim.claimToken);

      const execution = await executeDraft(
        user,
        draft.draftId,
        draft.snapshotHash,
        claim.claimToken
      );
      assert.equal(execution.replayed, false);
      assert.equal(execution.project.projectCode, input.projectCode);

      const project = await findProjectByCode(user, fixture.userId, input.projectCode);
      assert.ok(project);
      assert.equal(project.id, execution.project.id);

      const row = await getDraftRow(admin, draft.draftId);
      assert.equal(row.state, "created");
      assert.equal(row.project_id, execution.project.id);
      assert.equal(
        await countProjectsForCode(admin, fixture.userId, input.projectCode),
        1
      );
    }
  });

  test("Viewer and Staff cannot prepare project drafts", async (t) => {
    for (const employeeRole of ["viewer", "staff"] as const) {
      const admin = await connectAdmin();
      t.after(() => admin.end());

      const fixture = await createEmployeeFixture(admin, {
        employeeRole,
        companyRole: "admin",
      });
      const user = await connectAsUser(fixture.userId, { email: fixture.email });
      t.after(() => user.end());

      await assert.rejects(
        () => prepareDraft(user, draftInput("DENY")),
        /Manager or administrator access is required/
      );
    }
  });

  test("unauthenticated, anon, and non-Marque users are denied", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const unauthenticated = await connectAsRole("authenticated");
    t.after(() => unauthenticated.end());
    await assert.rejects(
      () => prepareDraft(unauthenticated, draftInput("NOAUTH")),
      /authentication required/
    );

    const anon = await connectAsRole("anon");
    t.after(() => anon.end());
    await assert.rejects(
      () => prepareDraft(anon, draftInput("ANON")),
      /permission denied/
    );

    const otherCompanyId = await createCompanyFixture(admin);
    const outsider = await createEmployeeFixture(admin, {
      companyId: otherCompanyId,
      employeeRole: "manager",
      companyRole: "admin",
    });
    const outsiderClient = await connectAsUser(outsider.userId, {
      email: outsider.email,
    });
    t.after(() => outsiderClient.end());

    await assert.rejects(
      () => prepareDraft(outsiderClient, draftInput("OTHER")),
      /Manager or administrator access is required/
    );
  });

  test("expired lease recovery rejects old tokens and executes once", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const fixture = await createEmployeeFixture(admin);
    const user = await connectAsUser(fixture.userId, { email: fixture.email });
    t.after(() => user.end());

    const input = draftInput("LEASE");
    const draft = await prepareDraft(user, input);
    const firstClaim = await claimDraft(user, draft.draftId, draft.snapshotHash);
    assert.equal(firstClaim.state, "claimed");
    assert.ok(firstClaim.claimToken);
    const oldToken = firstClaim.claimToken;

    await expireDraftLease(admin, draft.draftId);

    const stale = await claimDraft(user, draft.draftId, draft.snapshotHash);
    assert.equal(stale.state, "stale");
    assert.equal(stale.shouldExecute, false);
    assert.equal(stale.claimToken, oldToken);

    const reclaimedToken = await reclaimDraft(
      user,
      draft.draftId,
      draft.snapshotHash,
      oldToken
    );
    assert.ok(reclaimedToken);
    assert.notEqual(reclaimedToken, oldToken);

    await assert.rejects(
      () => executeDraft(user, draft.draftId, draft.snapshotHash, oldToken),
      /claim is no longer valid/
    );

    const execution = await executeDraft(
      user,
      draft.draftId,
      draft.snapshotHash,
      reclaimedToken
    );
    assert.equal(execution.replayed, false);
    assert.equal(
      await countProjectsForCode(admin, fixture.userId, input.projectCode),
      1
    );
  });

  test("concurrent reclaims transfer ownership exactly once", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const fixture = await createEmployeeFixture(admin);
    const firstClient = await connectAsUser(fixture.userId, { email: fixture.email });
    const secondClient = await connectAsUser(fixture.userId, { email: fixture.email });
    t.after(() => firstClient.end());
    t.after(() => secondClient.end());

    const input = draftInput("RACE");
    const draft = await prepareDraft(firstClient, input);
    const firstClaim = await claimDraft(
      firstClient,
      draft.draftId,
      draft.snapshotHash
    );
    assert.ok(firstClaim.claimToken);
    await expireDraftLease(admin, draft.draftId);

    const [firstReclaim, secondReclaim] = await Promise.all([
      reclaimDraft(firstClient, draft.draftId, draft.snapshotHash, firstClaim.claimToken),
      reclaimDraft(secondClient, draft.draftId, draft.snapshotHash, firstClaim.claimToken),
    ]);

    const tokens = [firstReclaim, secondReclaim].filter(
      (token): token is string => token !== null
    );
    assert.equal(tokens.length, 1);

    const winningClient = firstReclaim ? firstClient : secondClient;
    const execution = await executeDraft(
      winningClient,
      draft.draftId,
      draft.snapshotHash,
      tokens[0]
    );
    assert.equal(execution.replayed, false);
    assert.equal(
      await countProjectsForCode(admin, fixture.userId, input.projectCode),
      1
    );
  });

  test("duplicate confirmation returns the same project without inserting twice", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const fixture = await createEmployeeFixture(admin);
    const user = await connectAsUser(fixture.userId, { email: fixture.email });
    t.after(() => user.end());

    const input = draftInput("REPLAY");
    const draft = await prepareDraft(user, input);
    const claim = await claimDraft(user, draft.draftId, draft.snapshotHash);
    assert.ok(claim.claimToken);

    const first = await executeDraft(
      user,
      draft.draftId,
      draft.snapshotHash,
      claim.claimToken
    );
    const second = await executeDraft(
      user,
      draft.draftId,
      draft.snapshotHash,
      claim.claimToken
    );

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.project.id, first.project.id);
    assert.equal(
      await countProjectsForCode(admin, fixture.userId, input.projectCode),
      1
    );
  });

  test("complete links a committed project when the execute response was lost", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const fixture = await createEmployeeFixture(admin);
    const user = await connectAsUser(fixture.userId, { email: fixture.email });
    t.after(() => user.end());

    const input = draftInput("LOST");
    const draft = await prepareDraft(user, input);
    const claim = await claimDraft(user, draft.draftId, draft.snapshotHash);
    assert.ok(claim.claimToken);

    await executeDraft(user, draft.draftId, draft.snapshotHash, claim.claimToken);

    const persisted = await findProjectByCode(user, fixture.userId, input.projectCode);
    assert.ok(persisted);
    assert.equal(
      await completeDraft(user, draft.draftId, draft.snapshotHash, persisted.id),
      true
    );

    const row = await getDraftRow(admin, draft.draftId);
    assert.equal(row.state, "created");
    assert.equal(row.project_id, persisted.id);
  });

  test("drafts remain scoped to their authenticated requester", async (t) => {
    const admin = await connectAdmin();
    t.after(() => admin.end());

    const owner = await createEmployeeFixture(admin);
    const otherManager = await createEmployeeFixture(admin);
    const ownerClient = await connectAsUser(owner.userId, { email: owner.email });
    const otherClient = await connectAsUser(otherManager.userId, {
      email: otherManager.email,
    });
    t.after(() => ownerClient.end());
    t.after(() => otherClient.end());

    const draft = await prepareDraft(ownerClient, draftInput("SCOPE"));

    await assert.rejects(
      () => claimDraft(otherClient, draft.draftId, draft.snapshotHash),
      /project draft not found/
    );
  });
});
