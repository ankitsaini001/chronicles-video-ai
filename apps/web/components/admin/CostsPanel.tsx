"use client";

import type { CallLogItem, CostAmounts, CostSummary, ProviderCost, UserCostRow } from "@bytereel/db";
import { useEffect, useRef, useState } from "react";
import { apiSend } from "@/components/storyboard/client";
import { cn } from "@/components/ui";
import { formatInr, formatNumber, istWhen, monthName, operationLabel, plural, recentMonths } from "@/lib/admin/format";
import { AdminCard, LoadMore, Notice, tableHead } from "./AdminUi";

// Admin → API costs (F34, read only; no Stitch file for this tab: built in the same style as the other
// two). Period chips (Today, This month, Last 30 days, a chosen month; India time), one card per service
// with "Paid now" (what we pay: the stored estimates, ₹0 on free plans) and "On paid plans" (the same usage
// priced with the official paid prices, packages/db/src/price-list.ts), the total strip with the cost per
// video, the cost per user, and the call log per service (Gemini | ElevenLabs | Meta) with Load more.
// Calls whose model has no price say "price unknown" instead of ₹0 (the per-video cost too, review S3).
// Never what a creator typed. Review S1: an answer that is no longer the latest (another period chip or
// service was chosen meanwhile, or a Load more for another log) is dropped. Review N3: "Top 200 users".
// Round 2 review: the summary / cost per user and the call log each have their own problem line, cleared
// only by their own next answer; the summary's has "Try again" (loads the current period again).

type UsersAnswer = { items: UserCostRow[]; truncated: boolean };
type CallsAnswer = { items: CallLogItem[]; nextCursor: string | null };
type LogProvider = "gemini" | "elevenlabs" | "meta";
/** The call log and the service and period it belongs to (Load more continues THAT log). */
type CallLog = CallsAnswer & { provider: LogProvider; period: string };

const SERVICE: Record<string, { name: string; note: string }> = {
  gemini: { name: "Gemini", note: "AI storyboards, changes, brainstorm and captions" },
  elevenlabs: { name: "ElevenLabs", note: "Narration voice" },
  meta: { name: "Meta / Instagram", note: "Free API: call count only" },
  "vercel-sandbox": { name: "Video rendering", note: "Runs on our own server: ₹0" },
};

const PERIODS = [
  { key: "today", label: "Today" },
  { key: "month", label: "This month" },
  { key: "30d", label: "Last 30 days" },
] as const;

function Unknown({ calls }: { calls: number }) {
  return calls > 0 ? <span className="block font-mono text-[11px] text-warning">+ {plural(calls, "call")}: price unknown</span> : null;
}

function Money({ amounts, size = "md" }: { amounts: CostAmounts; size?: "md" | "lg" }) {
  return (
    <dl className="grid grid-cols-2 gap-3">
      <div>
        <dt className="font-mono text-[10px] tracking-wider text-muted uppercase">Paid now</dt>
        <dd className={cn("font-display font-bold text-text", size === "lg" ? "text-2xl" : "text-lg")}>{formatInr(amounts.paidNowInr)}</dd>
      </div>
      <div>
        <dt className="font-mono text-[10px] tracking-wider text-muted uppercase">On paid plans</dt>
        <dd className={cn("font-display font-bold text-amber-light", size === "lg" ? "text-2xl" : "text-lg")}>
          {formatInr(amounts.onPaidPlansInr)}
          <Unknown calls={amounts.unpricedCalls} />
        </dd>
      </div>
    </dl>
  );
}

