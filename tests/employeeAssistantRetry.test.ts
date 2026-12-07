import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAssistantToolRetryGuard,
  restrictAssistantToolsToReadOnly,
  shouldOfferAssistantRetry,
} from "../src/lib/employee/assistantRetryPolicy.ts";
import {
  isRecoverableProviderError,
  runWithModelFallback,
} from "../src/lib/groqFallback.ts";

test("retry eligibility includes transient failures but excludes auth and invalid requests", () => {
  assert.equal(shouldOfferAssistantRetry(null, 0, true), true);
  assert.equal(shouldOfferAssistantRetry({ retryable: true }, 400), true);
  assert.equal(shouldOfferAssistantRetry({ retryable: false }, 503), false);
  assert.equal(shouldOfferAssistantRetry({}, 408), true);
  assert.equal(shouldOfferAssistantRetry({}, 429), true);
  assert.equal(shouldOfferAssistantRetry({}, 502), true);
  assert.equal(shouldOfferAssistantRetry({}, 504), true);
  assert.equal(shouldOfferAssistantRetry({}, 400), false);
  assert.equal(shouldOfferAssistantRetry({}, 401), false);
  assert.equal(shouldOfferAssistantRetry({}, 403), false);
});

test("safe retry exposes only read-only tools and refuses action tools at execution time", async () => {
  const tools = [
    { function: { name: "list_tasks" } },
    { function: { name: "prepare_task_draft" } },
    { function: { name: "prepare_project_draft" } },
    { function: { name: "request_task_status_change" } },
    { function: { name: "send_email" } },
  ];
  assert.deepEqual(
    restrictAssistantToolsToReadOnly(tools).map((tool) => tool.function.name),
    ["list_tasks"]
  );
  assert.equal(restrictAssistantToolsToReadOnly(tools).some(
    (tool) => tool.function.name === "prepare_project_draft"
  ), false);

  const calls: string[] = [];
  const safeRetry = createAssistantToolRetryGuard(async (name) => {
    calls.push(name);
    return { ok: true, content: "executed" };
  }, true);

  const allowed = await safeRetry.executeTool("list_tasks", "{}");
  assert.equal(allowed.ok, true);
  const blocked = await safeRetry.executeTool("send_email", "{}");
  assert.equal(blocked.ok, false);
  assert.deepEqual(calls, ["list_tasks"]);
  assert.equal(safeRetry.canFallback(), true);
});

test("provider fallback is disabled once a consequential tool is attempted", async () => {
  const guard = createAssistantToolRetryGuard(async () => ({
    ok: true,
    content: "approval submitted",
  }));

  await guard.executeTool("check_approvals", "{}");
  assert.equal(guard.canFallback(), true);
  await guard.executeTool("send_email", "{}");
  assert.equal(guard.canFallback(), false);
});

test("provider fallback does not repeat a consequential tool after it may have run", async () => {
  const models: string[] = [];
  const guard = createAssistantToolRetryGuard(async () => ({
    ok: true,
    content: "approval submitted",
  }));

  await assert.rejects(
    runWithModelFallback({
      primaryModel: "primary",
      fallbackModel: "fallback",
      attempt: async (model) => {
        models.push(model);
        await guard.executeTool("send_email", "{}");
        throw Object.assign(new Error("provider unavailable"), { status: 503 });
      },
      isRecoverable: (error) =>
        guard.canFallback() && isRecoverableProviderError(error),
    }),
    /provider unavailable/
  );
  assert.deepEqual(models, ["primary"]);
});

test("workspace retry reuses the saved request and never appends another user message", async () => {
  const source = await readFile(
    new URL("../src/components/employee/AssistantWorkspace.tsx", import.meta.url),
    "utf8"
  );
  const retryStart = source.indexOf("async function retryFailedRequest()");
  const retryEnd = source.indexOf("async function submitPreparedTaskDraft()", retryStart);
  const retryFunction = source.slice(retryStart, retryEnd);

  assert.match(source, /setFailedRequest\(retryable \? requestMessages : null\)/);
  assert.match(source, /setMessages\(history\)/);
  assert.match(retryFunction, /requestAssistantAnswer\(failedRequest, true\)/);
  assert.doesNotMatch(retryFunction, /setMessages|sendMessage\(/);
  assert.match(source, /requestInFlightRef\.current = true/);
  assert.match(source, /if \(requestInFlightRef\.current\) return/);
  assert.match(source, /failedRequest && errorRetryable/);
  assert.match(source, /Retry safely/);
});

test("repeated retry failures remain retryable and successful retries clear the saved request", async () => {
  const source = await readFile(
    new URL("../src/components/employee/AssistantWorkspace.tsx", import.meta.url),
    "utf8"
  );
  const requestStart = source.indexOf("async function requestAssistantAnswer(");
  const requestEnd = source.indexOf("async function sendMessage(", requestStart);
  const requestFunction = source.slice(requestStart, requestEnd);

  assert.match(requestFunction, /setFailedRequest\(null\)/);
  assert.match(requestFunction, /setFailedRequest\(retryable \? requestMessages : null\)/);
  assert.match(requestFunction, /setMessages\(\(current\) => \[/);
  assert.match(requestFunction, /role: "assistant"/);
  assert.match(requestFunction, /finally[\s\S]*?requestInFlightRef\.current = false/);
});

test("retry mode is server-selected as read-only while authentication and validation stay enforced", async () => {
  const route = await readFile(
    new URL("../src/app/api/employee/assistant/route.ts", import.meta.url),
    "utf8"
  );
  const model = await readFile(
    new URL("../src/lib/employee/assistantModel.ts", import.meta.url),
    "utf8"
  );

  assert.match(route, /const session = await getEmployeeSession\(\)/);
  assert.match(route, /const context = await getAssistantToolContext\(session\)/);
  assert.match(route, /payload\.retryMode !== undefined[\s\S]*?typeof payload\.retryMode !== "boolean"/);
  assert.match(route, /\{ readOnlyRetry \}/);
  assert.match(route, /retryable: false/);
  assert.match(route, /retryable: true/);
  assert.match(model, /restrictAssistantToolsToReadOnly\(EMPLOYEE_ASSISTANT_TOOLS\)/);
  assert.match(model, /toolRetryGuard\.canFallback\(\) && isRecoverableProviderError\(error\)/);
});
