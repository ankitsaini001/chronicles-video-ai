"use client";

import { useState, type FormEvent } from "react";
import { Button, PasswordInput } from "@/components/ui";
import { AUTH_MESSAGES, SIGN_UP_LIMITS } from "@/lib/auth/messages";
import { SettingsCard } from "./SettingsCard";

// Settings → Password (F33; A5 POST /api/auth/change-password). Current + new password (8–128). The
// server always logs out every OTHER browser (revokeOtherSessions forced true) and gives this one a new
// session cookie, so the creator stays signed in here.

type Errors = { current?: string; next?: string; form?: string };

export function PasswordForm() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setDone(false);
    const found: Errors = {};
    if (current.length < 1) found.current = "Enter your current password.";
    if (next.length < SIGN_UP_LIMITS.passwordMin || next.length > SIGN_UP_LIMITS.passwordMax) found.next = AUTH_MESSAGES.PASSWORD_LENGTH;
    setErrors(found);
    if (found.current || found.next) return;

    setBusy(true);
    let status = 0;
    let code = "";
    try {
      const response = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ currentPassword: current, newPassword: next, revokeOtherSessions: true }),
      });
      status = response.status;
      if (!response.ok) code = String(((await response.json().catch(() => ({}))) as { code?: unknown }).code ?? "");
    } catch {
      setBusy(false);
      return setErrors({ form: "Couldn't reach the server. Check your internet connection and try again." });
    }
    setBusy(false);
    if (status === 200) {
      setCurrent("");
      setNext("");
      return setDone(true);
    }
    if (status === 401) return window.location.assign("/login");
    switch (code) {
      case "INVALID_PASSWORD":
        setCurrent("");
        return setErrors({ current: AUTH_MESSAGES.INVALID_PASSWORD });
      case "PASSWORD_TOO_SHORT":
      case "PASSWORD_TOO_LONG":
        return setErrors({ next: AUTH_MESSAGES.PASSWORD_LENGTH });
      case "TOO_MANY_ATTEMPTS":
        return setErrors({ form: AUTH_MESSAGES.TOO_MANY_ATTEMPTS });
      case "FORBIDDEN_ORIGIN":
        return setErrors({ form: AUTH_MESSAGES.FORBIDDEN_ORIGIN });
      default:
        return setErrors({ form: AUTH_MESSAGES.INTERNAL });
    }
  }

  return (
    <SettingsCard title="Password" testId="settings-password">
      <form onSubmit={(e) => void onSubmit(e)} noValidate className="flex flex-col gap-4">
        <PasswordInput
          id="settings-current-password"
          label="Current password"
          autoComplete="current-password"
          value={current}
          maxLength={SIGN_UP_LIMITS.passwordMax}
          onChange={(e) => setCurrent(e.target.value)}
          {...(errors.current ? { error: errors.current } : {})}
        />
        <PasswordInput
          id="settings-new-password"
          label="New password"
          autoComplete="new-password"
          value={next}
          maxLength={SIGN_UP_LIMITS.passwordMax}
          onChange={(e) => setNext(e.target.value)}
          {...(errors.next ? { error: errors.next } : { helper: "8 to 128 characters" })}
        />
        {errors.form && (
          <p role="alert" className="text-sm text-danger">
            {errors.form}
          </p>
        )}
        {done && (
          <p role="status" data-testid="password-changed" className="text-sm text-success">
            Password changed. You&apos;re logged out on your other devices.
          </p>
        )}
        <div>
          <Button type="submit" variant="secondary" size="sm" disabled={busy} data-testid="password-save">
            {busy ? "Changing…" : "Change password"}
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}
