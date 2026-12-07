"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Link2, Loader2, ShieldCheck, Trash2 } from "lucide-react";
import { EmailProviderIcon } from "@/components/email/EmailProviderIcon";
import type { EmailAccountView } from "@/lib/email/accounts";
import type { EmailProviderId } from "@/lib/email/types";

interface EmailProviderOption {
  id: EmailProviderId;
  label: string;
  configured: boolean;
}

interface EmailAccountsPanelProps {
  accounts: EmailAccountView[];
  providers: readonly EmailProviderOption[];
  canSend: boolean;
  canShare: boolean;
  status?: string;
}

const STATUS_MESSAGES: Record<string, string> = {
  connected: "Email account connected.",
  connection_cancelled: "Email connection was cancelled.",
  connection_failed: "Email account could not be connected. Check the provider configuration and try again.",
  invalid_state: "The email connection request was invalid or expired. Start the connection again.",
  authentication_required: "Sign in again to connect an email account.",
};

function statusLabel(status: EmailAccountView["status"]): string {
  return status === "connected" ? "Connected" : status === "error" ? "Needs attention" : "Disconnected";
}

export function EmailAccountsPanel({
  accounts: initialAccounts,
  providers,
  canSend,
  canShare,
  status,
}: EmailAccountsPanelProps) {
  const router = useRouter();
  const [accounts, setAccounts] = useState(initialAccounts);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState(status ? STATUS_MESSAGES[status] ?? status : "");
  const [grantAccountId, setGrantAccountId] = useState(initialAccounts[0]?.id ?? "");
  const [grantUserId, setGrantUserId] = useState("");

  async function postJson(
    path: string,
    body: Record<string, string>
  ): Promise<{ ok: boolean; error?: string; data?: Record<string, unknown> }> {
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
      authorizationUrl?: string;
      accountId?: string;
    };
    if (!response.ok) return { ok: false, error: data.error ?? "Request failed." };
    return { ok: true, data: data as Record<string, unknown> };
  }

  async function connect(provider: EmailProviderId) {
    setBusy(`connect:${provider}`);
    setMessage("");
    const result = await postJson("/api/email/oauth/start", { provider });
    if (!result.ok || typeof result.data?.authorizationUrl !== "string") {
      setMessage(result.error ?? "Connection could not be started.");
      setBusy(null);
      return;
    }
    window.location.assign(result.data.authorizationUrl);
  }

  async function select(accountId: string) {
    setBusy(`select:${accountId}`);
    setMessage("");
    const result = await postJson("/api/email/accounts/select", { accountId });
    if (!result.ok) {
      setMessage(result.error ?? "The default mailbox could not be changed.");
      setBusy(null);
      return;
    }
    setAccounts((current) =>
      current.map((account) => ({ ...account, selected: account.id === accountId }))
    );
    setMessage("Default mailbox updated.");
    setBusy(null);
    router.refresh();
  }

  async function disconnect(accountId: string) {
    setBusy(`disconnect:${accountId}`);
    setMessage("");
    const result = await postJson("/api/email/accounts/disconnect", { accountId });
    if (!result.ok) {
      setMessage(result.error ?? "The mailbox could not be disconnected.");
      setBusy(null);
      return;
    }
    setAccounts((current) => current.filter((account) => account.id !== accountId));
    setMessage("Mailbox disconnected and shared access revoked.");
    setBusy(null);
    router.refresh();
  }

  async function grantAccess(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!grantAccountId || !grantUserId.trim()) return;
    setBusy("grant");
    setMessage("");
    const result = await postJson("/api/email/accounts/authorize", {
      accountId: grantAccountId,
      userId: grantUserId.trim(),
    });
    setMessage(result.ok ? "Mailbox access granted." : result.error ?? "Access could not be granted.");
    if (result.ok) setGrantUserId("");
    setBusy(null);
  }

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-3">
        {providers.map((provider) => {
          const connected = accounts.some(
            (account) => account.provider === provider.id && account.status === "connected"
          );
          return (
            <div key={provider.id} className="rounded-2xl border border-border bg-background p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <EmailProviderIcon
                    provider={provider.id}
                    className="h-5 w-5 shrink-0"
                  />
                  <p className="text-sm font-semibold text-foreground">{provider.label}</p>
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    connected
                      ? "bg-selected-teal text-brand-teal dark:bg-[#102A2E] dark:text-[#8FE0E8]"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {connected ? "Connected" : "Not connected"}
                </span>
              </div>
              <button
                type="button"
                disabled={!provider.configured || !canSend || busy === `connect:${provider.id}`}
                onClick={() => void connect(provider.id)}
                className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busy === `connect:${provider.id}` ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {provider.configured ? "Connect mailbox" : "Credentials not configured"}
              </button>
            </div>
          );
        })}
      </div>

      <div className="space-y-2">
        <p className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          Connected mailboxes
        </p>
        {accounts.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">
            No mailboxes are connected yet. Connect one above to use the assistant email draft tool.
          </p>
        ) : (
          accounts.map((account) => (
            <div
              key={account.id}
              className="flex flex-col gap-3 rounded-xl border border-border bg-background px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <EmailProviderIcon
                    provider={account.provider}
                    className="h-5 w-5 shrink-0"
                  />
                  <p className="truncate text-sm font-medium text-foreground">{account.emailAddress}</p>
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {account.providerLabel} · {account.scope === "shared" ? "Shared mailbox" : "Personal mailbox"} ·{" "}
                  {statusLabel(account.status)}
                  {account.selected ? " · Default" : ""}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {!account.selected && canSend && account.status === "connected" ? (
                  <button
                    type="button"
                    disabled={busy === `select:${account.id}`}
                    onClick={() => void select(account.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-[11px] font-semibold text-foreground transition-colors hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Make default
                  </button>
                ) : null}
                {canSend && account.status === "connected" ? (
                  <button
                    type="button"
                    disabled={busy === `disconnect:${account.id}`}
                    onClick={() => void disconnect(account.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-[11px] font-semibold text-foreground transition-colors hover:bg-muted focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Disconnect
                  </button>
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>

      {canShare && accounts.length > 0 ? (
        <form
          onSubmit={(event) => void grantAccess(event)}
          className="rounded-xl border border-border bg-background p-4"
        >
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-action-teal" aria-hidden="true" />
            <p className="text-xs font-semibold text-foreground">Grant shared mailbox access</p>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            Enter the active employee user UUID that may use this mailbox in assistant email drafts.
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <select
              value={grantAccountId}
              onChange={(event) => setGrantAccountId(event.target.value)}
              className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-foreground"
              aria-label="Mailbox"
            >
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.emailAddress}
                </option>
              ))}
            </select>
            <input
              value={grantUserId}
              onChange={(event) => setGrantUserId(event.target.value)}
              placeholder="Employee user UUID"
              className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-foreground"
              aria-label="Employee user UUID"
            />
          </div>
          <button
            type="submit"
            disabled={busy === "grant" || !grantUserId.trim()}
            className="mt-3 inline-flex items-center gap-2 rounded-lg bg-action-teal px-3 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-60"
          >
            {busy === "grant" ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
            Grant access
          </button>
        </form>
      ) : null}

      <p aria-live="polite" className={message ? "text-xs font-medium text-action-teal" : "hidden"}>
        {message}
      </p>
    </div>
  );
}
