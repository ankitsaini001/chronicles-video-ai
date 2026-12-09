"use client";

import type { AdminJobResource } from "@bytereel/db";
import { useEffect, useRef, useState } from "react";
import { apiSend, newIdempotencyKey } from "@/components/storyboard/client";
import { cn } from "@/components/ui";
import { formatNumber, istWhen } from "@/lib/admin/format";
import { jobStatusText, retryAction, retryDialogLines } from "@/lib/admin/view-text";
import { AdminCard, AdminDialog, LoadMore, Notice, tableHead } from "./AdminUi";

// Admin → Jobs (F36; Stitch "ByteReel — Admin (Jobs)", approved 2026-12-07; admins only). Failed and stuck jobs
// of every creator, newest first (API.md I8): filter chips Failed / Stuck / All recent, a type menu, Refresh,
// Load more. Opening or refreshing the list runs the stuck-job rule first (server), so a stuck job shows as
// failed with "Was stuck" and can be retried. Retry (I9) asks first in the F34 dialog pattern ("Retry this
// job?", Cancel gets the focus so Enter retries nothing); one Idempotency-Key per opened dialog, so a
// double-click starts one job. FAILED rows the server says can't be retried now show "Not retryable now";
// other rows (done, running, waiting) show no action (QA Q3). A scheduled post's publish job waiting for its
// time reads "Scheduled for <time>" in the admin's own timezone, never "no update for N min" (it isn't stuck).
// The dialog names what each job type's retry checks (QA N2). After "Load more" the focus moves to the first
// new row (QA N6).

type List = { items: AdminJobResource[]; nextCursor: string | null };
type Filter = "failed" | "stuck" | "recent";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "failed", label: "Failed" },
  { key: "stuck", label: "Stuck" },
  { key: "recent", label: "All recent" },
];

export const JOB_TYPE_LABELS: Record<string, string> = {
  plan: "Storyboard",
  revise: "Change request",
  generate: "Video",
  caption: "Caption fix",
  publish: "Publish",
};

const TYPE_TONE: Record<string, string> = {
  plan: "text-amber-light",
  revise: "text-sky-300",
  generate: "text-amber-light",
  caption: "text-sky-300",
  publish: "text-success",
};

const chip = (active: boolean) =>
  cn("min-h-10 cursor-pointer rounded-full px-4 py-2 text-sm transition", active ? "bg-button font-bold text-on-amber shadow-glow" : "border border-line bg-surface-2 text-muted hover:text-text");
const cancelButton = "min-h-11 cursor-pointer rounded-full border border-line px-5 py-2.5 text-sm font-medium text-text transition hover:border-amber/40 disabled:opacity-50";

/** "Video for “How UPI works” (ananya@example.in)." */
export function retryDialogText(job: Pick<AdminJobResource, "type" | "projectTitle" | "ownerEmail">): string {
  return `${JOB_TYPE_LABELS[job.type] ?? job.type} for “${job.projectTitle ?? "a deleted project"}” (${job.ownerEmail ?? "deleted account"}).`;
}

function query(filter: Filter, type: string, cursor?: string | null): string {
  const params = new URLSearchParams({ filter });
  if (type) params.set("type", type);
  if (cursor) params.set("cursor", cursor);
  return `/api/v1/admin/jobs?${params.toString()}`;
}

function Reason({ job, now, timezone }: { job: AdminJobResource; now: Date; timezone: string }) {
  if (job.error) {
    return (
      <div className="flex flex-col items-start gap-1.5">
        <span className="text-[13px] leading-snug text-text">{job.error.message}</span>
        <span className="flex flex-wrap gap-1.5">
          <span className="rounded-full bg-danger-bg px-2 py-0.5 font-mono text-[10px] tracking-wider text-danger">{job.error.code}</span>
          {job.wasStuck && (
            <span className="rounded-full bg-warning-bg px-2 py-0.5 font-mono text-[10px] tracking-wider text-warning" data-testid="job-stuck-chip">
              Was stuck
            </span>
          )}
        </span>
      </div>
    );
  }
  return (
    <span className="text-[13px] text-muted" data-testid="job-status">
      {jobStatusText(job, now, timezone)}
    </span>
  );
}

