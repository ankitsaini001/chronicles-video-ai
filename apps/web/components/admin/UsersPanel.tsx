"use client";

import type { AdminUserDetail, AdminUserResource } from "@bytereel/db";
import { isStaffRole, type UserRole } from "@bytereel/db/roles";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiSend } from "@/components/storyboard/client";
import { cn } from "@/components/ui";
import { formatInr, formatNumber, istDate, istDateTime, istWhen, JOB_STATE_LABELS, JOB_TYPE_LABELS, plural } from "@/lib/admin/format";
import { AdminCard, AdminDialog, inputClass, LoadMore, Notice, SearchBox, StatusPill, tableHead } from "./AdminUi";

// Admin → Users (F34; Stitch "Admin — Users", docs/design/stitch/admin-users.html, with the founder's
// fixes: the table scrolls sideways instead of cutting columns, "on paid plans" not "tier", India time).
// I4 list (name/email search, status filter, Load more), I5 detail panel (today's usage, login, last 10
// jobs), I6 Suspend (dialog with a reason), Reactivate, Restore (dialog; "N days left to restore").
// Never your own account. The first page comes from the server.
// F34 round 2 (founder 2026-12-02): an "Admin" / "Manager" badge next to the name; the Role control
// (Creator / Manager / Admin + a confirm dialog, I16) only for admins, disabled on your own row; I6 only on
// creator accounts (staff: "Change their role to Creator first."). Review S1: an answer that is no longer the
// latest search (or a Load more for another search) is dropped.
// F35: "Create reset link" (admins only; disabled on your own row and for a deleting account): a confirm step,
// then the link ONCE in a read-only box with Copy and its expiry (India time); closing the dialog forgets it.
// The Login section notes "A reset link is open, expires …" (I5 `resetLink`, never the link itself).

type Page = { items: AdminUserResource[]; nextCursor: string | null };
type Status = "" | "active" | "suspended" | "deleting";
type Filter = { q: string; status: Status };

const ROLE_LABELS: Record<UserRole, string> = { creator: "Creator", manager: "Manager", admin: "Admin" };

/** What a new role means, in the confirm dialog. */
const ROLE_MEANING: Record<UserRole, string> = {
  manager: "Managers can use the invite list, see users and API costs, and suspend or restore creator accounts. They can't change roles.",
  admin: "Admins can do everything managers can, and can also change roles.",
  creator: "They lose access to Admin. Their account, projects and videos stay as they are.",
};

function RoleBadge({ role }: { role: UserRole }) {
  if (role === "creator") return null;
  return (
    <span
      data-testid="role-badge"
      className={cn(
        "rounded px-1.5 font-mono text-[9px] font-semibold tracking-wider whitespace-nowrap uppercase",
        role === "admin" ? "bg-amber/20 text-amber-light" : "border border-line bg-surface-2 text-text",
      )}
    >
      {ROLE_LABELS[role]}
    </span>
  );
}

function Cost({ cost }: { cost: AdminUserResource["costThisMonth"] }) {
  return (
    <div className="flex flex-col whitespace-nowrap">
      <span className="text-[13px] font-bold text-text">{formatInr(cost.paidNowInr)} paid now</span>
      <span className="font-mono text-[11px] text-muted">
        {formatInr(cost.onPaidPlansInr)} on paid plans{cost.unpricedCalls > 0 ? ` + ${plural(cost.unpricedCalls, "call")} price unknown` : ""}
      </span>
    </div>
  );
}

