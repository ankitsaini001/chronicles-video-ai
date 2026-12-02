"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Input } from "@/components/ui";
import { AUTH_MESSAGES, SIGN_IN_LIMITS } from "@/lib/auth/messages";
import { AuthShell } from "./AuthShell";
import { EnvelopeIcon, WarningIcon, WithContactLink } from "./ResetBits";

// Forgot password (F35; Stitch "ByteReel — Reset password", the Log in card). A7 POST
// /api/auth/request-password-reset { email }. The server answers the same for every email, so this page always
// says "If an account exists for <email>, we've sent a link." and never tells whether the account exists.
// Other states on the same card: reset by email not switched on (503 EMAIL_NOT_CONFIGURED: no Resend key) or
// switched off by an admin (503 EMAIL_RESET_OFF: Admin → Settings, daily limit 0), both also known when the page
// loads; the app-wide daily limit (429 RESET_EMAIL_DAILY_LIMIT) and too many tries (429, the server's words).

/** Why reset by email can't be used right now (null = it can). */
export type ResetEmailOff = "not_configured" | "switched_off" | null;

type State = { kind: "form" } | { kind: "sent"; email: string } | { kind: "off"; reason: "not_configured" | "switched_off" };

/** A light check; the server does the real one. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const linkClass = "font-medium text-amber hover:text-gold-cream hover:underline";

export function ForgotPasswordForm({ off }: { off: ResetEmailOff }) {
  const [state, setState] = useState<State>(off ? { kind: "off", reason: off } : { kind: "form" });
  const [email, setEmail] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<HTMLDivElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);

  // After sending (or when the server says it is off), the new text gets the focus so it is read out.
  useEffect(() => {
    if (state.kind !== "form") messageRef.current?.focus();
  }, [state.kind]);

  function focusEmail() {
    emailRef.current?.querySelector<HTMLInputElement>("#forgot-email")?.focus();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setFormError(null);
    const typed = email.trim();
    if (!EMAIL_SHAPE.test(typed) || typed.length > SIGN_IN_LIMITS.emailMax) {
      setFieldError(AUTH_MESSAGES.INVALID_EMAIL);
      return focusEmail();
    }
    setBusy(true);
    let status = 0;
    let code = "";
    let message = "";
    try {
      const response = await fetch("/api/auth/request-password-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ email: typed }),
      });
      status = response.status;
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { code?: unknown; message?: unknown };
        code = String(body.code ?? "");
        message = typeof body.message === "string" ? body.message : "";
      }
    } catch {
      setBusy(false);
      setFormError("Couldn't reach the server. Check your internet connection and try again.");
      return;
    }
    setBusy(false);
    if (status === 200) return setState({ kind: "sent", email: typed });
    switch (code) {
      case "EMAIL_NOT_CONFIGURED":
        return setState({ kind: "off", reason: "not_configured" });
      case "EMAIL_RESET_OFF":
        return setState({ kind: "off", reason: "switched_off" });
      case "INVALID_EMAIL":
        setFieldError(AUTH_MESSAGES.INVALID_EMAIL);
        return focusEmail();
      case "RESET_EMAIL_DAILY_LIMIT":
        return setFormError(AUTH_MESSAGES.RESET_EMAIL_DAILY_LIMIT);
      case "TOO_MANY_ATTEMPTS":
        return setFormError(message || AUTH_MESSAGES.TOO_MANY_RESET_REQUESTS);
      case "FORBIDDEN_ORIGIN":
        return setFormError(AUTH_MESSAGES.FORBIDDEN_ORIGIN);
      case "INVALID_INPUT":
        return setFormError(AUTH_MESSAGES.INVALID_INPUT);
      default:
        return setFormError(AUTH_MESSAGES.INTERNAL);
    }
  }

  const backToLogin = (
    <Link href="/login" className={linkClass}>
      Back to log in
    </Link>
  );

  if (state.kind === "sent") {
    return (
      <AuthShell icon={<EnvelopeIcon />} title="Check your inbox">
        <p ref={messageRef} tabIndex={-1} role="status" data-testid="forgot-sent" className="mb-8 text-center text-sm leading-relaxed break-words text-muted outline-none">
          If an account exists for <strong className="font-medium text-text">{state.email}</strong>, we&apos;ve sent a link. It works once, for 1 hour. Check your spam folder too.
        </p>
        <Button href="/login" fullWidth>
          Back to log in
        </Button>
      </AuthShell>
    );
  }

  if (state.kind === "off") {
    return (
      <AuthShell icon={<WarningIcon />} title="Forgot your password?">
        <p ref={messageRef} tabIndex={-1} role="status" data-testid="forgot-off" className="mb-8 rounded-2xl border border-line bg-surface-2 px-4 py-3 text-sm leading-relaxed text-text outline-none">
          <WithContactLink text={state.reason === "switched_off" ? AUTH_MESSAGES.EMAIL_RESET_OFF : AUTH_MESSAGES.EMAIL_NOT_CONFIGURED} />
        </p>
        <Button href="/login" fullWidth>
          Back to log in
        </Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Forgot your password?" subtitle="Type the email of your account. We'll send you a link to set a new password." below={backToLogin}>
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-5" data-testid="forgot-form">
        {formError && (
          <div role="alert" data-testid="forgot-problem" className="rounded-2xl border border-danger/40 bg-danger-bg px-4 py-3 text-sm leading-relaxed text-text">
            <WithContactLink text={formError} />
          </div>
        )}
        <div ref={emailRef}>
          <Input
            id="forgot-email"
            name="email"
            type="email"
            label="Email"
            placeholder="you@example.com"
            autoComplete="email"
            inputMode="email"
            maxLength={SIGN_IN_LIMITS.emailMax}
            required
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (fieldError) setFieldError(null);
            }}
            {...(fieldError ? { error: fieldError } : {})}
          />
        </div>
        <div className="pt-3">
          <Button type="submit" fullWidth disabled={busy} aria-busy={busy} data-testid="forgot-submit">
            {busy ? "Sending…" : "Send reset link"}
          </Button>
        </div>
      </form>
    </AuthShell>
  );
}
