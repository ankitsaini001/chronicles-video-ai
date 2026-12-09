"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { apiSend } from "@/components/storyboard/client";
import { cn } from "@/components/ui";
import type { AdminSettingsView } from "@/lib/admin/settings";
import { formatInr, formatNumber } from "@/lib/admin/format";
import { AdminCard, inputClass, Notice } from "./AdminUi";

// Admin → Settings (admins only; API.md I11/I12). F35 (founder 2026-12-02): "Password reset emails". F36
// (Stitch "ByteReel — Admin (Settings)", approved 2026-12-07): "Maintenance mode" (on/off + an optional
// message for the creators' banner, ≤ 300), "Limits per creator" (videos a day, projects a day, storyboard
// requests per project, voice characters a month) and "Limits for the whole app" (voice characters a month,
// Gemini requests a day, spend in ₹ a day, each with today's use). Models and voices stay in .env.
// ONE Save for the whole page: it sends every section with the version the page read; another admin's save
// in between → "Settings were changed by someone else. Reload and try again." with Reload settings. Every
// check reads the settings directly (no cache), so a save applies to the next request ("Saved."); the page's
// server part is then refreshed, so the maintenance banner appears or goes away at once (review N6).
// Focus (F35 review N2): after a save, the result message; after a stale save, the Reload button; after
// another problem, the problem message; after a field error, the first wrong field.
// F36 QA: "Reload settings" also refreshes the page's server part (the banner follows the reloaded state, Q2);
// every limit shows its range, each card is a group named by its heading, the two voice fields say "per
// creator" / "whole app" (N3); the maintenance switch is always named "Maintenance mode" and states on/off
// with aria-checked (N4).

type Range = { min: number; max: number };
type NumberSection = "emails" | "limits" | "ceilings";
export type SettingsRanges = { emails: Record<string, Range>; limits: Record<string, Range>; ceilings: Record<string, Range>; maintenanceMessageMax: number };
type Problem = { text: string; stale: boolean };

type FieldDef = { section: NumberSection; key: string; label: string; help?: string; used?: (s: AdminSettingsView) => string | null };

const usedLine = (s: AdminSettingsView, name: string, words: string, money = false) => {
  const line = s.appToday.ceilings.find((c) => c.name === name);
  return line ? `${words}: ${money ? formatInr(line.used).replace(/\.00$/, "") : formatNumber(line.used)}` : null;
};

const LIMIT_FIELDS: FieldDef[] = [
  { section: "limits", key: "videosPerUserPerDay", label: "Videos a day" },
  { section: "limits", key: "projectsPerUserPerDay", label: "Projects a day" },
  { section: "limits", key: "planRequestsPerProject", label: "Storyboard requests per project", help: "AI storyboards, changes and AI captions together. Never resets." },
  { section: "limits", key: "voiceCharactersPerUserPerMonth", label: "Voice characters a month, per creator" },
];

const CEILING_FIELDS: FieldDef[] = [
  { section: "ceilings", key: "elevenLabsCharactersPerMonth", label: "Voice characters a month, whole app", help: "For everyone together. The free ElevenLabs plan has 10,000.", used: (s) => usedLine(s, "elevenlabs_characters_month", "Used this month") },
  { section: "ceilings", key: "geminiRequestsPerDay", label: "Gemini requests a day", help: "India day, midnight to midnight.", used: (s) => usedLine(s, "gemini_requests_day", "Used today") },
  { section: "ceilings", key: "spendInrPerDay", label: "Spend a day (₹)", help: "What the services really charge (₹0 on the free plans), India day.", used: (s) => usedLine(s, "spend_inr_day", "Spent today", true) },
];