export function UsersPanel({ initial, selfId, viewerRole }: { initial: Page; selfId: string; viewerRole: UserRole }) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState<Status>("");
  /** The list and the search it belongs to (Load more continues THAT search). */
  const [list, setList] = useState<Page & Filter>({ ...initial, q: "", status: "" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initial.items[0]?.id ?? null);
  const firstRender = useRef(true);
  /** Bumped by every new search: an older search's answer (or a Load more started before it) is dropped. */
  const searchSeq = useRef(0);

  async function load(filter: Filter, cursor: string | null): Promise<void> {
    const mine = cursor ? searchSeq.current : ++searchSeq.current;
    if (cursor) setLoadingMore(true);
    const params = new URLSearchParams({ limit: "50", ...(filter.q ? { q: filter.q } : {}), ...(filter.status ? { status: filter.status } : {}), ...(cursor ? { cursor } : {}) });
    const answer = await apiSend<Page>("GET", `/api/v1/admin/users?${params.toString()}`);
    if (cursor) setLoadingMore(false);
    if (mine !== searchSeq.current) return;
    if (!answer.ok) return setProblem(answer.message);
    setProblem(null);
    setList((old) => {
      if (!cursor) return { ...answer.json, ...filter };
      // A Load more counts only for the list it was asked for (same search, same page).
      if (old.q !== filter.q || old.status !== filter.status || old.nextCursor !== cursor) return old;
      return { ...old, items: [...old.items, ...answer.json.items], nextCursor: answer.json.nextCursor };
    });
  }

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    const timer = setTimeout(() => void load({ q: q.trim(), status }, null), 300);
    return () => clearTimeout(timer);
  }, [q, status]);

  /** After a change in the panel: the row shows the new status, role and cost. */
  function updateRow(user: AdminUserResource) {
    setList((old) => ({ ...old, items: old.items.map((u) => (u.id === user.id ? user : u)) }));
  }

  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
      <section className="flex min-w-0 flex-col gap-4 lg:col-span-8" aria-label="Users">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <SearchBox value={q} onChange={setQ} placeholder="Search name or email" label="Search users by name or email" className="flex-1" />
          <label>
            <span className="sr-only">Status</span>
            <select value={status} onChange={(e) => setStatus(e.target.value as Status)} className={cn(inputClass, "cursor-pointer sm:w-44")} data-testid="users-status">
              <option value="">All statuses</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
              <option value="deleting">Deleting</option>
            </select>
          </label>
        </div>
        {problem && <Notice tone="problem">{problem}</Notice>}
        <AdminCard className="overflow-hidden" testId="users-list">
          {/* Founder: the table scrolls sideways on narrow screens instead of cutting columns. */}
          <div className="relative w-full overflow-x-auto">
            <table className="w-full min-w-[920px] border-collapse text-left">
              <thead>
                <tr className={tableHead}>
                  <th scope="col" className="px-4 py-3 font-medium">Name &amp; email</th>
                  <th scope="col" className="px-3 py-3 font-medium">Status</th>
                  <th scope="col" className="px-3 py-3 font-medium">Joined</th>
                  <th scope="col" className="px-3 py-3 font-medium">Last login</th>
                  <th scope="col" className="px-2 py-3 text-center font-medium" title="Projects">Projects</th>
                  <th scope="col" className="px-2 py-3 text-center font-medium" title="Videos this month">Videos</th>
                  <th scope="col" className="px-3 py-3 font-medium">Cost this month</th>
                  <th scope="col" className="px-4 py-3 font-medium">Instagram</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line text-[15px]">
                {list.items.map((u) => {
                  const selected = u.id === selectedId;
                  return (
                    <tr key={u.id} data-testid="user-row" aria-selected={selected} className={cn("cursor-pointer transition-colors", selected ? "bg-surface-2" : "hover:bg-surface-2/60")} onClick={() => setSelectedId(u.id)}>
                      <td className={cn("relative px-4 py-3", selected && "shadow-[inset_3px_0_0_var(--color-amber)]")}>
                        <button type="button" onClick={() => setSelectedId(u.id)} className="flex min-w-0 cursor-pointer flex-col text-left">
                          <span className="flex items-center gap-2">
                            <span className="font-display text-[15px] leading-tight font-bold whitespace-nowrap text-text">{u.name}</span>
                            <RoleBadge role={u.role} />
                          </span>
                          <span className="text-[13px] whitespace-nowrap text-muted">{u.email}</span>
                        </button>
                      </td>
                      <td className="px-3 py-3">
                        <StatusPill status={u.status} />
                      </td>
                      <td className="px-3 py-3 text-[13px] whitespace-nowrap text-muted">{istDate(u.createdAt)}</td>
                      <td className="px-3 py-3 text-[13px] whitespace-nowrap text-muted">{u.lastLoginAt ? istWhen(u.lastLoginAt) : "Never"}</td>
                      <td className="px-2 py-3 text-center font-mono text-[13px] text-text">{formatNumber(u.projectCount)}</td>
                      <td className="px-2 py-3 text-center font-mono text-[13px] text-text">{formatNumber(u.videosThisMonth)}</td>
                      <td className="px-3 py-3">
                        <Cost cost={u.costThisMonth} />
                      </td>
                      <td className="px-4 py-3 text-[13px] whitespace-nowrap text-muted">{u.instagramUsername ? `@${u.instagramUsername}` : "—"}</td>
                    </tr>
                  );
                })}
                {list.items.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-6 py-10 text-center text-sm text-muted">
                      No users match.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {list.nextCursor && <LoadMore onClick={() => void load({ q: list.q, status: list.status }, list.nextCursor)} busy={loadingMore} testId="users-more" />}
        </AdminCard>
      </section>

      {/* Review N5: min-w-0 so a long suspension reason wraps instead of widening the panel. */}
      <aside className="min-w-0 lg:sticky lg:top-24 lg:col-span-4" aria-label="User details">
        {selectedId ? (
          <UserDetail key={selectedId} userId={selectedId} selfId={selfId} viewerRole={viewerRole} onChanged={updateRow} />
        ) : (
          <AdminCard className="p-6 text-sm text-muted">Choose a user to see the details.</AdminCard>
        )}
      </aside>
    </div>
  );
}

