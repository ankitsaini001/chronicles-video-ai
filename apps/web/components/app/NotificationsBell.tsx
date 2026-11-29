"use client";

import type { NotificationIcon, NotificationResource } from "@bytereel/db";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn, Icon, type IconName } from "@/components/ui";
import { usePopover } from "@/components/ui/usePopover";
import { newCountLabel, reconnectHref, relativeTime } from "@/lib/notifications/view";

// The bell in the app top bar (F32; Stitch "My videos (Notifications Open)",
// docs/design/stitch/notifications-panel.html). The dot comes from the page load (B1's unread count,
// read by the app layout); opening the bell loads the list (B5) and refreshes the count. No polling.
// - Clicking a notification marks it read (B6 ids, sent with keepalive so leaving the page doesn't cancel
//   it) and opens its project, or the reel on Instagram (new tab). "Instagram needs reconnecting" starts
//   the connect flow and comes back to this page. "Mark all as read" → B6 all.
// - Keyboard: the panel gets focus when it opens; Tab moves through the items; Escape closes it and puts
//   focus back on the bell (usePopover). Phones: the panel is full width under the top bar.

type Chip = { icon: IconName; className: string };

const CHIPS: Record<NotificationIcon, Chip> = {
  posted: { icon: "check", className: "bg-success-bg text-success" },
  video: { icon: "video", className: "bg-progress-bg text-amber" },
  storyboard: { icon: "document", className: "bg-progress-bg text-amber" },
  approval: { icon: "warning", className: "bg-warning-bg text-warning" },
  failed: { icon: "alert", className: "bg-danger-bg text-danger" },
  missed: { icon: "clock", className: "bg-warning-bg text-warning" },
  reconnect: { icon: "warning", className: "bg-warning-bg text-warning" },
};

const PAGE_SIZE = 20;

type Load = { state: "idle" | "loading" | "ready" | "error"; items: NotificationResource[]; nextCursor: string | null };

function markRead(body: { ids: string[] } | { all: true }): Promise<Response> {
  return fetch("/api/v1/notifications/mark-read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
    keepalive: true,
  });
}

