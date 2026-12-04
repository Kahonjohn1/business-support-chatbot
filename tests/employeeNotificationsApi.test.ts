import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

const routePath = "src/app/api/employee/notifications/route.ts";

async function readRoute() {
  return readFile(new URL(`../${routePath}`, import.meta.url), "utf8");
}

test("notification API requires the authenticated employee and scopes reads to that identity", async () => {
  const route = await readRoute();

  assert.match(route, /const session = await getEmployeeSession\(\)/);
  assert.match(route, /if \(!session\)[\s\S]*?errorResponse\(401/);
  assert.match(route, /\.eq\("recipient_user_id", session\.user\.id\)/);
  assert.doesNotMatch(route, /createAdminClient|service_role|recipientUserId|companyId/);
  assert.match(
    route,
    /\.select\("id, notification_type, message, read_at, created_at"\)/
  );
  assert.doesNotMatch(route, /resource_id|company_id/);
  assert.match(route, /"Cache-Control": "no-store"/);
});

test("mark-read API validates same-origin requests and delegates ownership to the secure RPC", async () => {
  const route = await readRoute();

  assert.match(route, /if \(!isSameOriginRequest\(request\)\)[\s\S]*?errorResponse\(403/);
  assert.match(route, /Object\.keys\(payload\)\.length !== 1/);
  assert.match(route, /typeof payload\.notificationId !== "string"/);
  assert.match(
    route,
    /rpc\("mark_employee_notification_read", \{\s*p_notification_id: payload\.notificationId/
  );
  assert.match(route, /result\.data !== true/);
  assert.match(route, /errorResponse\(404, "Notification not found\."/);
  assert.doesNotMatch(route, /\.update\(/);
});
