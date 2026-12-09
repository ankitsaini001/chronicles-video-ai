import type { AppCeilingUsage, AppTodayUsage } from "@bytereel/db";
import { Icon, cn } from "@/components/ui";
import { formatInr, formatNumber } from "@/lib/admin/format";
import { monthResetText, todayHeaderText } from "@/lib/admin/view-text";
import { AdminCard } from "./AdminUi";

// Admin → API costs: the Today box (F36; Stitch "ByteReel — Admin API costs (Today box)", approved 2026-12-07;
// API.md I10). The app's usage against each app limit set in Admin → Settings: voice characters this month
// (the ElevenLabs guard, UTC month), Gemini requests and ₹ today (India day, from the call log), and the
// videos made today (no limit). Bars: amber, yellow from 80 %, red at 100 %. When a daily limit is reached
// the line under the title says that new AI and video work is paused until midnight (India time).
// Managers see it too (they see API costs). Read on page load (the page's server part calls appTodayUsage).
// QA N5: every bar draws its empty track (also at 0); the voice month says it resets on the 1st (UTC), the
// daily ones at midnight India time; a manager (no Settings tab) reads "An admin sets these limits."

const TITLES: Record<AppCeilingUsage["name"], string> = {
  elevenlabs_characters_month: "Voice characters · this month",
  gemini_requests_day: "Gemini requests · today",
  spend_inr_day: "Spend · today",
};

const REACHED: Record<AppCeilingUsage["name"], string> = {
  elevenlabs_characters_month: "Voice characters for this month are used up. New videos are paused until the month resets.",
  gemini_requests_day: "Gemini requests for today are used up. New AI and video work is paused until midnight (India time).",
  spend_inr_day: "Today's spend limit is reached. New AI and video work is paused until midnight (India time).",
};

function amount(line: AppCeilingUsage, n: number): string {
  return line.name === "spend_inr_day" ? formatInr(n).replace(/\.00$/, "") : formatNumber(n);
}

function Bar({ percent }: { percent: number }) {
  const tone = percent >= 100 ? "bg-danger" : percent >= 80 ? "bg-yellow-300" : "bg-amber";
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10" aria-hidden="true" data-testid="today-bar-track">
      <div className={cn("h-full rounded-full", tone)} style={{ width: `${Math.min(100, Math.max(percent > 0 ? 2 : 0, percent))}%` }} />
    </div>
  );
}

function Tile({ title, value, note, bar, testId }: { title: string; value: string; note: string; bar?: number; testId: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-line bg-surface-2/40 p-5" data-testid={testId}>
      <p className="font-mono text-[11px] tracking-widest text-muted uppercase">{title}</p>
      <p className="font-display text-2xl font-bold text-text" data-testid={`${testId}-value`}>
        {value}
      </p>
      {bar !== undefined ? <Bar percent={bar} /> : <div className="h-1.5" aria-hidden="true" />}
      <p className="text-[13px] text-muted">{note}</p>
    </div>
  );
}

/** `canEditLimits`: an admin (the Settings tab); managers see the box but can't change the limits. */
export function TodayBox({ usage, canEditLimits }: { usage: AppTodayUsage; canEditLimits: boolean }) {
  const reached = usage.ceilings.filter((c) => c.used >= c.limit);
  return (
    <AdminCard className="flex flex-col gap-5 p-6" testId="today-box">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-2xl font-bold tracking-tight text-text">Today</h2>
        <p className="text-[13px] text-muted" data-testid="today-header">
          {todayHeaderText(canEditLimits)}
        </p>
      </div>
      {reached.map((line) => (
        <p key={line.name} role="status" className="flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning-bg px-4 py-3 text-sm text-warning" data-testid={`today-reached-${line.name}`}>
          <Icon name="warning" className="mt-0.5 size-5 shrink-0" />
          <span>{REACHED[line.name]}</span>
        </p>
      ))}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {usage.ceilings.map((line) => (
          <Tile
            key={line.name}
            testId={`today-${line.name}`}
            title={TITLES[line.name]}
            value={`${amount(line, line.used)} of ${amount(line, line.limit)}`}
            bar={line.percent}
            note={
              line.period === "month"
                ? monthResetText(line.resetsAt)
                : line.name === "spend_inr_day" && line.used === 0
                  ? "Free plans: ₹0 so far"
                  : "Resets at midnight"
            }
          />
        ))}
        <Tile testId="today-videos" title="Videos made · today" value={formatNumber(usage.videosToday)} note="No app limit" />
      </div>
    </AdminCard>
  );
}