export function NotificationsBell({ unread: initialUnread = 0 }: { unread?: number }) {
  const { open, setOpen, toggle, wrapperRef, buttonRef, panelId } = usePopover();
  const pathname = usePathname();
  const [unread, setUnread] = useState(initialUnread);
  const [load, setLoad] = useState<Load>({ state: "idle", items: [], nextCursor: null });
  const [olderLoading, setOlderLoading] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // A new page load (or router.refresh) brings a fresh count.
  useEffect(() => setUnread(initialUnread), [initialUnread]);

  const fetchPage = useCallback(async (cursor: string | null) => {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), ...(cursor ? { cursor } : {}) });
    const response = await fetch(`/api/v1/notifications?${query.toString()}`, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as { items: NotificationResource[]; nextCursor: string | null; unreadCount: number };
  }, []);

  const reload = useCallback(async () => {
    setLoad((l) => ({ ...l, state: "loading" }));
    try {
      const page = await fetchPage(null);
      setLoad({ state: "ready", items: page.items, nextCursor: page.nextCursor });
      setUnread(page.unreadCount);
    } catch {
      setLoad((l) => ({ ...l, state: "error" }));
    }
  }, [fetchPage]);

  // Opening the bell loads the list (every time, so it is never stale) and moves focus into the panel.
  useEffect(() => {
    if (!open) return;
    void reload();
    headingRef.current?.focus();
  }, [open, reload]);

  async function showOlder() {
    if (!load.nextCursor) return;
    setOlderLoading(true);
    try {
      const page = await fetchPage(load.nextCursor);
      setLoad((l) => ({ state: "ready", items: [...l.items, ...page.items.filter((n) => !l.items.some((m) => m.id === n.id))], nextCursor: page.nextCursor }));
      setUnread(page.unreadCount);
    } catch {
      // Keep what is shown; the button stays for another try.
    } finally {
      setOlderLoading(false);
    }
  }

  function readOne(item: NotificationResource) {
    if (item.readAt) return;
    const at = new Date().toISOString();
    setLoad((l) => ({ ...l, items: l.items.map((n) => (n.id === item.id ? { ...n, readAt: at } : n)) }));
    setUnread((u) => Math.max(0, u - 1));
    void markRead({ ids: [item.id] }).catch(() => undefined);
  }

  async function readAll() {
    const at = new Date().toISOString();
    setLoad((l) => ({ ...l, items: l.items.map((n) => (n.readAt ? n : { ...n, readAt: at })) }));
    setUnread(0);
    try {
      await markRead({ all: true });
    } catch {
      // The next opening shows the real state again.
    }
  }

  const rowClass = (item: NotificationResource) =>
    cn(
      "flex w-full items-start gap-3 px-4 py-3.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-amber",
      item.readAt ? "pl-6 hover:bg-surface-2/40" : "bg-surface-2/70 hover:bg-surface-2",
    );

  function rowBody(item: NotificationResource) {
    const chip = CHIPS[item.icon];
    return (
      <>
        {!item.readAt && <span aria-hidden="true" className="mt-2 size-1.5 shrink-0 rounded-full bg-amber shadow-[0_0_6px_#f5a524]" />}
        <span aria-hidden="true" className={cn("mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full", chip.className)}>
          <Icon name={chip.icon} className="size-[18px]" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="mb-0.5 flex items-center justify-between gap-2">
            <span className={cn("truncate text-[13px] text-text", item.readAt ? "font-medium" : "font-bold")}>{item.title}</span>
            <time dateTime={item.createdAt} className="shrink-0 font-mono text-[11px] tracking-wide text-muted">
              {relativeTime(item.createdAt)}
            </time>
          </span>
          <span className="block text-xs leading-relaxed text-muted">
            {item.message}
            {item.link?.startsWith("https://") && <span className="ml-1 whitespace-nowrap text-amber">View on Instagram ↗</span>}
          </span>
          {!item.readAt && <span className="sr-only"> (unread)</span>}
        </span>
      </>
    );
  }

  function row(item: NotificationResource) {
    const onClick = () => {
      readOne(item);
      setOpen(false);
    };
    if (item.link?.startsWith("https://")) {
      return (
        <a href={item.link} target="_blank" rel="noopener noreferrer" onClick={onClick} className={rowClass(item)} data-notification={item.type}>
          {rowBody(item)}
        </a>
      );
    }
    if (item.link) {
      return (
        <Link href={item.link} onClick={onClick} className={rowClass(item)} data-notification={item.type}>
          {rowBody(item)}
        </Link>
      );
    }
    if (item.type === "instagram_reconnect") {
      // A top-level navigation (G2 redirects to Instagram), so a plain link.
      return (
        <a href={reconnectHref(pathname)} onClick={() => readOne(item)} className={rowClass(item)} data-notification={item.type}>
          {rowBody(item)}
        </a>
      );
    }
    return (
      <button type="button" onClick={() => readOne(item)} className={cn(rowClass(item), "cursor-pointer")} data-notification={item.type}>
        {rowBody(item)}
      </button>
    );
  }

  return (
    <div ref={wrapperRef} className="sm:relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
        className={cn(
          "relative flex size-11 cursor-pointer items-center justify-center rounded-full transition-colors",
          open ? "text-amber" : "text-muted hover:text-text",
        )}
      >
        <span aria-hidden="true" className={cn("flex size-9 items-center justify-center rounded-full border", open ? "border-amber/40 bg-surface-2 shadow-[0_0_12px_#f5a52433]" : "border-transparent")}>
          <Icon name="bell" className="size-5" />
        </span>
        {unread > 0 && <span aria-hidden="true" data-unread-dot className="absolute top-2.5 right-2.5 size-2 rounded-full bg-amber shadow-[0_0_8px_#f5a524]" />}
      </button>
      <div
        id={panelId}
        hidden={!open}
        role="region"
        aria-label="Notifications"
        className="fixed inset-x-2 top-[4.25rem] z-50 flex max-h-[calc(100dvh-5rem)] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-[0_20px_50px_#00000066,0_0_25px_#f5a52415] sm:absolute sm:inset-x-auto sm:top-auto sm:right-0 sm:mt-2 sm:w-[380px]"
      >
        <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <div className="flex items-center gap-2">
            <h2 ref={headingRef} tabIndex={-1} className="font-display text-lg font-bold text-text outline-none">
              Notifications
            </h2>
            {unread > 0 && <span className="rounded-full bg-amber/15 px-2 py-0.5 font-mono text-[11px] font-medium text-amber">{newCountLabel(unread)}</span>}
          </div>
          <button
            type="button"
            onClick={() => void readAll()}
            disabled={unread === 0}
            className="min-h-9 cursor-pointer rounded-lg px-2 text-xs text-muted transition-colors hover:text-amber disabled:cursor-default disabled:opacity-50 disabled:hover:text-muted"
          >
            Mark all as read
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto sm:max-h-[460px]">
          {load.state === "error" && load.items.length === 0 ? (
            <div className="px-5 py-8 text-center">
              <p className="font-medium text-text">We couldn&apos;t load your notifications.</p>
              <button type="button" onClick={() => void reload()} className="mt-2 min-h-9 cursor-pointer text-sm text-amber hover:underline">
                Try again
              </button>
            </div>
          ) : load.state !== "ready" && load.items.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-muted" aria-live="polite">
              Loading…
            </p>
          ) : load.items.length === 0 ? (
            <div className="px-5 py-8 text-center">
              <p className="font-medium text-text">No notifications yet.</p>
              <p className="mt-1 text-sm text-muted">We&apos;ll tell you here when a storyboard or video is ready, or a post goes out.</p>
            </div>
          ) : (
            <ul className="divide-y divide-line/60">
              {load.items.map((item) => (
                <li key={item.id}>{row(item)}</li>
              ))}
            </ul>
          )}
          {load.nextCursor && (
            <div className="border-t border-line/60 px-5 py-2 text-center">
              <button type="button" onClick={() => void showOlder()} disabled={olderLoading} className="min-h-9 cursor-pointer text-sm text-amber hover:underline disabled:opacity-50">
                {olderLoading ? "Loading…" : "Show older"}
              </button>
            </div>
          )}
        </div>
        <div className="border-t border-line px-5 py-3 text-center">
          <p className="font-mono text-[11px] tracking-wide text-muted">Notifications are kept for 30 days.</p>
        </div>
      </div>
    </div>
  );
}
