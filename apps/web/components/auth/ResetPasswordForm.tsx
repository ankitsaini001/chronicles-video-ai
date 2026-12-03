"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, PasswordInput } from "@/components/ui";
import { AUTH_MESSAGES, SIGN_UP_LIMITS } from "@/lib/auth/messages";
import { SITE } from "@/lib/site";
import { AuthShell } from "./AuthShell";
import { DoneIcon, WarningIcon } from "./ResetBits";

// Set a new password (F35; Stitch "ByteReel — Reset password"; docs/API.md A6). The page checked the link
// when it loaded (`token` is null when it is unknown, used or expired). New password + Confirm (show/hide,
// 8 to 128 characters) → POST /api/auth/reset-password { token, newPassword }. Done: "Password updated", every
// device logged out → Log in. A link that stopped working meanwhile (400 INVALID_TOKEN) shows the invalid card
// with "Send a new link".

type State = "form" | "invalid" | "done";
type Errors = { next?: string | undefined; confirm?: string | undefined };

const linkClass = "font-medium text-amber hover:text-gold-cream hover:underline";

const STATE_TITLES: Record<State, string> = { form: "Set a new password", invalid: "Reset link not valid", done: "Password updated" };

export function ResetPasswordForm({ token }: { token: string | null }) {
  const [state, setState] = useState<State>(token ? "form" : "invalid");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const messageRef = useRef<HTMLParagraphElement>(null);
  const firstRender = useRef(true);

  // A new state's message gets the focus, so it is read out (not on the first load).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    if (state !== "form") messageRef.current?.focus();
  }, [state]);

  // The browser tab names the card that is shown (QA 2026-12-03). The page's metadata sets it for the first card;
  // this only follows a change after a submit (done, or the link stopped working meanwhile).
  const initialState = useRef(state);
  useEffect(() => {
    if (state !== initialState.current) document.title = `${STATE_TITLES[state]} · ${SITE.name}`;
  }, [state]);

  function showErrors(found: Errors) {
    setErrors(found);
    const first = found.next ? "#reset-new-password" : found.confirm ? "#reset-confirm-password" : null;
    if (first) formRef.current?.querySelector<HTMLInputElement>(first)?.focus();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !token) return;
    setFormError(null);
    const found: Errors = {};
    if (next.length < SIGN_UP_LIMITS.passwordMin || next.length > SIGN_UP_LIMITS.passwordMax) found.next = AUTH_MESSAGES.PASSWORD_LENGTH;
    else if (confirm !== next) found.confirm = AUTH_MESSAGES.PASSWORDS_DIFFERENT;
    if (found.next || found.confirm) return showErrors(found);

    setBusy(true);
    let status = 0;
    let code = "";
    try {
      const response = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        referrerPolicy: "no-referrer",
        body: JSON.stringify({ token, newPassword: next }),
      });
      status = response.status;
      if (!response.ok) code = String(((await response.json().catch(() => ({}))) as { code?: unknown }).code ?? "");
    } catch {
      setBusy(false);
      setFormError("Couldn't reach the server. Check your internet connection and try again.");
      return;
    }
    setBusy(false);
    if (status === 200) {
      setNext("");
      setConfirm("");
      return setState("done");
    }
    switch (code) {
      case "INVALID_TOKEN":
        return setState("invalid");
      case "PASSWORD_TOO_SHORT":
      case "PASSWORD_TOO_LONG":
        return showErrors({ next: AUTH_MESSAGES.PASSWORD_LENGTH });
      case "TOO_MANY_ATTEMPTS":
        return setFormError(AUTH_MESSAGES.TOO_MANY_ATTEMPTS);
      case "FORBIDDEN_ORIGIN":
        return setFormError(AUTH_MESSAGES.FORBIDDEN_ORIGIN);
      case "INVALID_INPUT":
        return setFormError(AUTH_MESSAGES.INVALID_INPUT);
      default:
        return setFormError(AUTH_MESSAGES.INTERNAL);
    }
  }

  if (state === "done") {
    return (
      <AuthShell icon={<DoneIcon />} title="Password updated">
        <p ref={messageRef} tabIndex={-1} role="status" data-testid="reset-done" className="mb-8 text-center text-sm leading-relaxed text-muted outline-none">
          You&apos;re logged out on all your devices. Log in with your new password.
        </p>
        <Button href="/login" fullWidth>
          Log in
        </Button>
      </AuthShell>
    );
  }

  if (state === "invalid") {
    return (
      <AuthShell icon={<WarningIcon />} title="Reset link not valid">
        <p ref={messageRef} tabIndex={-1} role="status" data-testid="reset-invalid" className="mb-8 text-center text-sm leading-relaxed text-muted outline-none">
          {AUTH_MESSAGES.INVALID_TOKEN} Ask for a new one: it only takes a minute.
        </p>
        <Button href="/forgot-password" fullWidth>
          Send a new link
        </Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Set a new password"
      subtitle={`Choose a new password for your ${SITE.name} account.`}
      below={
        <p>
          Link expired?{" "}
          <Link href="/forgot-password" className={linkClass}>
            Send a new link
          </Link>
        </p>
      }
    >
      <form ref={formRef} onSubmit={onSubmit} noValidate className="flex flex-col gap-5" data-testid="reset-form">
        {formError && (
          <div role="alert" data-testid="reset-problem" className="rounded-2xl border border-danger/40 bg-danger-bg px-4 py-3 text-sm text-text">
            {formError}
          </div>
        )}
        <PasswordInput
          id="reset-new-password"
          name="new-password"
          label="New password"
          autoComplete="new-password"
          maxLength={SIGN_UP_LIMITS.passwordMax}
          required
          value={next}
          onChange={(e) => {
            setNext(e.target.value);
            if (errors.next) setErrors((x) => ({ ...x, next: undefined }));
          }}
          {...(errors.next ? { error: errors.next } : { helper: "8 to 128 characters" })}
        />
        <PasswordInput
          id="reset-confirm-password"
          name="confirm-password"
          label="Confirm new password"
          autoComplete="new-password"
          maxLength={SIGN_UP_LIMITS.passwordMax}
          required
          value={confirm}
          onChange={(e) => {
            setConfirm(e.target.value);
            if (errors.confirm) setErrors((x) => ({ ...x, confirm: undefined }));
          }}
          {...(errors.confirm ? { error: errors.confirm } : {})}
        />
        <div className="pt-3">
          <Button type="submit" fullWidth disabled={busy} aria-busy={busy} data-testid="reset-submit">
            {busy ? "Saving…" : "Set new password"}
          </Button>
        </div>
      </form>
    </AuthShell>
  );
}