// F35's two fields: labels and help unchanged.
const EMAIL_FIELDS: FieldDef[] = [
  {
    section: "emails",
    key: "resetPerAddressPerDay",
    label: "Reset emails per email address, per day (India time) (1–10)",
    help: "Counted from midnight to midnight IST for every address typed, with or without an account, so the limit never tells whether an account exists.",
  },
  {
    section: "emails",
    key: "resetPerDayApp",
    label: "Reset emails per day for the whole app (0–100; 0 switches reset by email off; 100 is Resend's free daily limit)",
    help: "Counted per India day (midnight to midnight IST). Only emails really sent count. Lowering it below today's count stops the emails for the rest of today.",
  },
];

const ALL_FIELDS = [...LIMIT_FIELDS, ...CEILING_FIELDS, ...EMAIL_FIELDS];
/** F35 ids for the email fields (`settings-resetPerDayApp`); `settings-<section>-<key>` for the others. */
const fieldId = (f: FieldDef) => (f.section === "emails" ? `settings-${f.key}` : `settings-${f.section}-${f.key}`);
const fieldPath = (f: FieldDef) => `${f.section}.${f.key}`;

type Values = Record<string, string>;
const valuesOf = (s: AdminSettingsView): Values =>
  Object.fromEntries(ALL_FIELDS.map((f) => [fieldPath(f), String((s[f.section] as Record<string, number>)[f.key])]));

const Card = ({ title, intro, testId, children }: { title: string; intro: string; testId: string; children: ReactNode }) => (
  <AdminCard className="flex flex-col gap-6 p-6" testId={testId} labelledBy={`${testId}-title`}>
    <div className="flex flex-col gap-1.5">
      <h2 id={`${testId}-title`} className="font-display text-xl font-bold tracking-tight text-text">
        {title}
      </h2>
      <p className="text-[13px] leading-relaxed text-muted">{intro}</p>
    </div>
    {children}
  </AdminCard>
);

