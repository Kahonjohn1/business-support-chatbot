import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseInviteFragment } from "../src/lib/employee/invitationConfirmation.ts";
import {
  isEmployeeInviteUser,
  isMissingRpcError,
  redactForServerLog,
} from "../src/lib/employee/invitationOnboarding.ts";
import {
  isSupabaseAuthUnavailableError,
  isSupabaseConfigurationError,
  SupabaseAuthUnavailableError,
  SupabaseConfigurationError,
} from "../src/lib/supabase/env.ts";

async function source(relativePath: string): Promise<string> {
  return readFile(new URL(relativePath, import.meta.url), "utf8");
}

test("only metadata-flagged invitation sessions can activate employee accounts", () => {
  assert.equal(isEmployeeInviteUser({ user_metadata: { employee_invite: true } }), true);
  assert.equal(isEmployeeInviteUser({ user_metadata: { employee_invite: "true" } }), false);
  assert.equal(isEmployeeInviteUser({ user_metadata: {} }), false);
  assert.equal(isEmployeeInviteUser(null), false);
});

test("invite-pending sessions are blocked from employee access and routed to activation", async () => {
  const sessionSource = await source("../src/lib/employee/session.ts");
  const proxySource = await source("../src/proxy.ts");
  const loginSource = await source("../src/app/login/page.tsx");

  assert.match(sessionSource, /isEmployeeInviteUser\(\{/);
  assert.match(proxySource, /!isLoginEntry &&[\s\S]*pathname !== "\/auth\/activate"/);
  assert.match(proxySource, /new URL\("\/auth\/activate", request\.url\)/);
  assert.match(loginSource, /redirect\("\/auth\/activate"\)/);
  assert.match(loginSource, /params\.error !== "invalid_confirm_link"/);
});

test("server logs redact emails, tokens, codes, and passwords", () => {
  const message = redactForServerLog(
    new Error("token_hash=abc123 code=def456 user=alice@example.com password=hunter2")
  );

  assert.doesNotMatch(message, /abc123/);
  assert.doesNotMatch(message, /def456/);
  assert.doesNotMatch(message, /alice@example\.com/);
  assert.doesNotMatch(message, /hunter2/);
  assert.match(message, /token_hash=\[redacted\]/);
  assert.match(message, /password=\[redacted\]/);
});

test("missing RPC errors are classified without exposing raw details to clients", () => {
  assert.equal(
    isMissingRpcError({
      message:
        "Could not find the function public.invite_company_member(p_company_id, p_email, p_role) in the schema cache",
    }),
    true
  );
  assert.equal(isMissingRpcError({ message: "permission denied for schema public" }), true);
  assert.equal(isMissingRpcError({ message: "database is unavailable" }), false);
});

test("confirmation verifies token_hash links and sends new invitees to activation", async () => {
  const confirmRoute = await source("../src/app/auth/confirm/route.ts");

  assert.match(confirmRoute, /exchangeCodeForSession\(code\)/);
  assert.match(confirmRoute, /verifyOtp\(\{ token_hash: tokenHash, type \}\)/);
  assert.match(confirmRoute, /isEmployeeInviteUser\(data\.user\)/);
  assert.match(confirmRoute, /new URL\("\/auth\/activate", origin\)/);
  assert.match(confirmRoute, /acceptAndRedirect\(supabase, origin, next\)/);
});

test("invalid or expired confirmation tokens are rejected before membership acceptance", async () => {
  const confirmRoute = await source("../src/app/auth/confirm/route.ts");
  const verifyIndex = confirmRoute.indexOf("verifyOtp(");
  const errorIndex = confirmRoute.indexOf("confirm_failed", verifyIndex);
  const activationIndex = confirmRoute.indexOf("activationRedirect(origin, next)", errorIndex);
  const acceptIndex = confirmRoute.indexOf("acceptAndRedirect(supabase, origin, next)", errorIndex);

  assert.ok(verifyIndex >= 0);
  assert.ok(errorIndex > verifyIndex);
  assert.ok(activationIndex > errorIndex);
  assert.ok(acceptIndex > errorIndex);
  assert.match(confirmRoute, /!tokenHash \|\| !isOtpType\(type\)/);
  assert.match(confirmRoute, /invalid_confirm_link/);
});

test("activation page requires a verified invitation session and exposes no signup", async () => {
  const activationPage = await source("../src/app/auth/activate/page.tsx");

  assert.match(activationPage, /supabase\.auth\.getUser\(\)/);
  assert.match(activationPage, /isEmployeeInviteUser\(data\.user\)/);
  assert.match(activationPage, /ActivationRecoveryState/);
  assert.match(activationPage, /Invitation could not be confirmed/);
  assert.match(activationPage, /\/login\?error=invalid_confirm_link/);
  assert.doesNotMatch(activationPage, /redirect\("\/login\?error=invalid_confirm_link"\)/);
  assert.match(activationPage, /async function ActivationSessionForm/);
  assert.match(activationPage, /await connection\(\);/);
  assert.match(activationPage, /<Suspense fallback=\{<ActivationFormFallback \/>\}>/);
  assert.doesNotMatch(activationPage, /signUp/);
  assert.doesNotMatch(activationPage, /createUser/);
});

test("activation collects a password before requesting membership acceptance", async () => {
  const form = await source("../src/components/auth/ActivationForm.tsx");
  const apiRoute = await source("../src/app/api/employee/activate/route.ts");
  const passwordPayloadIndex = form.indexOf("JSON.stringify({ password })");
  const activationRequestIndex = form.indexOf('fetch("/api/employee/activate"');

  assert.ok(passwordPayloadIndex >= 0);
  assert.ok(activationRequestIndex >= 0);
  assert.match(form, /router\.replace\(next\)/);
  assert.match(form, /password !== confirmPassword/);

  const passwordSetIndex = apiRoute.indexOf("password: payload.password");
  const membershipIndex = apiRoute.indexOf("acceptMarqueInvitation(supabase)");

  assert.match(apiRoute, /supabase\.auth\.getUser\(\)/);
  assert.match(apiRoute, /isEmployeeInviteUser\(data\.user\)/);
  assert.match(apiRoute, /updateUserById\(data\.user\.id/);
  assert.ok(passwordSetIndex >= 0);
  assert.ok(membershipIndex > passwordSetIndex);
  assert.doesNotMatch(apiRoute, /signUp/);
  assert.doesNotMatch(apiRoute, /createUser/);
});

test("activation rejects missing pending memberships without creating accounts", async () => {
  const apiRoute = await source("../src/app/api/employee/activate/route.ts");

  assert.match(apiRoute, /if \(!accepted\)/);
  assert.match(apiRoute, /No pending Marque Technologies invitation/);
  assert.match(apiRoute, /A verified employee invitation session is required/);
  assert.doesNotMatch(apiRoute, /signUp/);
  assert.doesNotMatch(apiRoute, /createUser/);

  const adminClientIndex = apiRoute.indexOf("createAdminClient()");
  const membershipCheckIndex = apiRoute.search(/await admin\s*\.from\("company_memberships"\)/);
  const passwordSetIndex = apiRoute.indexOf("password: payload.password");
  assert.ok(adminClientIndex > 0);
  assert.ok(membershipCheckIndex > adminClientIndex);
  assert.ok(membershipCheckIndex < passwordSetIndex);
  assert.match(apiRoute, /const \{ error: flagError \}/);
  assert.match(apiRoute, /if \(flagError\)/);
});

test("activation verifies membership without depending on invitee RLS visibility", async () => {
  const apiRoute = await source("../src/app/api/employee/activate/route.ts");

  assert.match(apiRoute, /const \{ data: membership, error: membershipError \} = await admin/);
  assert.match(apiRoute, /await admin\s*\.from\("company_memberships"\)/);
  assert.match(apiRoute, /\.select\("id, status"\)/);
  assert.doesNotMatch(apiRoute, /supabase\s*\.from\("company_memberships"\)/);
  assert.match(apiRoute, /membership\.status !== "invited" && membership\.status !== "active"/);
});

test("activation retry tolerates an already accepted membership with stale invite metadata", async () => {
  const apiRoute = await source("../src/app/api/employee/activate/route.ts");
  const acceptIndex = apiRoute.indexOf('if (membership.status === "invited")');
  const flagIndex = apiRoute.indexOf("[EMPLOYEE_INVITE_METADATA_KEY]: false");

  assert.ok(acceptIndex > 0);
  assert.ok(flagIndex > acceptIndex);

  const acceptBlock = apiRoute.slice(
    acceptIndex,
    apiRoute.indexOf("const { error: flagError }", acceptIndex)
  );
  assert.match(acceptBlock, /acceptMarqueInvitation\(supabase\)/);
  assert.match(acceptBlock, /if \(!accepted\)/);
});

test("existing employee invitation acceptance remains on the confirmation route", async () => {
  const confirmRoute = await source("../src/app/auth/confirm/route.ts");
  const codeIndex = confirmRoute.indexOf("exchangeCodeForSession(code)");
  const codeUserIndex = confirmRoute.indexOf("supabase.auth.getUser()", codeIndex);
  const codeGateIndex = confirmRoute.indexOf("isEmployeeInviteUser(userData.user)", codeUserIndex);
  const codeAcceptIndex = confirmRoute.indexOf("acceptAndRedirect(supabase, origin, next)", codeGateIndex);
  const finalAcceptIndex = confirmRoute.lastIndexOf(
    "acceptAndRedirect(supabase, origin, next)"
  );

  assert.ok(codeUserIndex > codeIndex);
  assert.ok(codeGateIndex > codeUserIndex);
  assert.ok(codeAcceptIndex > codeGateIndex);
  assert.ok(finalAcceptIndex > codeAcceptIndex);
  assert.match(confirmRoute, /if \(isEmployeeInviteUser\(data\.user\)\)/);
  assert.match(confirmRoute, /await acceptMarqueInvitation\(supabase\);/);
  assert.doesNotMatch(confirmRoute, /if \(!accepted\)/);
});

test("observed implicit invitation response is parsed without accepting other flows", () => {
  const observed = parseInviteFragment(
    "#access_token=sample-access&refresh_token=sample-refresh&expires_in=3600&token_type=bearer&type=invite"
  );

  assert.equal(observed.ok, true);
  if (observed.ok) {
    assert.equal(observed.accessToken, "sample-access");
    assert.equal(observed.refreshToken, "sample-refresh");
  }

  assert.deepEqual(
    parseInviteFragment("#access_token=sample-access&refresh_token=sample-refresh&type=invite"),
    { ok: false, reason: "incomplete" }
  );
  assert.deepEqual(
    parseInviteFragment(
      "#access_token=sample-access&refresh_token=sample-refresh&expires_in=3600&token_type=bearer&type=recovery"
    ),
    { ok: false, reason: "unsupported_type" }
  );
  assert.deepEqual(parseInviteFragment(""), { ok: false, reason: "missing" });
});

test("implicit invitation response is completed on the dedicated session route", async () => {
  const confirmRoute = await source("../src/app/auth/confirm/route.ts");
  const invitationsRoute = await source("../src/app/api/employee/invitations/route.ts");
  const sessionPage = await source("../src/app/auth/confirm/session/page.tsx");
  const confirmationComponent = await source(
    "../src/components/auth/InviteFragmentConfirmation.tsx"
  );
  const confirmationHelper = await source("../src/lib/employee/invitationConfirmation.ts");

  assert.match(confirmRoute, /new URL\("\/auth\/confirm\/session", origin\)/);
  assert.match(confirmRoute, /fragmentConfirmationRedirect\(origin, next\)/);
  assert.match(
    invitationsRoute,
    /new URL\("\/auth\/confirm\/session", request\.nextUrl\.origin\)/
  );

  assert.match(sessionPage, /<InviteFragmentConfirmation next=\{safeNextPath\(params\.next\)\} \/>/);
  assert.match(sessionPage, /await connection\(\);/);
  assert.match(sessionPage, /<Suspense fallback=\{<ConfirmationFallback \/>\}>/);

  assert.match(confirmationComponent, /parseInviteFragment\(window\.location\.hash\)/);
  assert.match(confirmationComponent, /clearUrlFragment\(\)/);
  assert.match(confirmationComponent, /detectSessionInUrl: false/);
  assert.match(confirmationComponent, /supabase\.auth\.setSession\(\{/);
  assert.match(confirmationComponent, /isEmployeeInviteUser\(data\.user\)/);
  assert.match(confirmationComponent, /\/auth\/activate/);
  assert.doesNotMatch(confirmationComponent, /console\./);
  assert.doesNotMatch(confirmationComponent, /localStorage/);

  assert.match(confirmationHelper, /history\.replaceState/);
  assert.match(confirmationHelper, /params\.get\("type"\) !== "invite"/);
  assert.match(confirmationHelper, /tokenType\?\.toLowerCase\(\) !== "bearer"/);
});

test("invalid activation confirmation does not create an invite redirect loop", async () => {
  const activationPage = await source("../src/app/auth/activate/page.tsx");
  const loginSource = await source("../src/app/login/page.tsx");
  const proxySource = await source("../src/proxy.ts");

  assert.match(activationPage, /ActivationRecoveryState/);
  assert.doesNotMatch(activationPage, /redirect\("\/login\?error=invalid_confirm_link"\)/);
  assert.match(loginSource, /params\.error !== "invalid_confirm_link"/);
  assert.match(loginSource, /redirect\("\/auth\/activate"\)/);
  assert.match(proxySource, /!isLoginEntry &&[\s\S]*pathname !== "\/auth\/activate"/);
});

test("invited users can reach login while protected routes still require activation or sign-in", async () => {
  const proxySource = await source("../src/proxy.ts");
  const loginSource = await source("../src/app/login/page.tsx");

  assert.match(proxySource, /const isLoginEntry = pathname === "\/" \|\| pathname === "\/login";/);
  assert.match(proxySource, /!isLoginEntry &&[\s\S]*pathname !== "\/auth\/activate"/);
  assert.match(proxySource, /isEmployeeRoute\(pathname\) && !claims\?\.sub/);
  assert.match(proxySource, /new URL\("\/login", request\.url\)/);
  assert.match(loginSource, /params\.error !== "invalid_confirm_link"/);
});

test("activation refreshes and verifies the session before entering the dashboard", async () => {
  const form = await source("../src/components/auth/ActivationForm.tsx");
  const refreshIndex = form.indexOf("refreshSession()");
  const verifyUserIndex = form.indexOf("isEmployeeInviteUser(userData.user)");
  const verifyClaimsIndex = form.indexOf("isEmployeeInviteUser({");
  const redirectIndex = form.indexOf("router.replace(next)");

  assert.ok(refreshIndex > 0);
  assert.ok(verifyUserIndex > refreshIndex);
  assert.ok(verifyClaimsIndex > verifyUserIndex);
  assert.ok(redirectIndex > verifyClaimsIndex);
  assert.match(form, /getClaims\(\)/);
  assert.match(form, /subject !== userData\.user\.id/);
  assert.match(form, /Retry secure session refresh/);
  assert.match(form, /Sign in manually/);
});

test("failure to clear invite metadata is not reported as successful activation", async () => {
  const apiRoute = await source("../src/app/api/employee/activate/route.ts");
  const flagErrorIndex = apiRoute.indexOf("if (flagError) {");
  const retryCodeIndex = apiRoute.indexOf("ACTIVATION_FLAG_FAILED", flagErrorIndex);
  const successIndex = apiRoute.indexOf("ok: true");

  assert.ok(flagErrorIndex > 0);
  assert.ok(retryCodeIndex > flagErrorIndex);
  assert.ok(successIndex > retryCodeIndex);
  assert.match(apiRoute, /Retry activation safely/);
});

test("partial activation can be retried safely without weakening invitation checks", async () => {
  const apiRoute = await source("../src/app/api/employee/activate/route.ts");
  const form = await source("../src/components/auth/ActivationForm.tsx");

  assert.match(apiRoute, /if \(membership\.status === "invited"\)/);
  assert.match(apiRoute, /membership\.status !== "invited" && membership\.status !== "active"/);
  assert.match(apiRoute, /isEmployeeInviteUser\(data\.user\)/);
  assert.match(apiRoute, /createAdminClient\(\)/);
  assert.match(form, /retryAction === "refresh"/);
  assert.match(form, /setRetryAction\(response\.status >= 500 \? "activation" : null\)/);
});

test("next redirect control flow is not misclassified as a configuration error", async () => {
  const loginSource = await source("../src/app/login/page.tsx");
  const proxySource = await source("../src/proxy.ts");
  const loginFormSource = await source("../src/components/auth/LoginForm.tsx");

  const catchIndex = loginSource.indexOf("} catch (error) {");
  const redirectIndex = loginSource.indexOf('redirect("/auth/activate")');

  assert.ok(catchIndex > 0);
  assert.ok(redirectIndex > catchIndex);
  assert.match(loginSource, /unstable_rethrow\(error\)/);
  assert.match(loginSource, /SupabaseAuthUnavailableError/);
  assert.match(loginSource, /isSupabaseConfigurationError\(error\)/);
  assert.match(proxySource, /unstable_rethrow\(error\)/);
  assert.match(proxySource, /reason=auth_unavailable/);
  assert.match(loginFormSource, /isSupabaseConfigurationError\(error\)/);
  assert.match(loginFormSource, /temporarily unavailable/);
  assert.match(loginSource, /params\.error !== "invalid_confirm_link"/);
});

test("configuration errors remain distinct from transient Supabase failures", async () => {
  const envSource = await source("../src/lib/supabase/env.ts");
  const configurationError = new SupabaseConfigurationError("missing configuration");
  const transientError = new SupabaseAuthUnavailableError("unavailable", new Error("network"));

  assert.equal(isSupabaseConfigurationError(configurationError), true);
  assert.equal(isSupabaseConfigurationError(transientError), false);
  assert.equal(isSupabaseAuthUnavailableError(transientError), true);
  assert.equal(isSupabaseAuthUnavailableError(configurationError), false);
  assert.match(envSource, /Invalid \$\{name\}/);
  assert.match(envSource, /logSupabaseAuthError/);
  assert.match(envSource, /\[url\]/);
});