function ServiceCard({ cost, videos }: { cost: ProviderCost; videos: number }) {
  const service = SERVICE[cost.provider] ?? { name: cost.provider, note: "" };
  const isRendering = cost.provider === "vercel-sandbox";
  return (
    <AdminCard className="flex flex-col gap-4 p-5" testId={`cost-card-${cost.provider}`}>
      <div>
        <h3 className="font-display text-lg font-bold text-text">{service.name}</h3>
        <p className="text-[13px] text-muted">{service.note}</p>
      </div>
      <p className="font-mono text-[12px] text-text">
        {isRendering ? (
          <>{plural(videos, "video")} made</>
        ) : (
          <>
            {plural(cost.calls, "call")}
            {cost.failedCalls > 0 && <span className="text-danger"> · {formatNumber(cost.failedCalls)} failed</span>}
            {cost.provider === "gemini" && <> · {formatNumber(cost.units.promptTokens + cost.units.outputTokens)} tokens</>}
            {cost.provider === "elevenlabs" && <> · {formatNumber(cost.units.characters)} characters</>}
          </>
        )}
      </p>
      <Money amounts={cost} />
      {cost.provider === "gemini" && cost.byOperation.length > 0 && (
        <ul className="flex flex-col divide-y divide-line border-t border-line pt-1 text-[13px]">
          {cost.byOperation.map((op) => (
            <li key={op.operation} className="flex items-center justify-between gap-3 py-2">
              <span className="text-text">{operationLabel(op.operation)}</span>
              <span className="text-right font-mono text-[12px] text-muted">
                {plural(op.calls, "call")} · {formatNumber(op.units.promptTokens + op.units.outputTokens)} tok · {formatInr(op.onPaidPlansInr)}
                {op.unpricedCalls > 0 && <span className="text-warning"> + unknown</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </AdminCard>
  );
}

export function CostsPanel({ initial }: { initial: CostSummary }) {
  const [period, setPeriod] = useState<string>(initial.period.key);
  const [summary, setSummary] = useState<CostSummary>(initial);
  const [users, setUsers] = useState<UsersAnswer | null>(null);
  const [logProvider, setLogProvider] = useState<LogProvider>("gemini");
  const [calls, setCalls] = useState<CallLog | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  /** The summary / cost per user loader's problem (with "Try again"). */
  const [summaryProblem, setSummaryProblem] = useState<string | null>(null);
  /** The call log loader's problem (shown in the call log card). */
  const [callsProblem, setCallsProblem] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const months = recentMonths();
  const first = useRef(true);
  /** Bumped by every period change: an older period's summary / cost per user is dropped. */
  const summarySeq = useRef(0);
  /** Bumped by every new call log (period or service): older answers and Load mores are dropped. */
  const callsSeq = useRef(0);

  /** The summary (unless the server already sent it) and the cost per user for a period. */
  async function loadSummary(p: string, withSummary: boolean) {
    const mine = ++summarySeq.current;
    const [s, u] = await Promise.all([withSummary ? apiSend<CostSummary>("GET", `/api/v1/admin/costs?period=${p}`) : null, apiSend<UsersAnswer>("GET", `/api/v1/admin/costs/users?period=${p}`)]);
    if (mine !== summarySeq.current) return;
    if (s && !s.ok) return setSummaryProblem(s.message);
    if (!u.ok) return setSummaryProblem(u.message);
    setSummaryProblem(null);
    if (s) setSummary(s.json);
    setUsers(u.json);
  }

  async function loadCalls(p: string, provider: LogProvider, cursor: string | null) {
    const mine = cursor ? callsSeq.current : ++callsSeq.current;
    if (cursor) setLoadingMore(true);
    const params = new URLSearchParams({ provider, period: p, limit: "50", ...(cursor ? { cursor } : {}) });
    const answer = await apiSend<CallsAnswer>("GET", `/api/v1/admin/costs/calls?${params.toString()}`);
    if (cursor) setLoadingMore(false);
    if (mine !== callsSeq.current) return;
    if (!answer.ok) return setCallsProblem(answer.message);
    setCallsProblem(null);
    setCalls((old) => {
      if (!cursor) return { ...answer.json, provider, period: p };
      // A Load more counts only for the log it was asked for (same service, same period, same page).
      if (!old || old.provider !== provider || old.period !== p || old.nextCursor !== cursor) return old;
      return { ...old, items: [...old.items, ...answer.json.items], nextCursor: answer.json.nextCursor };
    });
  }

  useEffect(() => {
    // The server already sent this period's summary for the first render.
    void loadSummary(period, !first.current);
    first.current = false;
  }, [period]);

  useEffect(() => {
    void loadCalls(period, logProvider, null);
  }, [period, logProvider]);

  const chip = (active: boolean) =>
    cn("min-h-10 cursor-pointer rounded-full px-4 py-2 text-sm transition", active ? "bg-button font-bold text-on-amber shadow-glow" : "border border-line bg-surface-2 text-muted hover:text-text");
  const isMonth = /^\d{4}-\d{2}$/.test(period);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-2.5" role="group" aria-label="Period">
        {PERIODS.map((p) => (
          <button key={p.key} type="button" aria-pressed={period === p.key} onClick={() => setPeriod(p.key)} className={chip(period === p.key)}>
            {p.label}
          </button>
        ))}
        <label>
          <span className="sr-only">A chosen month</span>
          <select value={isMonth ? period : ""} onChange={(e) => e.target.value && setPeriod(e.target.value)} className={cn(chip(isMonth), "pr-8")} data-testid="cost-month">
            <option value="">Choose a month</option>
            {months.map((m) => (
              <option key={m} value={m}>
                {monthName(m)}
              </option>
            ))}
          </select>
        </label>
        <span className="font-mono text-[11px] text-muted">{summary.period.label} · India time</span>
      </div>

      {summaryProblem && (
        <Notice tone="problem" testId="cost-summary-problem">
          {summaryProblem}{" "}
          <button
            type="button"
            disabled={retrying}
            onClick={() => {
              setRetrying(true);
              void loadSummary(period, true).finally(() => setRetrying(false));
            }}
            className="ml-1 inline-flex min-h-9 cursor-pointer items-center rounded-full border border-line px-3.5 text-[13px] font-medium text-text transition hover:border-amber/40 disabled:opacity-50"
            data-testid="cost-summary-retry"
          >
            {retrying ? "Trying…" : "Try again"}
          </button>
        </Notice>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {summary.providers.map((p) => (
          <ServiceCard key={p.provider} cost={p} videos={summary.totals.videos} />
        ))}
      </div>

      <AdminCard className="grid grid-cols-1 gap-5 p-5 sm:grid-cols-2 lg:grid-cols-4" testId="cost-totals">
        <div className="lg:col-span-2">
          <p className="mb-2 font-mono text-[11px] tracking-wider text-muted uppercase">Total · {plural(summary.totals.calls, "call")}</p>
          <Money amounts={summary.totals} size="lg" />
        </div>
        <div>
          <p className="font-mono text-[11px] tracking-wider text-muted uppercase">Videos made</p>
          <p className="font-display text-2xl font-bold text-text">{formatNumber(summary.totals.videos)}</p>
        </div>
        <div>
          <p className="font-mono text-[11px] tracking-wider text-muted uppercase">Per video</p>
          {summary.totals.perVideo ? (
            <p className="font-display text-lg font-bold text-text" data-testid="cost-per-video">
              {formatInr(summary.totals.perVideo.paidNowInr)} <span className="text-[13px] font-normal text-muted">paid now</span>
              <br />
              <span className="text-amber-light">{formatInr(summary.totals.perVideo.onPaidPlansInr)}</span> <span className="text-[13px] font-normal text-muted">on paid plans</span>
              <Unknown calls={summary.totals.perVideo.unpricedCalls} />
            </p>
          ) : (
            <p className="text-sm text-muted">No videos in this period.</p>
          )}
        </div>
      </AdminCard>

      <AdminCard className="overflow-hidden" testId="cost-users">
        <h2 className="px-5 pt-5 pb-3 font-display text-lg font-bold text-text sm:px-6">
          Cost per user
          {users?.truncated && (
            <span className="ml-2 font-mono text-[11px] font-normal tracking-wider text-muted uppercase" data-testid="cost-users-top">
              Top {formatNumber(users.items.length)} users
            </span>
          )}
        </h2>
        <div className="relative w-full overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left">
            <thead>
              <tr className={tableHead}>
                <th scope="col" className="px-5 py-3 font-medium">User</th>
                <th scope="col" className="px-3 py-3 text-center font-medium">Videos</th>
                <th scope="col" className="px-3 py-3 font-medium">Gemini</th>
                <th scope="col" className="px-3 py-3 font-medium">Voice</th>
                <th scope="col" className="px-3 py-3 font-medium">Total</th>
                <th scope="col" className="px-5 py-3 font-medium">Per video</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-[13px]">
              {(users?.items ?? []).map((row) => (
                <tr key={row.userId ?? "deleted"} data-testid="cost-user-row">
                  <td className="px-5 py-3">{row.deleted ? <span className="text-muted italic">Deleted user</span> : <span className="whitespace-nowrap text-text">{row.email}</span>}</td>
                  <td className="px-3 py-3 text-center font-mono text-text">{formatNumber(row.videos)}</td>
                  {[row.gemini, row.voice, row.total].map((a, i) => (
                    <td key={i} className="px-3 py-3 whitespace-nowrap">
                      <span className="block text-text">{formatInr(a.onPaidPlansInr)} <span className="text-muted">on paid plans</span></span>
                      <span className="block font-mono text-[11px] text-muted">{formatInr(a.paidNowInr)} paid now</span>
                      <Unknown calls={a.unpricedCalls} />
                    </td>
                  ))}
                  <td className="px-5 py-3 whitespace-nowrap">
                    {row.perVideo ? (
                      <>
                        {formatInr(row.perVideo.onPaidPlansInr)} on paid plans
                        <Unknown calls={row.perVideo.unpricedCalls} />
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
              {users && users.items.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-6 py-8 text-center text-sm text-muted">
                    No usage in this period.
                  </td>
                </tr>
              )}
              {!users && (
                <tr>
                  <td colSpan={6} className="px-6 py-8 text-center text-sm text-muted">
                    Loading…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </AdminCard>

      <AdminCard className="overflow-hidden" testId="cost-calls">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 pb-3 sm:px-6">
          <h2 className="font-display text-lg font-bold text-text">Call log</h2>
          <div className="flex rounded-full border border-line bg-surface-2 p-1" role="group" aria-label="Service">
            {(["gemini", "elevenlabs", "meta"] as const).map((p) => (
              <button key={p} type="button" aria-pressed={logProvider === p} onClick={() => setLogProvider(p)} className={cn("min-h-9 cursor-pointer rounded-full px-4 text-sm transition", logProvider === p ? "bg-button font-bold text-on-amber" : "text-muted hover:text-text")}>
                {p === "gemini" ? "Gemini" : p === "elevenlabs" ? "ElevenLabs" : "Meta"}
              </button>
            ))}
          </div>
        </div>
        {callsProblem && (
          <div className="px-5 pb-3 sm:px-6">
            <Notice tone="problem" testId="cost-calls-problem">
              {callsProblem}
            </Notice>
          </div>
        )}
        <div className="relative w-full overflow-x-auto">
          <table className="w-full min-w-[860px] border-collapse text-left">
            <thead>
              <tr className={tableHead}>
                <th scope="col" className="px-5 py-3 font-medium">Time (IST)</th>
                <th scope="col" className="px-3 py-3 font-medium">User</th>
                <th scope="col" className="px-3 py-3 font-medium">Purpose</th>
                <th scope="col" className="px-3 py-3 font-medium">Model</th>
                <th scope="col" className="px-3 py-3 font-medium">{calls?.provider === "elevenlabs" ? "Characters" : "Tokens"}</th>
                <th scope="col" className="px-3 py-3 font-medium">Result</th>
                <th scope="col" className="px-5 py-3 font-medium">On paid plans</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-[13px]">
              {(calls?.items ?? []).map((c) => (
                <tr key={c.id} data-testid="call-row">
                  <td className="px-5 py-2.5 whitespace-nowrap text-muted">{istWhen(c.at)}</td>
                  <td className="px-3 py-2.5 whitespace-nowrap">{c.user ? <span className="text-text">{c.user.email}</span> : <span className="text-muted italic">Deleted user</span>}</td>
                  <td className="px-3 py-2.5 text-text">{operationLabel(c.operation)}</td>
                  <td className="px-3 py-2.5 font-mono text-[12px] text-muted">{c.model}</td>
                  <td className="px-3 py-2.5 font-mono text-[12px] whitespace-nowrap text-text">
                    {calls?.provider === "elevenlabs" ? formatNumber(c.units.characters) : `${formatNumber(c.units.promptTokens)} in · ${formatNumber(c.units.outputTokens)} out`}
                  </td>
                  <td className={cn("px-3 py-2.5 font-mono text-[12px]", c.status === "failed" ? "text-danger" : "text-muted")}>
                    {c.status === "reserved" ? "in progress" : (c.outcome ?? c.status)}
                    {c.errorCode && <span className="block text-[11px]">{c.errorCode}</span>}
                  </td>
                  <td className="px-5 py-2.5 whitespace-nowrap text-text">{c.onPaidPlansInr === null ? <span className="text-warning">price unknown</span> : formatInr(c.onPaidPlansInr)}</td>
                </tr>
              ))}
              {calls && calls.items.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-6 py-8 text-center text-sm text-muted">
                    No calls in this period.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {calls?.nextCursor && <LoadMore onClick={() => void loadCalls(calls.period, calls.provider, calls.nextCursor)} busy={loadingMore} testId="calls-more" />}
      </AdminCard>

      <p className="text-[12px] leading-relaxed text-muted">
        &quot;On paid plans&quot; uses the official paid prices checked on {summary.priceList.checkedOn} (Gemini API paid plan; ElevenLabs {summary.priceList.elevenLabsPlan} plan) at ₹{summary.priceList.usdToInr} per US dollar. &quot;Paid now&quot; is
        what we actually pay today (₹0 on free plans).
      </p>
    </div>
  );
}
