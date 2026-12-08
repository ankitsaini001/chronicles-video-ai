import { Icon } from "@/components/ui";

// F36 (Stitch "Creator paused + maintenance", approved 2026-12-07): "Maintenance in progress" on every
// signed-in page (creators and staff) while an admin has maintenance mode on (Admin → Settings). No dismiss:
// it goes away when maintenance is switched off. New AI / video work is refused meanwhile (503 MAINTENANCE);
// watching, downloading and publishing keep working, which the banner says.

export const MAINTENANCE_BANNER = {
  TITLE: "Maintenance in progress.",
  STILL_WORKS: "You can still watch, download and publish your videos.",
} as const;

export function MaintenanceBanner({ message }: { message: string | null }) {
  return (
    <section
      aria-label="Maintenance"
      role="status"
      data-testid="maintenance-banner"
      className="mb-6 flex items-start gap-3.5 rounded-2xl border border-warning/30 bg-warning-bg p-4 shadow-lg md:px-5"
    >
      <Icon name="warning" className="mt-0.5 size-6 shrink-0 text-warning" />
      <p className="min-w-0 text-sm leading-relaxed break-words text-warning">
        <strong className="font-bold">{MAINTENANCE_BANNER.TITLE}</strong> {message ? `${message} ` : ""}
        {MAINTENANCE_BANNER.STILL_WORKS}
      </p>
    </section>
  );
}
