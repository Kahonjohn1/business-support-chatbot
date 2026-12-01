"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { LoaderCircle, Lock, ShieldCheck } from "lucide-react";
import { isEmployeeInviteUser } from "@/lib/employee/invitationOnboarding";
import { isEmployeeRole } from "@/lib/employee/roles";
import { createClient } from "@/lib/supabase/client";

interface ActivationFormProps {
  email: string | null;
  next: string;
}

interface ActivationResponse {
  error?: string;
  code?: string;
  message?: string;
}

type RetryAction = "activation" | "sign-in" | null;

export function ActivationForm({ email, next }: ActivationFormProps) {
  const router = useRouter();
  const submittingRef = useRef(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryAction, setRetryAction] = useState<RetryAction>(null);

  async function establishFreshSession(
    emailAddress: string,
    passwordValue: string
  ): Promise<boolean> {
    const normalizedEmail = emailAddress.trim().toLowerCase();
    if (!normalizedEmail) {
      return false;
    }

    const supabase = createClient();
    const { data: freshData, error: signInError } = await supabase.auth.signInWithPassword({
      email: normalizedEmail,
      password: passwordValue,
    });
    if (signInError || !freshData.session || !freshData.user) {
      return false;
    }
    if (freshData.user.email?.toLowerCase() !== normalizedEmail) {
      return false;
    }

    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (
      sessionError ||
      !sessionData.session ||
      sessionData.session.access_token !== freshData.session.access_token
    ) {
      return false;
    }

    const { data: userData, error: userError } = await supabase.auth.getUser();
    if (
      userError ||
      !userData.user ||
      userData.user.id !== freshData.user.id ||
      isEmployeeInviteUser(userData.user)
    ) {
      return false;
    }

    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims();
    if (claimsError) {
      return false;
    }

    const claims = claimsData?.claims as Record<string, unknown> | null;
    if (claims?.sub !== userData.user.id) {
      return false;
    }
    if (
      isEmployeeInviteUser({
        user_metadata: claims?.user_metadata as Record<string, unknown> | undefined,
      })
    ) {
      return false;
    }

    const { data: profile, error: profileError } = await supabase
      .from("employee_profiles")
      .select("status, role")
      .eq("id", userData.user.id)
      .maybeSingle();
    if (
      profileError ||
      !profile ||
      profile.status !== "active" ||
      !isEmployeeRole(profile.role)
    ) {
      return false;
    }

    return true;
  }

  function completeActivation() {
    setPassword("");
    setConfirmPassword("");
    setRetryAction(null);
    router.replace(next);
    router.refresh();
  }

  async function activateAccount() {
    if (submittingRef.current) {
      return;
    }
    if (password !== confirmPassword) {
      setError("The passwords do not match.");
      return;
    }

    submittingRef.current = true;
    setError(null);
    setRetryAction(null);
    setPending(true);

    try {
      const response = await fetch("/api/employee/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });

      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as ActivationResponse;
        setError(payload.error ?? "The account could not be activated.");
        setRetryAction(response.status >= 500 ? "activation" : null);
        setPending(false);
        submittingRef.current = false;
        return;
      }

      let signedIn = false;
      try {
        signedIn = email ? await establishFreshSession(email, password) : false;
      } catch {
        signedIn = false;
      }

      if (!signedIn) {
        setError(
          "Your account was activated, but a secure session could not be created. Sign in manually to continue."
        );
        setRetryAction("sign-in");
        setPending(false);
        submittingRef.current = false;
        return;
      }

      completeActivation();
    } catch {
      setError("Employee activation is temporarily unavailable. Please try again.");
      setRetryAction("activation");
      setPending(false);
      submittingRef.current = false;
    }
  }

  async function retryFreshSignIn() {
    if (submittingRef.current) {
      return;
    }

    submittingRef.current = true;
    setError(null);
    setRetryAction(null);
    setPending(true);

    let signedIn = false;
    try {
      signedIn = email ? await establishFreshSession(email, password) : false;
    } catch {
      signedIn = false;
    }

    if (!signedIn) {
      setError(
        "A secure session could not be created. Sign in manually to continue."
      );
      setRetryAction("sign-in");
      setPending(false);
      submittingRef.current = false;
      return;
    }

    completeActivation();
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void activateAccount();
  }

  return (
    <section className="mt-8">
      <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-action-teal dark:text-[#7FD9E2]">
        Account activation
      </p>
      <h2 className="mt-2 text-2xl font-semibold tracking-tight">Set your password</h2>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
        {email
          ? `Finish activating ${email} for the Marque Technologies Workspace.`
          : "Finish activating your Marque Technologies Workspace account."}
      </p>

      {error ? (
        <div
          role="alert"
          className="mt-6 space-y-3 rounded-xl border border-[#F1C7C7] bg-[#FFF5F5] px-3.5 py-3 text-xs leading-relaxed text-[#8A1F1F] dark:border-[#5A2929] dark:bg-[#2A1717] dark:text-[#F5B5B5]"
        >
          <p>{error}</p>
          {retryAction ? (
            <button
              type="button"
              onClick={
                retryAction === "sign-in"
                  ? () => void retryFreshSignIn()
                  : () => void activateAccount()
              }
              disabled={pending}
              className="rounded-lg border border-[#E0A6A6] px-3 py-1.5 font-semibold disabled:opacity-60"
            >
              {pending
                ? "Retrying..."
                : retryAction === "sign-in"
                  ? "Retry secure sign-in"
                  : "Retry activation"}
            </button>
          ) : null}
          {retryAction === "sign-in" ? (
            <p>
              <Link
                href="/login"
                className="font-semibold underline underline-offset-2"
              >
                Sign in manually
              </Link>
            </p>
          ) : null}
        </div>
      ) : null}

      <form className="mt-8 space-y-4" onSubmit={handleSubmit}>
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">New password</span>
          <div className="relative">
            <input
              type="password"
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="At least 8 characters"
              className="h-11 w-full rounded-xl border border-border bg-background px-3.5 pr-10 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
            <Lock
              className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
          </div>
        </label>

        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            Confirm password
          </span>
          <div className="relative">
            <input
              type="password"
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              placeholder="Repeat your new password"
              className="h-11 w-full rounded-xl border border-border bg-background px-3.5 pr-10 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
            <ShieldCheck
              className="pointer-events-none absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
          </div>
        </label>

        <button
          type="submit"
          disabled={pending || retryAction === "sign-in"}
          className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-primary text-sm font-semibold text-primary-foreground shadow-xs transition-colors hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-70"
        >
          {pending ? (
            <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
          )}
          {pending ? "Activating..." : "Activate account"}
        </button>
      </form>
    </section>
  );
}
