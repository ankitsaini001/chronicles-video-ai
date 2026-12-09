"use client";

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/components/ui";
import { STATUS_LABELS } from "@/lib/admin/format";

// Small shared pieces of the F34 admin page (Stitch "Admin — Invite list" / "Admin — Users",
// docs/design/stitch/admin-*.html): cards, the status pill, a message line, Load more, the search box
// and the modal dialog (the F33 delete-dialog pattern: the browser's own <dialog> with showModal(), Esc
// closes it, focus stays inside and goes back to the button that opened it).

/** `labelledBy`: the id of the card's heading; the card is then a labelled group (F36 QA N3, Settings cards). */
export function AdminCard({ children, className, testId, labelledBy }: { children: ReactNode; className?: string; testId?: string; labelledBy?: string }) {
  return (
    <section data-testid={testId} role={labelledBy ? "group" : undefined} aria-labelledby={labelledBy} className={cn("rounded-2xl border border-line bg-surface shadow-card", className)}>
      {children}
    </section>
  );
}

const PILL: Record<string, string> = {
  active: "bg-success-bg text-success",
  suspended: "bg-danger-bg text-danger",
  deleting: "bg-warning-bg text-warning",
};

export function StatusPill({ status }: { status: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-[11px] whitespace-nowrap", PILL[status] ?? "bg-surface-2 text-muted")}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {STATUS_LABELS[status] ?? status}
    </span>
  );
}

export const tableHead = "bg-surface-2/60 font-mono text-[11px] font-medium tracking-widest text-muted uppercase";

/** A one-line result after an action: green for done, red for a refusal. Dismissible. */
export function Notice({ tone, children, onClose, testId }: { tone: "ok" | "problem"; children: ReactNode; onClose?: () => void; testId?: string }) {
  return (
    <div
      role={tone === "problem" ? "alert" : "status"}
      data-testid={testId}
      className={cn("flex items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm", tone === "ok" ? "bg-success-bg text-success" : "border border-danger/40 bg-danger-bg text-text")}
    >
      <span>{children}</span>
      {onClose && (
        <button type="button" onClick={onClose} aria-label="Dismiss message" className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full opacity-70 transition hover:opacity-100">
          ×
        </button>
      )}
    </div>
  );
}

export function LoadMore({ onClick, busy, testId }: { onClick: () => void; busy: boolean; testId?: string }) {
  return (
    <div className="flex justify-center px-6 py-4">
      <button
        type="button"
        onClick={onClick}
        disabled={busy}
        data-testid={testId}
        className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-full border border-line bg-surface-2 px-5 py-2 text-sm text-muted transition hover:text-text disabled:opacity-50"
      >
        {busy ? "Loading…" : "Load more"}
      </button>
    </div>
  );
}

export function SearchBox({ value, onChange, placeholder, label, className }: { value: string; onChange: (v: string) => void; placeholder: string; label: string; className?: string }) {
  return (
    <label className={cn("relative block", className)}>
      <span className="sr-only">{label}</span>
      <svg aria-hidden="true" viewBox="0 0 24 24" className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 fill-none stroke-muted" strokeWidth="2" strokeLinecap="round">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input
        type="search"
        value={value}
        maxLength={254}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="min-h-11 w-full rounded-xl border border-line bg-surface-2 py-2 pr-4 pl-10 text-[15px] text-text placeholder:text-muted/60 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-gold-cream"
      />
    </label>
  );
}

export const inputClass =
  "min-h-11 w-full rounded-xl border border-line bg-surface-2 px-4 py-2.5 text-[15px] text-text placeholder:text-muted/60 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-gold-cream disabled:opacity-50";

/**
 * The modal dialog (F33 pattern). `open` drives showModal()/close(); `onClose` runs on Esc and Cancel.
 * The element marked `data-autofocus` gets the focus once the dialog is open (React's autoFocus runs
 * before showModal(), which would then move the focus to the first button, e.g. Cancel).
 */
export function AdminDialog({ open, onClose, labelledBy, busy, danger = false, testId, children }: { open: boolean; onClose: () => void; labelledBy: string; busy: boolean; danger?: boolean; testId?: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
    if (!open && dialog.open) dialog.close();
  }, [open]);

  // Keep Tab inside the dialog (the browser already makes the page behind it inert).
  function trapTab(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key !== "Tab") return;
    const focusable = Array.from(ref.current?.querySelectorAll<HTMLElement>("input:not([disabled]), textarea:not([disabled]), button:not([disabled])") ?? []);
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

  return (
    <dialog
      ref={ref}
      aria-labelledby={labelledBy}
      onCancel={(event) => {
        // Esc: close (but never while the request is on its way).
        event.preventDefault();
        if (!busy) onClose();
      }}
      onKeyDown={trapTab}
      data-testid={testId}
      className={cn(
        "m-auto w-[calc(100%-2rem)] max-w-[520px] rounded-3xl border bg-surface p-6 text-text shadow-[0_25px_60px_-15px_rgba(0,0,0,0.9)] backdrop:bg-bg/75 backdrop:backdrop-blur-[4px] sm:p-8",
        danger ? "border-danger/30" : "border-line",
      )}
    >
      {open && children}
    </dialog>
  );
}
