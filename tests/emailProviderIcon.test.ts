import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { EmailProviderIcon } from "@/components/email/EmailProviderIcon";

function render(provider: string): string {
  return renderToStaticMarkup(createElement(EmailProviderIcon, { provider }));
}

test("email provider icons render distinct full-colour official brand marks", () => {
  const gmail = render("gmail");
  const outlook = render("outlook");
  const zoho = render("zoho");

  assert.match(gmail, /viewBox="0 0 256 193"/);
  assert.match(gmail, /fill="#4285F4"/);
  assert.match(gmail, /fill="#EA4335"/);
  assert.match(gmail, /fill="#34A853"/);
  assert.match(gmail, /fill="#FBBC04"/);
  assert.match(gmail, /fill="#C5221F"/);

  assert.match(outlook, /viewBox="0 0 1831\.085 1703\.335"/);
  assert.match(outlook, /fill="#0A2767"/);
  assert.match(outlook, /fill="#0078D4"/);
  assert.match(outlook, /fill="#1490DF"/);
  assert.match(outlook, /fill="#FFFFFF"/);
  assert.match(outlook, /fill="#50D9FF"/);

  assert.match(zoho, /viewBox="0 0 512 512"/);
  assert.match(zoho, /fill="#F9B21D"/);
  assert.match(zoho, /fill="#226DB4"/);

  for (const html of [gmail, outlook, zoho]) {
    assert.doesNotMatch(html, /currentColor/);
    assert.match(html, /h-5 w-5/);
  }

  assert.notEqual(new Set([gmail, outlook, zoho]).size, 1);
});

test("unknown email providers fall back to the generic mail icon", () => {
  const html = render("unknown-provider");

  assert.match(html, /lucide-mail/);
  assert.match(html, /text-action-teal/);
  assert.doesNotMatch(html, /viewBox="0 0 (256 193|1831\.085|512)/);
});

test("email account panel uses the shared full-colour provider icon for cards and mailboxes", async () => {
  const panel = await readFile(
    new URL("../src/components/employee/EmailAccountsPanel.tsx", import.meta.url),
    "utf8"
  );

  assert.match(panel, /EmailProviderIcon/);
  assert.match(panel, /provider=\{provider\.id\}/);
  assert.match(panel, /provider=\{account\.provider\}/);
  assert.match(panel, /className="h-5 w-5 shrink-0"/);
  assert.doesNotMatch(panel, /h-4 w-4 shrink-0 text-action-teal/);
  assert.doesNotMatch(panel, /<Mail\b/);
});