export function SettingsPanel({ initial, ranges }: { initial: AdminSettingsView; ranges: SettingsRanges }) {
  const router = useRouter();
  const [settings, setSettings] = useState(initial);
  const [values, setValues] = useState<Values>(valuesOf(initial));
  const [maintenanceOn, setMaintenanceOn] = useState(initial.maintenance.active);
  const [message, setMessage] = useState(initial.maintenance.message ?? "");
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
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

  const rangeOf = (f: FieldDef): Range => ranges[f.section][f.key]!;
  const rangeText = (f: FieldDef) => `Enter a whole number from ${formatNumber(rangeOf(f).min)} to ${formatNumber(rangeOf(f).max)}.`;
  const messageError = message.trim().length > ranges.maintenanceMessageMax ? `Please shorten the message to ${ranges.maintenanceMessageMax} characters.` : undefined;

  function check(): Record<string, string> {
    const found: Record<string, string> = {};
    for (const f of ALL_FIELDS) {
      const raw = (values[fieldPath(f)] ?? "").trim().replace(/,/g, "");
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || n < rangeOf(f).min || n > rangeOf(f).max) found[fieldPath(f)] = rangeText(f);
    }
    if (messageError) found["maintenance.message"] = messageError;
    return found;
  }

  function showErrors(found: Record<string, string>) {
    setErrors(found);
    const first = ALL_FIELDS.find((f) => found[fieldPath(f)]);
    const id = found["maintenance.message"] ? "settings-maintenance-message" : first ? fieldId(first) : null;
    if (id) formRef.current?.querySelector<HTMLElement>(`#${id}`)?.focus();
  }

  function section(name: NumberSection): Record<string, number> {
    return Object.fromEntries(ALL_FIELDS.filter((f) => f.section === name).map((f) => [f.key, Number((values[fieldPath(f)] ?? "").trim().replace(/,/g, ""))]));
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
    const body = {
      expectedVersion: settings.version,
      maintenance: { active: maintenanceOn, message: message.trim() === "" ? null : message.trim() },
      limits: section("limits"),
      ceilings: section("ceilings"),
      emails: section("emails"),
    };
    const answer = await apiSend<AdminSettingsView>("PUT", "/api/v1/admin/settings", body);
    setBusy(false);
    if (answer.ok) {
      setSettings(answer.json);
      setValues(valuesOf(answer.json));
      setMessage(answer.json.maintenance.message ?? "");
      setDone("Saved.");
      // The banner lives in the page's server part (AppShell): show the saved maintenance state now.
      router.refresh();
      return;
    }
    if (answer.code === "STALE_VERSION") return setProblem({ text: answer.message, stale: true });
    const issues = (answer.details?.issues ?? []) as { path?: string; message?: string }[];
    const fieldErrors: Record<string, string> = {};
    for (const issue of issues) {
      const f = ALL_FIELDS.find((x) => issue.path === fieldPath(x));
      if (f) fieldErrors[fieldPath(f)] = rangeText(f);
      if (issue.path === "maintenance.message") fieldErrors["maintenance.message"] = `Please shorten the message to ${ranges.maintenanceMessageMax} characters.`;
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
    setMaintenanceOn(answer.json.maintenance.active);
    setMessage(answer.json.maintenance.message ?? "");
    setErrors({});
    setProblem(null);
    setDone("Reloaded. These are the saved settings now.");
    // QA Q2: the banner (the page's server part) follows the reloaded maintenance state, as after Save.
    router.refresh();
  }

  function NumberField({ f }: { f: FieldDef }) {
    const path = fieldPath(f);
    const id = fieldId(f);
    const used = f.used?.(settings) ?? null;
    // QA N3: every limit shows its range (the email fields name it in their F35 labels).
    const range = f.section === "emails" ? null : `Range ${formatNumber(rangeOf(f).min)}–${formatNumber(rangeOf(f).max)}.`;
    const help = [f.help, range].filter(Boolean).join(" ") || null;
    return (
      <div key={path} className="flex min-w-0 flex-col gap-2">
        <label htmlFor={id} className="text-sm font-medium text-text">
          {f.label}
        </label>
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={rangeOf(f).min}
          max={rangeOf(f).max}
          step={1}
          value={values[path] ?? ""}
          disabled={busy}
          onChange={(e) => {
            const v = e.target.value;
            setValues((x) => ({ ...x, [path]: v }));
            if (errors[path]) setErrors((x) => ({ ...x, [path]: undefined }));
          }}
          aria-invalid={errors[path] ? true : undefined}
          aria-describedby={[help ? `${id}-help` : "", used ? `${id}-used` : "", errors[path] ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined}
          className={cn(inputClass, f.section === "emails" && "sm:w-40", errors[path] && "border-danger")}
          data-testid={id}
        />
        {errors[path] && (
          <p id={`${id}-error`} className="text-[13px] text-danger" data-testid={`${id}-error`}>
            {errors[path]}
          </p>
        )}
        {help && (
          <p id={`${id}-help`} className="text-[13px] leading-relaxed text-muted">
            {help}
          </p>
        )}
        {used && (
          <p id={`${id}-used`} className="text-[13px] text-muted" data-testid={`${id}-used`}>
            {used}
          </p>
        )}
      </div>
    );
  }

  const sent = settings.resetEmailsToday.sent;
  const perDay = settings.emails.resetPerDayApp;

  return (
    <form ref={formRef} onSubmit={onSubmit} noValidate className="flex max-w-3xl min-w-0 flex-col gap-6" data-testid="settings-form">
      <Card title="Maintenance mode" intro="Creators see a banner and new AI and video work is paused. They can still watch, download and publish their videos." testId="settings-maintenance">
        <label className="flex cursor-pointer items-center justify-between gap-4">
          <span className="text-sm font-medium text-text">Maintenance mode</span>
          <span className="flex items-center gap-3">
            <span aria-hidden="true" className={cn("font-mono text-xs", maintenanceOn ? "text-amber" : "text-muted")} data-testid="settings-maintenance-state">
              {maintenanceOn ? "On" : "Off"}
            </span>
            <input
              id="settings-maintenance-active"
              type="checkbox"
              role="switch"
              aria-label="Maintenance mode"
              aria-checked={maintenanceOn}
              checked={maintenanceOn}
              disabled={busy}
              onChange={(e) => setMaintenanceOn(e.target.checked)}
              className="peer sr-only"
              data-testid="settings-maintenance-active"
            />
            <span
              aria-hidden="true"
              className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border border-line bg-surface-2 transition peer-checked:border-amber peer-checked:bg-amber peer-focus-visible:outline-2 peer-focus-visible:outline-gold-cream after:absolute after:left-1 after:size-5 after:rounded-full after:bg-muted after:transition peer-checked:after:translate-x-5 peer-checked:after:bg-on-amber"
            />
          </span>
        </label>
        <div className="flex flex-col gap-2">
          <label htmlFor="settings-maintenance-message" className="text-sm font-medium text-text">
            Message for creators (optional)
          </label>
          <textarea
            id="settings-maintenance-message"
            rows={3}
            value={message}
            disabled={busy}
            placeholder="We're updating the app. Back in about 30 minutes."
            onChange={(e) => {
              setMessage(e.target.value);
              if (errors["maintenance.message"]) setErrors((x) => ({ ...x, "maintenance.message": undefined }));
            }}
            aria-invalid={errors["maintenance.message"] ? true : undefined}
            aria-describedby={errors["maintenance.message"] ? "settings-maintenance-message-help settings-maintenance-message-error" : "settings-maintenance-message-help"}
            className={cn(inputClass, "resize-none", errors["maintenance.message"] && "border-danger")}
            data-testid="settings-maintenance-message"
          />
          <p id="settings-maintenance-message-help" className="flex justify-between gap-3 text-[13px] text-muted">
            <span>Up to {ranges.maintenanceMessageMax} characters. Shown in the banner.</span>
            <span className={cn("font-mono", messageError && "text-danger")}>
              {message.trim().length} / {ranges.maintenanceMessageMax}
            </span>
          </p>
          {errors["maintenance.message"] && (
            <p id="settings-maintenance-message-error" className="text-[13px] text-danger" data-testid="settings-maintenance-message-error">
              {errors["maintenance.message"]}
            </p>
          )}
        </div>
      </Card>

      <Card title="Limits per creator" intro="Each creator's own limits. A change applies to the next request; lowering one below today's use means the limit is reached." testId="settings-limits">
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          {LIMIT_FIELDS.map((f) => NumberField({ f }))}
        </div>
      </Card>

      <Card title="Limits for the whole app" intro="When one is reached, new AI and video work pauses for everyone until it resets. A limit of 0 pauses it now." testId="settings-ceilings">
        <div className="flex flex-col gap-5">{CEILING_FIELDS.map((f) => NumberField({ f }))}</div>
      </Card>

      <Card title="Password reset emails" intro={'Limits for "Forgot your password?" emails. A change applies to the next request.'} testId="settings-emails">
        <p className="rounded-xl bg-surface-2/60 px-3.5 py-2.5 text-[13px] text-text" data-testid="settings-sent-today">
          {perDay === 0 ? `Sent today: ${formatNumber(sent)}. Reset by email is switched off.` : `Sent today: ${formatNumber(sent)} of ${formatNumber(perDay)} (India day).`}
        </p>
        <div className="flex flex-col gap-5">{EMAIL_FIELDS.map((f) => NumberField({ f }))}</div>
      </Card>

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
      <div className="flex flex-col-reverse items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[13px] text-muted">{settings.updatedAt ? `Version ${settings.version}` : "Never saved: these are the defaults."}</p>
        <button
          type="submit"
          disabled={busy}
          aria-busy={busy}
          data-testid="settings-save"
          className="min-h-11 cursor-pointer rounded-full bg-button px-6 py-2.5 text-[15px] font-bold text-on-amber shadow-glow transition hover:brightness-110 disabled:opacity-50"
        >
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}
