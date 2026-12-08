import type { ReactNode } from "react";
import { getMe } from "@/lib/account/me";
import { isStaff, type SessionUser } from "@/lib/auth/session";
import { needsReconnect } from "@/lib/instagram/connection";
import { AppHeader } from "./AppHeader";
import { MaintenanceBanner } from "./MaintenanceBanner";
import { ReconnectBanner } from "./ReconnectBanner";

// The signed-in shell (top bar + page area) shared by the (app) pages and the F34 admin page, so /admin
// looks like every other signed-in page. The caller has already checked who is signed in.
// F32: the bell's dot (unread notifications) and the "Instagram needs reconnecting" banner come from
// the same B1 data, read on every page load (no polling). F34: staff (managers and admins) also get the
// Admin link. F36: the maintenance banner (Admin → Settings → Maintenance mode) for everyone, from B1 too.

/** `wide` (F34 /admin): a wider page area for the admin tables (max-w-7xl instead of 6xl). */
export async function AppShell({ user, wide = false, children }: { user: SessionUser; wide?: boolean; children: ReactNode }) {
  // Same function as GET /api/v1/me (B1), so the pill, the bell and the API always agree.
  const me = await getMe(user);

  return (
    <div className="flex min-h-dvh flex-col overflow-x-clip">
      <AppHeader user={{ name: me.name, email: me.email }} videosToday={me.usage.videosToday} unreadNotifications={me.unreadNotifications} isAdmin={isStaff(me)} />
      <main className={`mx-auto flex w-full ${wide ? "max-w-7xl" : "max-w-6xl"} flex-1 flex-col px-4 pt-8 pb-16 sm:px-8 sm:pt-10 sm:pb-20`}>
        {me.maintenance.active && <MaintenanceBanner message={me.maintenance.message} />}
        {needsReconnect(me.instagram) && me.instagram.username && <ReconnectBanner username={me.instagram.username} />}
        {children}
      </main>
    </div>
  );
}