function UsageBar({ label, used, limit, unit }: { label: string; used: number; limit: number; unit?: string }) {
  const percent = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const text = `${formatNumber(used)} of ${formatNumber(limit)}${unit ? ` ${unit}` : ""}`;
  return (
    <div className="flex flex-col gap-1.5 rounded-xl bg-surface-2/60 p-3">
      <div className="flex items-center justify-between gap-3 text-[13px]">
        <span className="text-muted">{label}</span>
        <span className="font-mono text-[12px] text-text">{text}</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used} aria-valuetext={text} className="h-1.5 w-full overflow-hidden rounded-full bg-line">
        <div className="h-full rounded-full bg-amber" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

const eyebrow = "font-mono text-[11px] font-medium tracking-[0.1em] text-muted uppercase";
const secondaryButton =
  "flex min-h-11 w-full cursor-pointer items-center justify-center rounded-full border border-line px-4 py-3 text-[15px] font-bold text-text transition hover:border-amber/40 disabled:cursor-not-allowed disabled:opacity-50";
const cancelButton = "min-h-11 cursor-pointer rounded-full border border-line px-5 py-2.5 text-sm font-medium text-text transition hover:border-amber/40 disabled:opacity-50";

function DialogProblem({ text, testId }: { text: string | null; testId?: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="rounded-xl border border-danger/40 bg-danger-bg px-3.5 py-2.5 text-sm text-text" data-testid={testId}>
      {text}
    </p>
  );
}

function UserDetail({ userId, selfId, viewerRole, onChanged }: { userId: string; selfId: string; viewerRole: UserRole; onChanged: (u: AdminUserResource) => void }) {
  const [user, setUser] = useState<AdminUserDetail | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<"suspend" | "restore" | "role" | "reset" | null>(null);
  /** F35: the link just created (shown once in the dialog; dropped when the dialog closes). */
  const [resetLink, setResetLink] = useState<{ url: string; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const copyRef = useRef<HTMLButtonElement>(null);
  const linkBoxRef = useRef<HTMLInputElement>(null);
  const [reason, setReason] = useState("");
  const [roleChoice, setRoleChoice] = useState<UserRole>("creator");
  const [dialogProblem, setDialogProblem] = useState<string | null>(null);
  /** The button that opened the dialog: focus goes back to it on Cancel / Esc. */
  const openerRef = useRef<HTMLButtonElement | null>(null);
  /** Set by Cancel / Esc: once the dialog is closed (the page behind it is inert until then), refocus the opener. */
  const refocusOpener = useRef(false);
  /** Review N4: after a change, focus moves to the result message (the button that was used may be gone). */
  const doneRef = useRef<HTMLDivElement>(null);

  async function load() {
    const answer = await apiSend<AdminUserDetail>("GET", `/api/v1/admin/users/${userId}`);
    if (!answer.ok) return setProblem(answer.message);
    setUser(answer.json);
    setRoleChoice(answer.json.role);
  }

  useEffect(() => {
    void load();
  }, [userId]);

  useEffect(() => {
    if (done) doneRef.current?.focus();
  }, [done]);

  // Runs after AdminDialog's own effect has closed the dialog (child effects run first).
  useEffect(() => {
    if (dialog === null && refocusOpener.current) {
      refocusOpener.current = false;
      openerRef.current?.focus();
    }
  }, [dialog]);

  // F35: once the link is there, focus moves to Copy (the dialog stays open, so its own autofocus doesn't run).
  useEffect(() => {
    if (resetLink) copyRef.current?.focus();
  }, [resetLink]);

  function openDialog(which: "suspend" | "restore" | "role" | "reset", opener: HTMLButtonElement) {
    openerRef.current = opener;
    setDialogProblem(null);
    setDialog(which);
  }

  function closeDialog() {
    if (busy) return;
    refocusOpener.current = true;
    setDialog(null);
    setReason("");
    setDialogProblem(null);
    if (resetLink) {
      // The link is never shown again; the panel now notes that a link is open.
      setResetLink(null);
      setCopied(null);
      void load();
    }
  }

  /** F35 I7: one new link (older ones stop working), shown once. */
  async function createResetLink(): Promise<void> {
    setBusy(true);
    setDialogProblem(null);
    const answer = await apiSend<{ url: string; expiresAt: string }>("POST", `/api/v1/admin/users/${userId}/password-reset-links`, {});
    setBusy(false);
    if (!answer.ok) return setDialogProblem(answer.message);
    setCopied(null);
    setResetLink(answer.json);
  }

  async function copyResetLink(url: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      setCopied("yes");
    } catch {
      linkBoxRef.current?.select();
      setCopied("failed");
    }
  }

  /** One change (I6 status or I16 role); on success the row and the panel show the new state. */
  async function change(request: { method: "PATCH" | "PUT"; path: string; body: Record<string, string> }, okText: string, inDialog: boolean): Promise<void> {
    setBusy(true);
    setProblem(null);
    setDialogProblem(null);
    setDone(null);
    const answer = await apiSend<AdminUserResource>(request.method, request.path, request.body);
    setBusy(false);
    if (!answer.ok) {
      if (inDialog) setDialogProblem(answer.message);
      else setProblem(answer.message);
      return;
    }
    onChanged(answer.json);
    setDialog(null);
    setReason("");
    setDone(okText);
    await load();
  }
  const setStatus = (body: { status: "active" | "suspended"; reason?: string }, okText: string, inDialog: boolean) => change({ method: "PATCH", path: `/api/v1/admin/users/${userId}`, body }, okText, inDialog);

  if (!user) {
    return <AdminCard className="p-6 text-sm text-muted">{problem ?? "Loading…"}</AdminCard>;
  }
  const isSelf = user.id === selfId;
  const lockedNow = user.lockedUntil !== null;
  const targetIsStaff = isStaffRole(user.role);
  const canPromote = user.status === "active";
  const article = (role: UserRole) => (role === "admin" ? "an" : "a");

  return (
    <AdminCard className="flex flex-col gap-6 p-6" testId="user-detail">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex min-w-0 items-center gap-2 font-display text-xl font-bold tracking-tight break-words text-text">
            <span className="min-w-0 break-words">{user.name}</span>
            <RoleBadge role={user.role} />
          </h2>
          <StatusPill status={user.status} />
        </div>
        <p className="text-[15px] break-all text-muted">{user.email}</p>
        <p className="pt-1 text-[13px] text-muted/80">
          Joined {istDate(user.createdAt)} · {user.lastLoginAt ? `Last login ${istDateTime(user.lastLoginAt)}` : "Never logged in"}
        </p>
      </div>

      <div className="h-px w-full bg-line" />
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <span className={eyebrow}>Today&apos;s usage</span>
          <span className="font-mono text-[10px] text-amber-light">Resets at midnight IST</span>
        </div>
        <UsageBar label="Videos today" used={user.usage.videosToday.used} limit={user.usage.videosToday.limit} />
        <UsageBar label="New projects today" used={user.usage.projectsToday.used} limit={user.usage.projectsToday.limit} />
        <UsageBar label="Voice this month" used={user.usage.voiceCharactersThisMonth.used} limit={user.usage.voiceCharactersThisMonth.limit} unit="chars" />
      </div>

      <div className="h-px w-full bg-line" />
      <div className="flex flex-col gap-2">
        <span className={eyebrow}>Login</span>
        <p className="rounded-xl bg-surface-2/60 px-3.5 py-2.5 text-[13px] text-text" data-testid="user-login">
          Failed logins: {formatNumber(user.failedLoginCount)} · {lockedNow ? `Locked until ${istDateTime(user.lockedUntil!)}` : "Not locked"}
        </p>
        {user.resetLink && (
          <p className="rounded-xl bg-warning-bg px-3.5 py-2.5 text-[13px] text-warning" data-testid="reset-link-open">
            A reset link is open, expires {istDateTime(user.resetLink.expiresAt)}.
          </p>
        )}
      </div>

      <div className="h-px w-full bg-line" />
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <span className={eyebrow}>Last 10 jobs</span>
          <span className="font-mono text-[10px] text-muted">{user.recentJobs.length} shown</span>
        </div>
        {user.recentJobs.length === 0 ? (
          <p className="text-[13px] text-muted">No jobs yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {user.recentJobs.map((job) => (
              <li key={job.id} className="flex items-center justify-between gap-2 rounded-xl bg-surface-2/50 p-2.5">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="rounded bg-amber/15 px-2 py-0.5 font-mono text-[10px] text-amber-light">{JOB_TYPE_LABELS[job.type] ?? job.type}</span>
                  <span className="truncate text-[13px] text-text">{job.projectTitle ?? "—"}</span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className={cn("rounded-full px-2 py-0.5 font-mono text-[9px]", job.state === "succeeded" ? "bg-success-bg text-success" : job.state === "failed" ? "bg-danger-bg text-danger" : "bg-surface-2 text-muted")}>
                    {JOB_STATE_LABELS[job.state] ?? job.state}
                  </span>
                  <span className="font-mono text-[10px] text-muted">{istWhen(job.createdAt)}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {viewerRole === "admin" && (
        <>
          <div className="h-px w-full bg-line" />
          <div className="flex flex-col gap-2.5" data-testid="user-role">
            <span className={eyebrow} id="role-label">
              Role
            </span>
            <div className="flex flex-col gap-2.5 sm:flex-row">
              <label className="flex-1">
                <span className="sr-only">Role</span>
                <select
                  value={roleChoice}
                  onChange={(e) => setRoleChoice(e.target.value as UserRole)}
                  disabled={isSelf || busy}
                  aria-describedby={isSelf ? "role-self-note" : !canPromote ? "role-active-note" : undefined}
                  className={cn(inputClass, "cursor-pointer disabled:cursor-not-allowed")}
                  data-testid="role-select"
                >
                  <option value="creator">Creator</option>
                  <option value="manager" disabled={!canPromote && user.role !== "manager"}>
                    Manager
                  </option>
                  <option value="admin" disabled={!canPromote && user.role !== "admin"}>
                    Admin
                  </option>
                </select>
              </label>
              <button
                type="button"
                onClick={(e) => openDialog("role", e.currentTarget)}
                disabled={isSelf || busy || roleChoice === user.role}
                data-testid="role-open"
                className={cn(secondaryButton, "sm:w-auto sm:px-5")}
              >
                Change role
              </button>
            </div>
            {isSelf ? (
              <p id="role-self-note" className="text-[13px] text-muted">
                You can&apos;t change your own role.
              </p>
            ) : (
              !canPromote && (
                <p id="role-active-note" className="text-[13px] text-muted">
                  Only an active account can be made a manager or admin.
                </p>
              )
            )}
          </div>
        </>
      )}

      {viewerRole === "admin" && (
        <>
          <div className="h-px w-full bg-line" />
          <div className="flex flex-col gap-2.5" data-testid="user-reset">
            <span className={eyebrow}>Password</span>
            <button
              type="button"
              onClick={(e) => openDialog("reset", e.currentTarget)}
              disabled={isSelf || busy || user.status === "deleting"}
              aria-describedby={isSelf || user.status === "deleting" ? "reset-note" : undefined}
              data-testid="reset-open"
              className={secondaryButton}
            >
              Create reset link
            </button>
            <p id="reset-note" className="px-2 text-center text-[13px] leading-relaxed text-muted">
              {isSelf
                ? "For your own account, use Settings → Change password."
                : user.status === "deleting"
                  ? "Not for an account that is being deleted. Restore it first."
                  : "A one-time link to set a new password, valid for 1 hour. You share it yourself."}
            </p>
          </div>
        </>
      )}

      <div className="h-px w-full bg-line" />
      <div className="flex flex-col gap-2.5" data-testid="user-actions">
        {done && (
          <div ref={doneRef} tabIndex={-1} className="rounded-xl outline-none focus-visible:outline-2 focus-visible:outline-gold-cream" data-testid="user-done">
            <Notice tone="ok">{done}</Notice>
          </div>
        )}
        {problem && <Notice tone="problem">{problem}</Notice>}
        {isSelf ? (
          <p className="text-center text-[13px] text-muted">This is your own account.</p>
        ) : targetIsStaff ? (
          <p className="rounded-xl bg-surface-2 px-3.5 py-2.5 text-[13px] text-muted" data-testid="staff-note">
            Admins and managers can&apos;t be suspended or restored. Change their role to Creator first.
            {viewerRole !== "admin" && " Only an admin can change roles."}
          </p>
        ) : user.status === "active" ? (
          <>
            <button
              type="button"
              onClick={(e) => openDialog("suspend", e.currentTarget)}
              data-testid="suspend-open"
              className="flex min-h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-danger-bg px-4 py-3 text-[15px] font-bold text-danger transition hover:brightness-125"
            >
              Suspend account
            </button>
            <p className="px-2 text-center text-[13px] leading-relaxed text-muted">They are logged out everywhere and scheduled posts need approval again.</p>
          </>
        ) : user.status === "suspended" ? (
          <>
            {user.suspension && (
              <p className="rounded-xl bg-danger-bg/60 px-3.5 py-2.5 text-[13px] break-words text-text" data-testid="suspension-reason">
                Suspended {istDateTime(user.suspension.at)}: {user.suspension.reason}
              </p>
            )}
            <button type="button" onClick={() => void setStatus({ status: "active" }, `${user.email} can log in again.`, false)} disabled={busy} data-testid="reactivate" className={secondaryButton}>
              {busy ? "Reactivating…" : "Reactivate account"}
            </button>
            <p className="px-2 text-center text-[13px] leading-relaxed text-muted">They can log in again (the login lock is cleared). Posts stay as they are: they approve them again.</p>
          </>
        ) : user.deletion?.canRestore ? (
          <>
            <p className="rounded-xl bg-warning-bg px-3.5 py-2.5 text-[13px] text-warning" data-testid="days-left">
              {plural(user.deletion.daysLeft, "day")} left to restore (erased after {istDateTime(user.deletion.eraseAfter)}).
            </p>
            <button type="button" onClick={(e) => openDialog("restore", e.currentTarget)} data-testid="restore-open" className={secondaryButton}>
              Restore account
            </button>
          </>
        ) : (
          <p className="rounded-xl bg-surface-2 px-3.5 py-2.5 text-[13px] text-muted">The 30 days are over: this account is being erased and can&apos;t be restored.</p>
        )}
      </div>

      <AdminDialog open={dialog === "suspend"} onClose={closeDialog} labelledBy="suspend-title" busy={busy} danger testId="suspend-dialog">
        <form
          noValidate
          className="flex flex-col gap-5"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (reason.trim()) void setStatus({ status: "suspended", reason: reason.trim() }, `${user.email} is suspended.`, true);
          }}
        >
          <h2 id="suspend-title" className="font-display text-2xl font-bold tracking-tight break-words text-text">
            Suspend {user.name}?
          </h2>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-muted">
            <li>They are logged out everywhere and can&apos;t log in.</li>
            <li>Scheduled posts need their approval again; nothing is posted meanwhile.</li>
            <li>Running jobs are asked to stop. Nothing is deleted.</li>
          </ul>
          <label className="flex flex-col gap-2">
            <span className="text-sm font-medium text-text">Reason (only admins and managers see it)</span>
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} rows={3} data-autofocus disabled={busy} className={cn(inputClass, "resize-none")} data-testid="suspend-reason" />
            <span className="text-right font-mono text-[11px] text-muted">{reason.length} / 200</span>
          </label>
          <DialogProblem text={dialogProblem} testId="suspend-problem" />
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button type="button" onClick={closeDialog} disabled={busy} className={cancelButton}>
              Cancel
            </button>
            <button type="submit" disabled={busy || reason.trim() === ""} data-testid="suspend-confirm" className="min-h-11 cursor-pointer rounded-full bg-[#e11d48] px-5 py-2.5 text-sm font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50">
              {busy ? "Suspending…" : "Suspend account"}
            </button>
          </div>
        </form>
      </AdminDialog>

      <AdminDialog open={dialog === "restore"} onClose={closeDialog} labelledBy="restore-title" busy={busy} testId="restore-dialog">
        <div className="flex flex-col gap-5">
          <h2 id="restore-title" className="font-display text-2xl font-bold tracking-tight break-words text-text">
            Restore {user.name}&apos;s account?
          </h2>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-muted">
            <li>They can log in again and find their projects and videos.</li>
            <li>Posts that were cancelled stay cancelled: they approve them again.</li>
            <li>They connect Instagram again.</li>
          </ul>
          <DialogProblem text={dialogProblem} />
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button type="button" onClick={closeDialog} disabled={busy} className={cancelButton}>
              Cancel
            </button>
            <button
              type="button"
              data-autofocus
              onClick={() => void setStatus({ status: "active" }, `${user.email} is restored and can log in again.`, true)}
              disabled={busy}
              data-testid="restore-confirm"
              className="min-h-11 cursor-pointer rounded-full bg-button px-5 py-2.5 text-sm font-bold text-on-amber shadow-glow transition hover:brightness-110 disabled:opacity-50"
            >
              {busy ? "Restoring…" : "Restore account"}
            </button>
          </div>
        </div>
      </AdminDialog>

      <AdminDialog open={dialog === "reset"} onClose={closeDialog} labelledBy="reset-title" busy={busy} testId="reset-dialog">
        {resetLink ? (
          <div className="flex flex-col gap-5">
            <h2 id="reset-title" className="font-display text-2xl font-bold tracking-tight break-words text-text">
              Reset link for {user.name}
            </h2>
            <div className="flex flex-col gap-2">
              <label htmlFor="reset-link-box" className="text-sm font-medium text-text">
                Reset link
              </label>
              <div className="flex flex-col gap-2.5 sm:flex-row">
                <input
                  id="reset-link-box"
                  ref={linkBoxRef}
                  readOnly
                  value={resetLink.url}
                  onFocus={(e) => e.currentTarget.select()}
                  className={cn(inputClass, "min-w-0 flex-1 font-mono text-[13px]")}
                  data-testid="reset-link"
                />
                <button
                  ref={copyRef}
                  type="button"
                  onClick={() => void copyResetLink(resetLink.url)}
                  data-testid="reset-copy"
                  className="min-h-11 cursor-pointer rounded-full bg-button px-5 py-2.5 text-sm font-bold text-on-amber shadow-glow transition hover:brightness-110"
                >
                  Copy
                </button>
              </div>
              <p role="status" className="min-h-5 text-[13px] text-muted" data-testid="reset-copied">
                {copied === "yes" ? "Copied." : copied === "failed" ? "Copy didn't work here: the link is selected, copy it yourself." : ""}
              </p>
            </div>
            <ul className="flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-muted">
              <li data-testid="reset-expires">Expires at {istDateTime(resetLink.expiresAt)}.</li>
              <li>Share it only with this person. It&apos;s shown once.</li>
            </ul>
            <div className="flex justify-end">
              <button type="button" onClick={closeDialog} className={cancelButton} data-testid="reset-dialog-done">
                Done
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            <h2 id="reset-title" className="font-display text-2xl font-bold tracking-tight break-words text-text">
              Create a reset link for {user.name}?
            </h2>
            <ul className="flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-muted">
              <li>A one-time link to set a new password, valid for 1 hour. You see it once and share it yourself.</li>
              <li>Any older reset link for {user.email} stops working (also one sent by email).</li>
              {user.status === "suspended" && <li>The account stays suspended: they can set a password but can&apos;t log in until you reactivate it.</li>}
            </ul>
            <DialogProblem text={dialogProblem} testId="reset-problem" />
            <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              {/* Focus starts on Cancel (QA 2026-12-03): Enter right after opening must not create a link. */}
              <button type="button" onClick={closeDialog} disabled={busy} className={cancelButton} data-autofocus data-testid="reset-cancel">
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void createResetLink()}
                disabled={busy}
                data-testid="reset-confirm"
                className="min-h-11 cursor-pointer rounded-full bg-button px-5 py-2.5 text-sm font-bold text-on-amber shadow-glow transition hover:brightness-110 disabled:opacity-50"
              >
                {busy ? "Creating…" : "Create link"}
              </button>
            </div>
          </div>
        )}
      </AdminDialog>

      <AdminDialog open={dialog === "role"} onClose={closeDialog} labelledBy="role-title" busy={busy} testId="role-dialog">
        <div className="flex flex-col gap-5">
          <h2 id="role-title" className="font-display text-2xl font-bold tracking-tight break-words text-text">
            Make {user.name} ({user.email}) {article(roleChoice)} {ROLE_LABELS[roleChoice]}?
          </h2>
          <ul className="flex list-disc flex-col gap-2 pl-5 text-sm leading-relaxed text-muted">
            <li>{ROLE_MEANING[roleChoice]}</li>
            <li>It counts from their next click. They stay logged in.</li>
          </ul>
          <DialogProblem text={dialogProblem} testId="role-problem" />
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <button type="button" onClick={closeDialog} disabled={busy} className={cancelButton}>
              Cancel
            </button>
            <button
              type="button"
              data-autofocus
              onClick={() =>
                void change(
                  { method: "PUT", path: `/api/v1/admin/users/${userId}/role`, body: { role: roleChoice } },
                  `${user.email} is now ${article(roleChoice)} ${ROLE_LABELS[roleChoice]}.`,
                  true,
                )
              }
              disabled={busy}
              data-testid="role-confirm"
              className="min-h-11 cursor-pointer rounded-full bg-button px-5 py-2.5 text-sm font-bold text-on-amber shadow-glow transition hover:brightness-110 disabled:opacity-50"
            >
              {busy ? "Changing…" : `Make ${ROLE_LABELS[roleChoice]}`}
            </button>
          </div>
        </div>
      </AdminDialog>
    </AdminCard>
  );
}
