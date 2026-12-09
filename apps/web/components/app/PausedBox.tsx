import type { ReactNode } from "react";
import { Icon, cn } from "@/components/ui";
import { pausedParts } from "@/lib/paused-messages";

// F36 QA N1 (Stitch "Creator paused + maintenance", approved 2026-12-07; runs/f36-design/creator-paused.png):
// "Video generation is paused for today" / "Maintenance in progress." in the amber paused style (the same
// colours as the maintenance banner), never the red error box: nothing went wrong, the work is saved.
// `PausedOr` shows a message in this box when it is a pause sentence, and the screen's usual error otherwise.

type BoxProps = { title: string; rest: string; id?: string; role?: "alert" | "status"; testId?: string; className?: string };

export function PausedBox({ title, rest, id, role, testId, className }: BoxProps) {
  return (
    <div id={id} role={role} data-testid={testId} data-paused="" className={cn("flex items-start gap-3 rounded-2xl border border-warning/30 bg-warning-bg px-4 py-3 text-sm leading-relaxed text-warning", className)}>
      <Icon name="clock" className="mt-0.5 size-5 shrink-0" />
      <p className="min-w-0 break-words">
        <strong className="font-bold">{title}</strong> {rest}
      </p>
    </div>
  );
}

/** `text` in the amber box when it is a pause sentence, else `fallback` (the screen's own error). */
export function PausedOr({ text, fallback, ...box }: Omit<BoxProps, "title" | "rest"> & { text: string; fallback: ReactNode }) {
  const parts = pausedParts(text);
  return parts ? <PausedBox {...parts} {...box} /> : <>{fallback}</>;
}
