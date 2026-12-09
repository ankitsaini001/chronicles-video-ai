import {
  appTodayUsage,
  CEILING_SETTINGS_RANGES,
  costSummary,
  EMAIL_SETTINGS_RANGES,
  getDb,
  LIMIT_SETTINGS_RANGES,
  listAdminJobs,
  listAdminUsers,
  listAllowlist,
  MAINTENANCE_MESSAGE_MAX,
  readDbConfig,
} from "@bytereel/db";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CostsPanel } from "@/components/admin/CostsPanel";
import { InviteList } from "@/components/admin/InviteList";
import { JobsPanel } from "@/components/admin/JobsPanel";
import { SettingsPanel } from "@/components/admin/SettingsPanel";
import { TodayBox } from "@/components/admin/TodayBox";
import { UsersPanel } from "@/components/admin/UsersPanel";
import { cn } from "@/components/ui";
import { loadAdminSettings } from "@/lib/admin/settings";
import { getSessionUserOrNull, isStaff, requireStaffOrNotFound } from "@/lib/auth/session";
import { refreshJob } from "@/lib/plan/jobs";

// /admin (F34; Stitch "Admin — Invite list" and "Admin — Users", docs/design/stitch/admin-*.html, with the
// founder's fixes: eyebrow "ADMIN" only, tabs under the heading, the app's normal shell). Three tabs, the
// tab in the URL (?tab=invites | users | costs): Invite list (I1–I3), Users (I4–I6 with the detail panel,
// Suspend / Reactivate / Restore), API costs (I13–I15, read only). Staff only (managers and admins; the
// heading stays "Admin" for both): anyone else gets the normal "Page not found". The first page of each tab
// is read on the server; the rest goes through /api/v1/admin.
// F35 (founder 2026-12-02): a fourth tab, Settings (?tab=settings, I11/I12), ADMINS ONLY: managers don't see
// it, and a manager opening ?tab=settings is sent to the first tab.
// F36 (Stitch "ByteReel — Admin (Jobs)" / "(Settings)" / "Today box", approved 2026-12-07): a Jobs tab
// between API costs and Settings (I8/I9), ADMINS ONLY like Settings (a manager opening ?tab=jobs is sent to
// the first tab); opening it runs the stuck-job rule like I8. API costs starts with the "Today" box (I10,
// managers see it too). Settings gains Maintenance mode, Limits per creator and Limits for the whole app.
// F36 QA: the Jobs tab gets the admin's timezone (a scheduled post's time); the Today box knows whether the
// viewer can change the limits (admins) or not (managers).

/** The "Admin" title only for staff: everyone else's 404 page must not name the page (founder decision 2). */
export async function generateMetadata(): Promise<Metadata> {
  const user = await getSessionUserOrNull();
  return isStaff(user) ? { title: "Admin" } : {};
}

const TABS = [
  { key: "invites", label: "Invite list", adminOnly: false },
  { key: "users", label: "Users", adminOnly: false },
  { key: "costs", label: "API costs", adminOnly: false },
  { key: "jobs", label: "Jobs", adminOnly: true },
  { key: "settings", label: "Settings", adminOnly: true },
] as const;
type Tab = (typeof TABS)[number]["key"];

export default async function AdminPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // The layout checks too, but layouts don't re-run on every navigation.
  const user = await requireStaffOrNotFound();
  const raw = (await searchParams).tab;
  const tabs = TABS.filter((t) => !t.adminOnly || user.role === "admin");
  if ((raw === "settings" || raw === "jobs") && user.role !== "admin") redirect("/admin?tab=invites");
  const tab: Tab = tabs.find((t) => t.key === raw)?.key ?? "invites";
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(settings.problems.join(" "));
  const db = getDb(settings.config);

  return (
    <div className="flex w-full flex-col gap-8">
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <p className="flex items-center gap-2 font-mono text-[11px] font-medium tracking-widest text-amber-light uppercase">
            <span aria-hidden="true" className="size-2 rounded-full bg-amber shadow-[0_0_8px_rgba(245,165,36,0.6)]" />
            Admin
          </p>
          <h1 className="font-display text-3xl font-extrabold tracking-tight text-text md:text-4xl">Admin</h1>
        </div>
        <nav aria-label="Admin sections" className="flex flex-wrap items-center gap-2.5">
          {tabs.map((t) => (
            <Link
              key={t.key}
              href={`/admin?tab=${t.key}`}
              aria-current={tab === t.key ? "page" : undefined}
              className={cn(
                "inline-flex min-h-11 items-center rounded-full px-5 text-[15px] transition",
                tab === t.key ? "bg-button font-bold text-on-amber shadow-glow" : "border border-line bg-surface-2 text-muted hover:text-text",
              )}
            >
              {t.label}
            </Link>
          ))}
        </nav>
      </div>

      {tab === "invites" && <InviteList key="invites" initial={await listAllowlist(db, {})} />}
      {tab === "users" && <UsersPanel key="users" initial={await listAdminUsers(db, {})} selfId={user.id} viewerRole={user.role} />}
      {tab === "costs" && (
        <div key="costs" className="flex flex-col gap-6">
          <TodayBox usage={await appTodayUsage(db)} canEditLimits={user.role === "admin"} />
          <CostsPanel initial={await costSummary(db, "month")} />
        </div>
      )}
      {tab === "jobs" && <JobsPanel key="jobs" initial={await listAdminJobs(db, {}, (job) => refreshJob(db, job))} timezone={user.timezone} />}
      {tab === "settings" && (
        <SettingsPanel
          key="settings"
          initial={await loadAdminSettings(db)}
          ranges={{ emails: EMAIL_SETTINGS_RANGES, limits: LIMIT_SETTINGS_RANGES, ceilings: CEILING_SETTINGS_RANGES, maintenanceMessageMax: MAINTENANCE_MESSAGE_MAX }}
        />
      )}
    </div>
  );
}
