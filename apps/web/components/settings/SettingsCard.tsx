import type { ReactNode } from "react";
import { cn } from "@/components/ui";

// One card on the Settings page (Stitch "Settings (Corrected)": surface, 1px line, 16px radius, title
// in Exo 2). `danger` gives the Delete account card its faint red line.

export function SettingsCard({ title, testId, danger = false, children }: { title: string; testId?: string; danger?: boolean; children: ReactNode }) {
  const headingId = `${testId ?? title.toLowerCase().replace(/[^a-z]+/g, "-")}-heading`;
  return (
    <section aria-labelledby={headingId} data-testid={testId} className={cn("rounded-2xl border bg-surface p-5 shadow-card sm:p-7", danger ? "border-danger/15" : "border-line")}>
      <h2 id={headingId} className="mb-5 font-display text-lg font-bold text-text">
        {title}
      </h2>
      {children}
    </section>
  );
}