/** `timezone`: the admin's own (account setting), for a scheduled post's time. */
export function JobsPanel({ initial, timezone }: { initial: List; timezone: string }) {
  const [filter, setFilter] = useState<Filter>("failed");
  const [type, setType] = useState("");
  const [list, setList] = useState<List>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [target, setTarget] = useState<AdminJobResource | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogProblem, setDialogProblem] = useState<string | null>(null);
  const retryKey = useRef<string | null>(null);
  // A double-click sends ONE request (state updates land only after both clicks ran).
  const sending = useRef(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const refocusOpener = useRef(false);
  const doneRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const first = useRef(true);
  // QA N6: the first row "Load more" added gets the focus once it is on screen.
  const [focusRow, setFocusRow] = useState<string | null>(null);
  const now = new Date();

  async function load(nextFilter: Filter = filter, nextType: string = type) {
    const mine = ++seq.current;
    setLoading(true);
    const answer = await apiSend<List>("GET", query(nextFilter, nextType));
    if (mine !== seq.current) return;
    setLoading(false);
    if (!answer.ok) return setProblem(answer.message);
    setProblem(null);
    setList(answer.json);
  }

  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void load(filter, type);
  }, [filter, type]);

  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  useEffect(() => {
    if (!focusRow) return;
    document.querySelector<HTMLElement>(`[data-testid="job-row"][data-job-id="${CSS.escape(focusRow)}"]`)?.focus();
    setFocusRow(null);
  }, [focusRow]);

  // After Cancel / Esc the dialog is closed first (AdminDialog's own effect), then the focus goes back.
  useEffect(() => {
    if (target === null && refocusOpener.current) {
      refocusOpener.current = false;
      openerRef.current?.focus();
    }
  }, [target]);

  async function more() {
    if (!list.nextCursor) return;
    const mine = seq.current;
    setLoadingMore(true);
    const answer = await apiSend<List>("GET", query(filter, type, list.nextCursor));
    setLoadingMore(false);
    if (mine !== seq.current) return;
    if (!answer.ok) return setProblem(answer.message);
    setList((l) => ({ items: [...l.items, ...answer.json.items], nextCursor: answer.json.nextCursor }));
    setFocusRow(answer.json.items[0]?.id ?? null);
  }

  function open(job: AdminJobResource, opener: HTMLButtonElement) {
    openerRef.current = opener;
    retryKey.current = newIdempotencyKey();
    setDialogProblem(null);
    setDone(null);
    setTarget(job);
  }

  function close() {
    if (busy) return;
    refocusOpener.current = true;
    setTarget(null);
    setDialogProblem(null);
  }

  async function retry() {
    if (!target || busy || sending.current) return;
    sending.current = true;
    setBusy(true);
    setDialogProblem(null);
    retryKey.current ??= newIdempotencyKey();
    const answer = await apiSend<AdminJobResource>("POST", `/api/v1/admin/jobs/${target.id}/retry`, {}, { "Idempotency-Key": retryKey.current });
    sending.current = false;
    setBusy(false);
    if (!answer.ok) {
      // A clear refusal: a new click is a new request (a lost answer keeps the key).
      if (answer.status >= 400 && answer.status < 500 && answer.code !== "IDEMPOTENCY_IN_PROGRESS") retryKey.current = null;
      return setDialogProblem(answer.message);
    }
    const label = `${JOB_TYPE_LABELS[target.type] ?? target.type} for “${target.projectTitle ?? "a deleted project"}”`;
    setTarget(null);
    setDone(`Retry started: ${label} (attempt ${answer.json.attempt}).`);
    void load();
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <p className="text-[15px] leading-relaxed text-muted">Failed and stuck jobs from every creator. Retry follows the same rules as the creator&apos;s own Try again.</p>
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5" role="group" aria-label="Which jobs">
          {FILTERS.map((f) => (
            <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => setFilter(f.key)} className={chip(filter === f.key)} data-testid={`jobs-filter-${f.key}`}>
              {f.label}
            </button>
          ))}
        </div>
        <label>
          <span className="sr-only">Job type</span>
          <select value={type} onChange={(e) => setType(e.target.value)} className={cn(chip(false), "pr-8")} data-testid="jobs-type">
            <option value="">All types</option>
            {Object.entries(JOB_TYPE_LABELS).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={() => void load()} disabled={loading} className={cn(chip(false), "sm:ml-auto")} data-testid="jobs-refresh">
          {loading ? "Refreshing…" : "↻ Refresh"}
        </button>
      </div>

      {problem && (
        <Notice tone="problem" onClose={() => setProblem(null)}>
          {problem}
        </Notice>
      )}
      {done && (
        <div ref={doneRef} tabIndex={-1} className="rounded-xl outline-none focus-visible:outline-2 focus-visible:outline-gold-cream" data-testid="jobs-done">
          <Notice tone="ok" onClose={() => setDone(null)}>
            {done}
          </Notice>
        </div>
      )}

      <AdminCard className="overflow-hidden" testId="jobs-list">
        <div className="relative w-full overflow-x-auto">
          <table className="w-full min-w-[960px] border-collapse text-left">
            <thead>
              <tr className={tableHead}>
                <th scope="col" className="px-4 py-3 font-medium">When</th>
                <th scope="col" className="px-3 py-3 font-medium">Type</th>
                <th scope="col" className="px-3 py-3 font-medium">Project</th>
                <th scope="col" className="px-3 py-3 font-medium">Creator</th>
                <th scope="col" className="px-3 py-3 font-medium">Reason</th>
                <th scope="col" className="px-2 py-3 text-center font-medium">Attempt</th>
                <th scope="col" className="px-4 py-3 text-right font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-[15px]">
              {list.items.map((job) => (
                <tr key={job.id} data-testid="job-row" data-job-id={job.id} tabIndex={-1} className="outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-gold-cream">
                  <td className="px-4 py-3 text-[13px] whitespace-nowrap text-muted">{istWhen(job.updatedAt, now)}</td>
                  <td className="px-3 py-3">
                    <span className={cn("rounded-full bg-surface-2 px-2.5 py-0.5 font-mono text-[11px] whitespace-nowrap", TYPE_TONE[job.type] ?? "text-muted")}>{JOB_TYPE_LABELS[job.type] ?? job.type}</span>
                  </td>
                  <td className="max-w-[220px] px-3 py-3 font-medium break-words text-text">{job.projectTitle ?? "—"}</td>
                  <td className="px-3 py-3 text-[13px] break-all text-muted">{job.ownerEmail ?? "Deleted account"}</td>
                  <td className="max-w-[280px] px-3 py-3">
                    <Reason job={job} now={now} timezone={timezone} />
                  </td>
                  <td className="px-2 py-3 text-center font-mono text-[13px] text-text">{job.attempt}</td>
                  <td className="px-4 py-3 text-right">
                    {retryAction(job) === "retry" ? (
                      <button
                        type="button"
                        onClick={(e) => open(job, e.currentTarget)}
                        className="min-h-9 cursor-pointer rounded-full bg-button px-4 py-1.5 text-sm font-bold text-on-amber shadow-glow transition hover:brightness-110"
                        data-testid="job-retry"
                      >
                        Retry
                      </button>
                    ) : retryAction(job) === "not_retryable" ? (
                      <span className="inline-block rounded-full border border-line px-3 py-1 text-center font-mono text-[11px] text-muted" data-testid="job-not-retryable">
                        Not retryable now
                      </span>
                    ) : null}
                  </td>
                </tr>
              ))}
              {list.items.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-6 py-10 text-center text-sm text-muted" data-testid="jobs-empty">
                    {filter === "failed" ? "No failed jobs." : filter === "stuck" ? "No stuck jobs." : "No jobs yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-line px-4">
          <p className="py-4 text-sm text-muted">Showing {formatNumber(list.items.length)} {list.items.length === 1 ? "job" : "jobs"}</p>
          {list.nextCursor && <LoadMore onClick={() => void more()} busy={loadingMore} testId="jobs-more" />}
        </div>
      </AdminCard>

      <AdminDialog open={target !== null} onClose={close} labelledBy="retry-title" busy={busy} testId="retry-dialog">
        {target && (
          <div className="flex flex-col gap-5">
            <h2 id="retry-title" className="font-display text-2xl font-bold tracking-tight text-text">
              Retry this job?
            </h2>
            <p className="text-sm leading-relaxed break-words text-text" data-testid="retry-text">
              {retryDialogText(target)}
            </p>
            <ul className="flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-muted">
              {retryDialogLines(target.type).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            {dialogProblem && (
              <p role="alert" className="rounded-xl border border-danger/40 bg-danger-bg px-3.5 py-2.5 text-sm text-text" data-testid="retry-problem">
                {dialogProblem}
              </p>
            )}
            <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <button type="button" onClick={close} disabled={busy} className={cancelButton} data-autofocus data-testid="retry-cancel">
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void retry()}
                disabled={busy}
                aria-busy={busy}
                className="min-h-11 cursor-pointer rounded-full bg-button px-5 py-2.5 text-sm font-bold text-on-amber shadow-glow transition hover:brightness-110 disabled:opacity-50"
                data-testid="retry-confirm"
              >
                {busy ? "Retrying…" : "Retry"}
              </button>
            </div>
          </div>
        )}
      </AdminDialog>
    </div>
  );
}
