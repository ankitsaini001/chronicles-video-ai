"use client";

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { apiSend, newIdempotencyKey } from "@/components/storyboard/client";
import { PasswordInput } from "@/components/ui";
import { SettingsCard } from "./SettingsCard";

// Settings → Delete account (F33; Stitch "Settings (Corrected)" card + "Settings (Delete Account Dialog)",
// docs/design/stitch/settings-delete-dialog.html). The red-outlined button opens a modal dialog (the
// browser's own <dialog> with showModal(): the rest of the page is inert and covered by the backdrop,
// Esc closes it, focus starts in the password field, stays inside, and goes back to the button).
// "Delete my account" stays disabled until a password is typed and the confirmation is exactly DELETE.
// B3 DELETE /api/v1/me with a new Idempotency-Key per click. 202 → the session cookie is gone → the log in
// page with "Your account is closed". Wrong password, a post being published (409) or too many tries
// (429) show one plain line in the dialog; so does F34's "You're the only admin. Make someone else an admin
// first." (409 last_admin). Focus (F34 review): the password field gets it once the dialog is open (React's
// autoFocus would run before showModal()), and the button gets it back once the dialog has closed (the page
// behind a modal is inert until then).

const BULLETS = [
  ["Straight away:", "you're signed out everywhere, scheduled posts are cancelled and Instagram is disconnected."],
  ["For 30 days:", "your videos and projects are kept, in case you change your mind. Email us to undo it."],
  ["After 30 days:", "everything is erased for good. Posts already on Instagram stay there."],
] as const;

function TrashIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-6 fill-none stroke-current" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
    </svg>
  );
}

export function DeleteAccount() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = password.length > 0 && confirm === "DELETE" && !busy;
  /** Set by "Keep my account" / Esc: give the focus back to the button once the dialog is closed. */
  const refocusOpener = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
    if (!open && dialog.open) dialog.close();
    if (!open && refocusOpener.current) {
      refocusOpener.current = false;
      openerRef.current?.focus();
    }
  }, [open]);

  function close() {
    if (busy) return;
    refocusOpener.current = true;
    setOpen(false);
    setPassword("");
    setConfirm("");
    setPasswordError(null);
    setProblem(null);
  }

  // Keep Tab inside the dialog (the browser already makes the page behind it inert).
  function trapTab(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key !== "Tab") return;
    const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("input:not([disabled]), button:not([disabled])") ?? []);
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setProblem(null);
    setPasswordError(null);
    const answer = await apiSend("DELETE", "/api/v1/me", { password, confirm }, { "Idempotency-Key": newIdempotencyKey() });
    if (answer.ok) {
      // The account is closed and this browser's session is gone: a full page load to the log in page.
      window.location.assign("/login?closed=1");
      return;
    }
    setBusy(false);
    if (answer.details?.reason === "wrong_password") {
      setPassword("");
      setPasswordError(answer.message);
      return;
    }
    setProblem(answer.message);
  }

  return (
    <SettingsCard title="Delete account" testId="settings-delete" danger>
      <p className="mb-5 max-w-2xl text-sm leading-relaxed text-muted">
        Your account is closed straight away and fully erased after 30 days. Email us within those 30 days if you change your mind. Posts already on Instagram stay there.
      </p>
      <button
        ref={openerRef}
        type="button"
        onClick={() => setOpen(true)}
        data-testid="delete-open"
        className="inline-flex min-h-11 cursor-pointer items-center rounded-full border border-danger/50 bg-transparent px-5 py-2 text-sm font-medium text-danger transition hover:bg-danger-bg"
      >
        Delete account
      </button>

      <dialog
        ref={dialogRef}
        aria-labelledby="delete-title"
        onCancel={(event) => {
          // Esc: close (but never while the request is on its way).
          event.preventDefault();
          close();
        }}
        onKeyDown={trapTab}
        data-testid="delete-dialog"
        className="m-auto w-[calc(100%-2rem)] max-w-[520px] rounded-3xl border border-danger/30 bg-surface p-6 text-text shadow-[0_25px_60px_-15px_rgba(0,0,0,0.9),0_0_40px_rgba(251,113,133,0.1)] backdrop:bg-bg/75 backdrop:backdrop-blur-[4px] sm:p-8"
      >
        {open && (
          <form onSubmit={(e) => void onSubmit(e)} noValidate className="flex flex-col gap-5">
            <span className="flex size-12 items-center justify-center rounded-full border border-danger/25 bg-danger-bg text-danger">
              <TrashIcon />
            </span>
            <h2 id="delete-title" className="font-display text-2xl font-bold tracking-tight text-text">
              Delete your account?
            </h2>
            <ul className="flex flex-col gap-3 text-sm leading-relaxed text-muted">
              {BULLETS.map(([lead, rest]) => (
                <li key={lead} className="flex items-start gap-2.5">
                  <span aria-hidden="true" className="mt-2 size-1.5 shrink-0 rounded-full bg-danger" />
                  <p>
                    <strong className="font-medium text-text">{lead}</strong> {rest}
                  </p>
                </li>
              ))}
            </ul>
            <PasswordInput
              id="delete-password"
              label="Your password"
              autoComplete="current-password"
              placeholder="Enter your password"
              data-autofocus
              value={password}
              maxLength={128}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
              {...(passwordError ? { error: passwordError } : {})}
            />
            <div className="flex flex-col gap-2">
              <label htmlFor="delete-confirm" className="text-sm font-medium text-text">
                Type DELETE to confirm
              </label>
              <input
                id="delete-confirm"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                placeholder="DELETE"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                disabled={busy}
                className="min-h-12 w-full rounded-2xl border border-line bg-surface-2 px-4 py-3 font-mono text-[15px] tracking-wider text-text placeholder:text-muted/60 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-danger disabled:opacity-50"
              />
            </div>
            {problem && (
              <p role="alert" data-testid="delete-problem" className="rounded-xl border border-danger/40 bg-danger-bg px-3.5 py-2.5 text-sm text-text">
                {problem}
              </p>
            )}
            <div className="flex flex-col-reverse gap-3 pt-1 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={close}
                disabled={busy}
                className="min-h-11 cursor-pointer rounded-full border border-line bg-transparent px-5 py-2.5 text-sm font-medium text-text transition hover:border-amber/40 disabled:opacity-50"
              >
                Keep my account
              </button>
              <button
                type="submit"
                disabled={!ready}
                data-testid="delete-confirm-button"
                className="min-h-11 cursor-pointer rounded-full bg-[#e11d48] px-5 py-2.5 text-sm font-semibold text-white shadow-[0_0_20px_rgba(225,29,72,0.3)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy ? "Deleting…" : "Delete my account"}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </SettingsCard>
  );
}
