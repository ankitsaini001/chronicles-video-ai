"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiSend } from "@/components/storyboard/client";
import { cn } from "@/components/ui";
import type { AdminSettingsView } from "@/lib/admin/settings";
import { formatNumber } from "@/lib/admin/format";
import { AdminCard, inputClass, Notice } from "./AdminUi";

// Admin → Settings (F35, founder 2026-12-02; admins only). The start of the global settings (API.md I11/I12):
// for now ONLY "Password reset emails": per email address per day (India time) (1–10) and per day for the whole
// app (0–100; 0 switches reset by email off; 100 is Resend's free daily limit). "Sent today: N of M" (India
// day). Save sends the version the page read: another admin's save in between → "Settings were changed by
// someone else. Reload and try again." with Reload settings. A7 reads the settings directly, so a save applies
// at once ("Saved."). Focus (review N2): after a save, the result message; after a stale save, the Reload
// button; after another problem, the problem message; after a field error, that field.
// F36 adds limits, ceilings, models, voices and maintenance as more sections here.

type Field = "resetPerAddressPerDay" | "resetPerDayApp";
type Ranges = Record<Field, { min: number; max: number }>;
type Problem = { text: string; stale: boolean };

const FIELDS: { key: Field; label: string; help: string }[] = [
  {
    key: "resetPerAddressPerDay",
    label: "Reset emails per email address, per day (India time) (1–10)",
    help: "Counted from midnight to midnight IST for every address typed, with or without an account, so the limit never tells whether an account exists.",
  },
  {
    key: "resetPerDayApp",
    label: "Reset emails per day for the whole app (0–100; 0 switches reset by email off; 100 is Resend's free daily limit)",
    help: "Counted per India day (midnight to midnight IST). Only emails really sent count. Lowering it below today's count stops the emails for the rest of today.",
  },
];

const valuesOf = (s: AdminSettingsView): Record<Field, string> => ({ resetPerAddressPerDay: String(s.emails.resetPerAddressPerDay), resetPerDayApp: String(s.emails.resetPerDayApp) });

