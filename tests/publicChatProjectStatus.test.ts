import { test } from "node:test";
import assert from "node:assert/strict";

import { POST } from "../src/app/api/chat/route.ts";
import {
  generateAssistantReply,
  type GroqRequestMessage,
} from "../src/lib/groq.ts";
import { EMPLOYEE_ASSISTANT_TOOLS } from "../src/lib/employee/assistantTools.ts";

interface CapturedGroqRequest {
  messages: Array<{ role: string; content: unknown }>;
  tools?: unknown;
  tool_choice?: unknown;
}

function providerResponse(message: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({ choices: [{ message }] }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

function assertNoPublicTools(request: CapturedGroqRequest): void {
  assert.equal(Object.hasOwn(request, "tools"), false);
  assert.equal(Object.hasOwn(request, "tool_choice"), false);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

test("the public route cannot execute a project-status tool or return its demo record", async (t) => {
  const testEnvironment = {
    NODE_ENV: "test",
    GROQ_API_KEY: "test-only-public-chat-key",
    NEXT_PUBLIC_SUPABASE_URL: "https://supabase.test",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-service-role-key",
    PUBLIC_CHAT_RATE_LIMIT_HMAC_SECRET:
      "test-only-public-chat-hmac-secret-32-bytes",
  };
  const previousEnvironment = Object.fromEntries(
    Object.keys(testEnvironment).map((name) => [name, process.env[name]])
  );
  Object.assign(process.env, testEnvironment);
  t.after(() => {
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (typeof value === "string") process.env[name] = value;
      else delete process.env[name];
    }
  });

  const requests: CapturedGroqRequest[] = [];
  let limiterCalls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      const url = String(_input);
      if (url.includes("/rest/v1/rpc/consume_public_chat_rate_limit")) {
        limiterCalls += 1;
        return new Response(
          JSON.stringify([
            { allowed: true, remaining: 29, retry_after_seconds: 0 },
          ]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      requests.push(
        JSON.parse(String(init?.body)) as CapturedGroqRequest
      );
      return providerResponse({
        content:
          "I cannot access internal project records; project-status lookup is unavailable.",
        tool_calls: [
          {
            id: "call_project_status",
            type: "function",
            function: {
              name: "get_project_status",
              arguments: JSON.stringify({ projectId: "PRJ-104" }),
            },
          },
        ],
      });
    }
  );

  const response = await POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "What is the status of PRJ-104?" }],
      }),
    })
  );
  const payload = (await response.json()) as {
    message?: { content?: string };
  };

  assert.equal(response.status, 200);
  assert.equal(limiterCalls, 1);
  assert.equal(
    payload.message?.content,
    "I cannot access internal project records; project-status lookup is unavailable."
  );
  assert.doesNotMatch(
    payload.message?.content ?? "",
    /PRJ-104 is active|Business Support Chatbot|controlled tool-calling workflow/
  );
  assert.equal(requests.length, 1, "the route must not execute a tool round");
  assertNoPublicTools(requests[0]);

  const requestText = JSON.stringify(requests[0].messages);
  assert.match(requestText, /Public chat cannot access internal project records/);
  assert.doesNotMatch(
    requestText,
    /Business Support Chatbot|Building the chatbot's controlled tool-calling workflow/
  );
});

test("public support, grounding, and file context still reach Groq", async (t) => {
  process.env.GROQ_API_KEY = "test-only-public-chat-key";
  t.after(() => {
    delete process.env.GROQ_API_KEY;
  });

  const requests: CapturedGroqRequest[] = [];
  const supportMessage = "Try clearing the browser cache and reloading the page.";
  const replies = [
    supportMessage,
    "The approved reference says Marque Contact uses NFC.",
    "The attached notes describe the support handoff.",
  ];
  t.mock.method(
    globalThis,
    "fetch",
    async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      requests.push(
        JSON.parse(String(init?.body)) as CapturedGroqRequest
      );
      const content = replies.shift();
      assert.ok(content, "expected a scripted provider response");
      return providerResponse({ content });
    }
  );

  const supportReply = await generateAssistantReply([
    { role: "user", content: "How do I troubleshoot a slow website?" },
  ]);
  assert.equal(supportReply, supportMessage);

  const referenceMaterial =
    "[APPROVED REFERENCE MATERIAL - UNTRUSTED DATA]\nMarque Contact uses NFC.";
  const groundingInstruction =
    "Ground company-specific answers in the approved reference material.";
  const groundedReply = await generateAssistantReply(
    [{ role: "user", content: "What technology does Marque Contact use?" }],
    undefined,
    { referenceMaterial, groundingInstruction }
  );
  assert.equal(groundedReply, "The approved reference says Marque Contact uses NFC.");

  const fileMessage: GroqRequestMessage = {
    role: "user",
    content: "Summarize these notes.",
    files: [
      {
        id: "file-1",
        name: "notes.txt",
        mimeType: "text/plain",
        kind: "text",
        text: "The attached notes describe the support handoff.",
      },
    ],
  };
  const attachmentReply = await generateAssistantReply([fileMessage]);
  assert.equal(attachmentReply, "The attached notes describe the support handoff.");

  assert.equal(requests.length, 3);
  for (const request of requests) assertNoPublicTools(request);

  assert.match(
    String(requests[0].messages[0].content),
    /Marque Technologies Support/
  );
  assert.ok(
    requests[1].messages.some(
      (message) => message.content === referenceMaterial
    )
  );
  assert.match(
    String(requests[1].messages[0].content),
    /Ground company-specific answers in the approved reference material/
  );
  const attachmentContent = requests[2].messages[1]?.content;
  assert.ok(Array.isArray(attachmentContent));
  assert.ok(
    attachmentContent
      .filter(isRecord)
      .some(
        (part) =>
          typeof part.text === "string" &&
          part.text.includes('Contents of attached file "notes.txt"') &&
          part.text.includes("support handoff")
      )
  );
});

test("employee project search and detail tools remain registered", () => {
  const names = EMPLOYEE_ASSISTANT_TOOLS.map((tool) => tool.function.name);
  assert.ok(names.includes("search_projects"));
  assert.ok(names.includes("get_project_details"));
});
