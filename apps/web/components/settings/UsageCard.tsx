import type { Usage, UsageSet } from "@/lib/account/me";
import { SettingsCard } from "./SettingsCard";

// Settings → Today's usage (F33): the three limits from B1 (`usage`), each with a bar. Read-only.

const number = new Intl.NumberFormat("en-IN");

function UsageRow({ label, usage, unit, testId }: { label: string; usage: Usage; unit?: string; testId: string }) {
  const percent = usage.limit > 0 ? Math.min(100, Math.round((usage.used / usage.limit) * 100)) : 0;
  const text = `${number.format(usage.used)} of ${number.format(usage.limit)}${unit ? ` ${unit}` : ""}`;
  return (
    <div data-testid={testId}>
      <div className="mb-1.5 flex items-center justify-between gap-3 text-sm">
        <span className="text-text">{label}</span>
        <span className="font-mono text-[13px] text-muted">{text}</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={usage.limit} aria-valuenow={usage.used} aria-valuetext={text} className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
        <div className="h-full rounded-full bg-amber" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

export function UsageCard({ usage }: { usage: UsageSet }) {
  return (
    <SettingsCard title="Today's usage" testId="settings-usage">
      <div className="flex flex-col gap-4">
        <UsageRow label="Videos today" usage={usage.videosToday} testId="usage-videos" />
        <UsageRow label="New projects today" usage={usage.projectsToday} testId="usage-projects" />
        <UsageRow label="Narration this month" usage={usage.voiceCharactersThisMonth} unit="characters" testId="usage-voice" />
        <p className="pt-1 text-[13px] text-muted">Limits reset at midnight (IST). Narration resets on the 1st of each month.</p>
      </div>
    </SettingsCard>
  );
}