export function SettingsPanel({ initial, ranges }: { initial: AdminSettingsView; ranges: Ranges }) {
  const [settings, setSettings] = useState(initial);
  const [values, setValues] = useState<Record<Field, string>>(valuesOf(initial));
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [problem, setProblem] = useState<Problem | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  const problemRef = useRef<HTMLDivElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  // Review N2: a stale save → the Reload button; any other problem → the message itself.
  useEffect(() => {
    if (!problem) return;
    if (problem.stale) reloadRef.current?.focus();
    else problemRef.current?.focus();
  }, [problem]);

  function check(): Partial<Record<Field, string>> {
    const found: Partial<Record<Field, string>> = {};
    for (const { key } of FIELDS) {
      const raw = values[key].trim();
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || n < ranges[key].min || n > ranges[key].max) found[key] = `Enter a whole number from ${ranges[key].min} to ${ranges[key].max}.`;
    }
    return found;
  }

  function showErrors(found: Partial<Record<Field, string>>) {
    setErrors(found);
    const first = FIELDS.find((f) => found[f.key]);
    if (first) formRef.current?.querySelector<HTMLInputElement>(`#settings-${first.key}`)?.focus();
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setProblem(null);
    setDone(null);
    const found = check();
    if (Object.keys(found).length > 0) return showErrors(found);
    setErrors({});
    setBusy(true);
    const emails = { resetPerAddressPerDay: Number(values.resetPerAddressPerDay), resetPerDayApp: Number(values.resetPerDayApp) };
    const answer = await apiSend<AdminSettingsView>("PUT", "/api/v1/admin/settings", { expectedVersion: settings.version, emails });
    setBusy(false);
    if (answer.ok) {
      setSettings(answer.json);
      setDone("Saved.");
      return;
    }
    if (answer.code === "STALE_VERSION") return setProblem({ text: answer.message, stale: true });
    const issues = (answer.details?.issues ?? []) as { path?: string; message?: string }[];
    const fieldErrors: Partial<Record<Field, string>> = {};
    for (const issue of issues) {
      const key = FIELDS.find((f) => issue.path === `emails.${f.key}`)?.key;
      if (key) fieldErrors[key] = `Enter a whole number from ${ranges[key].min} to ${ranges[key].max}.`;
    }
    if (Object.keys(fieldErrors).length > 0) return showErrors(fieldErrors);
    setProblem({ text: answer.message, stale: false });
  }

  async function reload() {
    const answer = await apiSend<AdminSettingsView>("GET", "/api/v1/admin/settings");
    // Review N2: a failed reload keeps the Reload button (the page still holds the old version).
    if (!answer.ok) return setProblem({ text: answer.message, stale: true });
    setSettings(answer.json);
    setValues(valuesOf(answer.json));
    setErrors({});
    setProblem(null);
    setDone("Reloaded. These are the saved settings now.");
  }

  const sent = settings.resetEmailsToday.sent;
  const perDay = settings.emails.resetPerDayApp;

  return (
    <div className="flex max-w-2xl min-w-0 flex-col gap-6">
      <AdminCard className="flex flex-col gap-6 p-6" testId="settings-emails">
        <div className="flex flex-col gap-1.5">
          <h2 className="font-display text-xl font-bold tracking-tight text-text">Password reset emails</h2>
          <p className="text-[13px] leading-relaxed text-muted">Limits for &quot;Forgot your password?&quot; emails. A change applies to the next request.</p>
        </div>
        <p className="rounded-xl bg-surface-2/60 px-3.5 py-2.5 text-[13px] text-text" data-testid="settings-sent-today">
          {perDay === 0 ? `Sent today: ${formatNumber(sent)}. Reset by email is switched off.` : `Sent today: ${formatNumber(sent)} of ${formatNumber(perDay)} (India day).`}
        </p>
        <form ref={formRef} onSubmit={onSubmit} noValidate className="flex flex-col gap-5" data-testid="settings-form">
          {FIELDS.map(({ key, label, help }) => (
            <div key={key} className="flex flex-col gap-2">
              <label htmlFor={`settings-${key}`} className="text-sm font-medium text-text">
                {label}
              </label>
              <input
                id={`settings-${key}`}
                type="number"
                inputMode="numeric"
                min={ranges[key].min}
                max={ranges[key].max}
                step={1}
                value={values[key]}
                disabled={busy}
                onChange={(e) => {
                  setValues((v) => ({ ...v, [key]: e.target.value }));
                  if (errors[key]) setErrors((x) => ({ ...x, [key]: undefined }));
                }}
                aria-invalid={errors[key] ? true : undefined}
                aria-describedby={`settings-${key}-help${errors[key] ? ` settings-${key}-error` : ""}`}
                className={cn(inputClass, "sm:w-40", errors[key] && "border-danger")}
                data-testid={`settings-${key}`}
              />
              <p id={`settings-${key}-help`} className="text-[13px] leading-relaxed text-muted">
                {help}
              </p>
              {errors[key] && (
                <p id={`settings-${key}-error`} className="text-[13px] text-danger" data-testid={`settings-${key}-error`}>
                  {errors[key]}
                </p>
              )}
            </div>
          ))}
          {problem && (
            <div className="flex flex-col gap-2.5" data-testid="settings-problem">
              <div ref={problemRef} tabIndex={-1} className="rounded-xl outline-none focus-visible:outline-2 focus-visible:outline-gold-cream" data-testid="settings-problem-text">
                <Notice tone="problem">{problem.text}</Notice>
              </div>
              {problem.stale && (
                <button
                  ref={reloadRef}
                  type="button"
                  onClick={() => void reload()}
                  className="min-h-11 cursor-pointer self-start rounded-full border border-line px-5 py-2.5 text-sm font-medium text-text transition hover:border-amber/40"
                  data-testid="settings-reload"
                >
                  Reload settings
                </button>
              )}
            </div>
          )}
          {done && (
            <div ref={doneRef} tabIndex={-1} className="rounded-xl outline-none focus-visible:outline-2 focus-visible:outline-gold-cream" data-testid="settings-done">
              <Notice tone="ok">{done}</Notice>
            </div>
          )}
          <div>
            <button
              type="submit"
              disabled={busy}
              aria-busy={busy}
              data-testid="settings-save"
              className="min-h-11 cursor-pointer rounded-full bg-button px-6 py-2.5 text-[15px] font-bold text-on-amber shadow-glow transition hover:brightness-110 disabled:opacity-50"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </AdminCard>
    </div>
  );
}
