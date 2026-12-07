import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { SupportMessageContent } from "@/components/chat/SupportMessageContent";

function render(value: string): string {
  return renderToStaticMarkup(createElement(SupportMessageContent, { value }));
}

test("support assistant markdown renders headings, lists, links, emphasis, blockquotes, and code", () => {
  const html = render(
    [
      "### Connection steps",
      "",
      "Check **Wi-Fi** and *router* status using `ping 192.168.1.1`.",
      "",
      "1. Restart the router",
      "2. Reconnect the device",
      "",
      "- Windows",
      "- macOS",
      "",
      "> Wait 30 seconds before testing again.",
      "",
      "```bash",
      "ipconfig /flushdns",
      "```",
      "",
      "See [Marque Support](https://marquetechnologies.com/support) for help.",
    ].join("\n")
  );

  assert.match(html, /<h3[^>]*>Connection steps<\/h3>/);
  assert.match(html, /<strong[^>]*>Wi-Fi<\/strong>/);
  assert.match(html, /<em[^>]*>router<\/em>/);
  assert.match(html, /<code[^>]*>ping 192\.168\.1\.1<\/code>/);
  assert.match(html, /<ol[^>]*>/);
  assert.match(html, /<ul[^>]*>/);
  assert.match(html, /<blockquote[^>]*>/);
  assert.match(html, /<pre[^>]*><code[^>]*>ipconfig \/flushdns/);
  assert.match(
    html,
    /<a[^>]*href="https:\/\/marquetechnologies\.com\/support"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>Marque Support<\/a>/
  );
  assert.doesNotMatch(html, /### Connection steps|\*\*Wi-Fi\*\*/);
});

test("numeric HTML entities in assistant markdown are decoded cleanly", () => {
  const html = render("Step&#x20;1:&#x20;Check&#x20;**power**.");

  assert.match(html, /Step 1: Check <strong[^>]*>power<\/strong>\./);
  assert.doesNotMatch(html, /&#x20;/);
});

test("unsafe HTML and javascript URLs are blocked in support markdown", () => {
  const html = render(
    [
      "<script>alert('xss')</script>",
      "<img src=x onerror=\"alert('img')\">",
      "",
      "[Click](javascript:alert(1))",
      "",
      "Safe **reply**.",
    ].join("\n")
  );

  assert.match(html, /Safe <strong[^>]*>reply<\/strong>\./);
  assert.doesNotMatch(html, /<script|<img|onerror|javascript:/i);
});

test("MessageBubble renders markdown for assistant messages only and preserves plain-text user messages", async () => {
  const bubble = await readFile(
    new URL("../src/components/chat/MessageBubble.tsx", import.meta.url),
    "utf8"
  );

  assert.match(bubble, /SupportMessageContent/);
  assert.match(
    bubble,
    /\{isUser \? \(\s*<p className="whitespace-pre-wrap break-words">\{message\.content\}<\/p>\s*\) : \(\s*<SupportMessageContent value=\{message\.content\} \/>\s*\)\}/
  );
  assert.match(bubble, /AttachmentChip/);
  assert.match(bubble, /Sources consulted/);
  assert.match(bubble, /insufficientEvidence/);
  assert.doesNotMatch(bubble, /pendingApproval|approvalStatus|\/api\/approvals/);
});
