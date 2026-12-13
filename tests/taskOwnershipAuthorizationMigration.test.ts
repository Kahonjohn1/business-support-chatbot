import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

const migrationUrl = new URL(
  "../supabase/migrations/20261208181000_prevent_marque_task_owner_reassignment.sql",
  import.meta.url
);

test("task owner changes are rejected before update policies can enable deletion", async () => {
  const migration = await readFile(migrationUrl, "utf8");
  const functionMatch = migration.match(
    /create or replace function public\.prevent_marque_task_owner_change\(\)[\s\S]*?\$function\$;/i
  );
  assert.ok(functionMatch, "task owner protection function is missing");
  assert.match(
    functionMatch[0],
    /if new\.user_id is distinct from old\.user_id then\s+raise exception 'task owner cannot be changed'\s+using errcode = '42501';/i
  );
  assert.match(
    migration,
    /create trigger tasks_prevent_owner_change\s+before update of user_id on public\.tasks\s+for each row execute function public\.prevent_marque_task_owner_change\(\)/i
  );
  assert.doesNotMatch(functionMatch[0], /is_marque_manager_admin|auth\.uid\(\)/i);
});
