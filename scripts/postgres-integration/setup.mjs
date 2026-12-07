import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MIGRATIONS_DIR = join(REPO_ROOT, "supabase", "migrations");
const BOOTSTRAP_FILE = join(
  REPO_ROOT,
  "scripts",
  "postgres-integration",
  "bootstrap.sql"
);
const HISTORICAL_REF_CANDIDATES = [
  "backup/master-old-development-pre-restart-20261127",
  "origin/backup/master-old-development-pre-restart-20261127",
  "refs/remotes/origin/backup/master-old-development-pre-restart-20261127",
];

function log(message) {
  console.log(`[postgres-integration] ${message}`);
}

function fail(message) {
  throw new Error(message);
}

function decodeUrlPart(value, label) {
  try {
    return decodeURIComponent(value);
  } catch {
    fail(`${label} in INTEGRATION_DATABASE_URL is not valid URL encoding`);
  }
}

function assertSafeIntegrationDatabaseUrl() {
  const raw = process.env.INTEGRATION_DATABASE_URL;
  if (!raw) {
    fail(
      "INTEGRATION_DATABASE_URL is required. Use a disposable local PostgreSQL 17 database named marque_integration."
    );
  }

  let url;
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

  return {
    connectionString: raw,
    host,
    port: url.port || "5432",
    database,
  };
}

function git(args) {
  return execFileSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function resolveHistoricalRef() {
  for (const ref of HISTORICAL_REF_CANDIDATES) {
    try {
      git(["rev-parse", "--verify", `${ref}^{commit}`]);
      return ref;
    } catch {
      // Try the next candidate.
    }
  }

  fail(
    `Historical baseline ref not found. Fetch ${HISTORICAL_REF_CANDIDATES[0]} before running setup.`
  );
}

function readHistoricalMigrations(ref) {
  const paths = git([
    "ls-tree",
    "-r",
    "--name-only",
    ref,
    "--",
    "supabase/migrations",
  ])
    .split(/\r?\n/)
    .filter((path) => path.endsWith(".sql"))
    .sort();

  return paths.map((path) => ({
    name: path.split("/").at(-1),
    source: `${ref}:${path}`,
    sql: git(["show", `${ref}:${path}`]),
  }));
}

function readCurrentMigrations() {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => ({
      name: entry.name,
      source: `worktree:supabase/migrations/${entry.name}`,
      sql: readFileSync(join(MIGRATIONS_DIR, entry.name), "utf8"),
    }));
}

function collectMigrations() {
  const historicalRef = resolveHistoricalRef();
  const historical = readHistoricalMigrations(historicalRef);
  const current = readCurrentMigrations();
  const seen = new Map();

  for (const migration of [...historical, ...current]) {
    if (seen.has(migration.name)) {
      fail(
        `Duplicate migration filename "${migration.name}" from ${seen.get(
          migration.name
        )} and ${migration.source}`
      );
    }
    seen.set(migration.name, migration.source);
  }

  return {
    historicalRef,
    migrations: [...historical, ...current].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    ),
    historicalCount: historical.length,
    currentCount: current.length,
  };
}

function describeError(error) {
  if (!(error instanceof Error)) return String(error);

  const details = [];
  if ("code" in error && error.code) details.push(`code=${error.code}`);
  if ("detail" in error && error.detail) details.push(`detail=${error.detail}`);
  if ("hint" in error && error.hint) details.push(`hint=${error.hint}`);
  if ("position" in error && error.position) details.push(`position=${error.position}`);

  return details.length > 0 ? `${error.message} (${details.join(", ")})` : error.message;
}

async function applyInTransaction(client, label, sql) {
  await client.query("begin");
  try {
    await client.query(sql);
    await client.query("commit");
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      // Preserve the original migration error below.
    }
    throw new Error(`${label} failed: ${describeError(error)}`, { cause: error });
  }
}

async function main() {
  const database = assertSafeIntegrationDatabaseUrl();
  log(`targeting local PostgreSQL ${database.host}:${database.port}/${database.database}`);

  const { historicalRef, migrations, historicalCount, currentCount } =
    collectMigrations();
  log(
    `reconstructed ${historicalCount} historical migrations from ${historicalRef} and ${currentCount} current migrations`
  );

  const client = new Client({
    connectionString: database.connectionString,
    application_name: "marque-postgres-integration-setup",
  });

  try {
    await client.connect();

    const versionResult = await client.query(
      "select current_setting('server_version_num')::int as version_num"
    );
    const majorVersion = Math.floor(versionResult.rows[0].version_num / 10000);
    if (majorVersion !== 17) {
      fail(`PostgreSQL 17 is required; connected server is major version ${majorVersion}`);
    }

    const publicTables = await client.query(
      "select count(*)::int as table_count from pg_tables where schemaname = 'public'"
    );
    if (publicTables.rows[0].table_count !== 0) {
      fail(
        "Refusing to initialize a non-empty public schema. Use a fresh disposable marque_integration database."
      );
    }

    log("applying bootstrap.sql");
    await applyInTransaction(
      client,
      "bootstrap.sql",
      readFileSync(BOOTSTRAP_FILE, "utf8")
    );

    await client.query("set search_path = public, extensions");

    for (const migration of migrations) {
      log(`applying ${migration.name} (${migration.source})`);
      await applyInTransaction(client, migration.name, migration.sql);
    }

    const target = await client.query(
      "select to_regclass('public.assistant_project_creation_drafts') as target"
    );
    if (!target.rows[0].target) {
      fail("target migration did not create public.assistant_project_creation_drafts");
    }

    log(`applied ${migrations.length} migrations successfully`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(`[postgres-integration] failed: ${describeError(error)}`);
  process.exitCode = 1;
});
