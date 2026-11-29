// The bell's small helpers (F32; no server imports, so the client component and the tests use them).

/** "just now", "2 min ago", "3 h ago", "Yesterday", "4 days ago" (notifications live 30 days). */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const ms = now.getTime() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "Yesterday" : `${days} days ago`;
}

const PAGE_PATH = /^\/(?:dashboard|projects\/new|projects\/[a-f0-9]{24}(?:\/(?:storyboard|video|publish))?)$/;

/**
 * Where "Reconnect Instagram" starts the connect flow (G2), coming back to the page the creator is on
 * (`returnTo=page:<path>`; only the app pages G2 accepts, else My videos).
 */
export function reconnectHref(pathname: string | null): string {
  const returnTo = pathname && PAGE_PATH.test(pathname) ? `page:${pathname}` : "settings";
  return `/api/v1/instagram/connect?${new URLSearchParams({ returnTo }).toString()}`;
}

/** The "N new" pill. */
export function newCountLabel(unread: number): string {
  return unread > 99 ? "99+ new" : `${unread} new`;
}
