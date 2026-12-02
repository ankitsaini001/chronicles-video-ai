"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Icon } from "@/components/ui";
import { instagramNotice } from "@/lib/instagram/messages";
import { reconnectHref } from "@/lib/notifications/view";

// "Instagram needs reconnecting" (F32; Stitch "My videos (Reconnect Banner)",
// docs/design/stitch/reconnect-banner.html): on every signed-in page while the Instagram connection is
// `expired` (the token stopped working). No dismiss: it goes away once the creator reconnects.
// "Reconnect Instagram" starts the usual connect flow (G2, a top-level navigation) and comes back to this
// page. If connecting fails, the plain reason shows here (Step 4 shows its own, so not on that page).
// Phones: the button goes full width under the text.

export function ReconnectBanner({ username }: { username: string }) {
  const pathname = usePathname();
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (pathname?.endsWith("/publish")) return setProblem(null);
    const notice = instagramNotice(Object.fromEntries(new URLSearchParams(window.location.search)));
    setProblem(notice?.tone === "problem" ? notice.text : null);
  }, [pathname]);

  return (
    <section
      aria-labelledby="reconnect-title"
      className="mb-6 flex flex-col gap-3.5 rounded-2xl border border-warning/30 bg-warning-bg p-4 shadow-lg md:flex-row md:items-center md:justify-between md:gap-4 md:px-5"
    >
      <div className="flex items-start gap-3.5">
        <Icon name="warning" className="mt-0.5 size-6 text-warning" />
        <div>
          <h2 id="reconnect-title" className="text-base leading-snug font-bold text-warning">
            Instagram needs reconnecting
          </h2>
          <p className="mt-0.5 text-sm text-warning/80">
            Your connection to @{username} stopped working. Your scheduled posts are paused, nothing is lost.
          </p>
          {problem && (
            <p role="alert" className="mt-1.5 text-sm font-medium text-warning">
              {problem}
            </p>
          )}
        </div>
      </div>
      <a
        href={reconnectHref(pathname)}
        className="inline-flex w-full shrink-0 items-center justify-center gap-2 rounded-full bg-gradient-to-b from-[#f7b44a] to-amber-deep px-5 py-2.5 text-sm font-bold whitespace-nowrap text-on-amber shadow-[0_4px_16px_#f5a5244d] transition hover:brightness-110 active:scale-95 md:w-auto"
      >
        <span>Reconnect Instagram</span>
        <span aria-hidden="true" className="flex size-5 items-center justify-center rounded-full bg-on-amber/15 font-mono text-xs leading-none">
          ↗
        </span>
      </a>
    </section>
  );
}
