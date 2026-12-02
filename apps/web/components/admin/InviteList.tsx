"use client";

import type { AllowlistEntryResource } from "@bytereel/db";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiSend } from "@/components/storyboard/client";
import { Button } from "@/components/ui";
import { istDate } from "@/lib/admin/format";
import { AdminCard, inputClass, LoadMore, Notice, SearchBox, tableHead } from "./AdminUi";

// Admin → Invite list (F34; Stitch "Admin — Invite list", docs/design/stitch/admin-invite-list.html, with
// the founder's fixes: no "ACCESS CONTROL" / "ACTIVE POOL", search by email only, "was added to the invite
// list"). I2 add (email + optional note), I1 list (newest first, email-prefix search, Load more), I3 remove
// (stops future sign-ups only). The first page comes from the server. Review S1: an answer that is no longer
// the latest search (or a Load more for another search) is dropped.

type Page = { items: AllowlistEntryResource[]; nextCursor: string | null };

export function InviteList({ initial }: { initial: Page }) {
  const [email, setEmail] = useState("");
  const [note, setNote] = useState("");
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "problem"; text: string } | null>(null);
  const [q, setQ] = useState("");
  /** The list and the search it belongs to (Load more continues THAT search). */
  const [list, setList] = useState<Page & { q: string }>({ ...initial, q: "" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const firstRender = useRef(true);
  /** Bumped by every new search: an older search's answer (or a Load more started before it) is dropped. */
  const searchSeq = useRef(0);

  async function load(search: string, cursor: string | null): Promise<void> {
    const mine = cursor ? searchSeq.current : ++searchSeq.current;
    if (cursor) setLoadingMore(true);
    const params = new URLSearchParams({ limit: "50", ...(search ? { q: search } : {}), ...(cursor ? { cursor } : {}) });
    const answer = await apiSend<Page>("GET", `/api/v1/admin/allowlist?${params.toString()}`);
    if (cursor) setLoadingMore(false);
    if (mine !== searchSeq.current) return;
    if (!answer.ok) return setMessage({ tone: "problem", text: answer.message });
    // A list problem shown earlier is cleared once a list answer arrives (an "added" message stays).
    setMessage((old) => (old?.tone === "problem" ? null : old));
    setList((old) => {
      if (!cursor) return { ...answer.json, q: search };
      if (old.q !== search || old.nextCursor !== cursor) return old;
      return { ...old, items: [...old.items, ...answer.json.items], nextCursor: answer.json.nextCursor };
    });
  }

  // Search as you type (a short pause first, so not every key sends a request).
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    const timer = setTimeout(() => void load(q.trim(), null), 300);
    return () => clearTimeout(timer);
  }, [q]);

  async function onAdd(event: FormEvent) {
    event.preventDefault();
    if (adding) return;
    if (email.trim() === "") return setMessage({ tone: "problem", text: "Enter a valid email address." });
    setAdding(true);
    setMessage(null);
    const answer = await apiSend<AllowlistEntryResource>("POST", "/api/v1/admin/allowlist", { email: email.trim(), ...(note.trim() ? { note: note.trim() } : {}) });
    setAdding(false);
    if (!answer.ok) {
      const issue = (answer.details?.issues as { path: string }[] | undefined)?.[0]?.path;
      return setMessage({ tone: "problem", text: issue === "email" ? "Enter a valid email address." : issue === "note" ? "The note can be at most 200 characters." : answer.message });
    }
    setEmail("");
    setNote("");
    setMessage({ tone: "ok", text: `${answer.json.email} was added to the invite list.` });
    setList((old) => (old.q === "" || answer.json.email.startsWith(old.q.toLowerCase()) ? { ...old, items: [answer.json, ...old.items] } : old));
  }

  async function onRemove(entry: AllowlistEntryResource) {
    setRemoving(entry.id);
    setMessage(null);
    const answer = await apiSend("DELETE", `/api/v1/admin/allowlist/${entry.id}`);
    setRemoving(null);
    if (!answer.ok && answer.status !== 404) return setMessage({ tone: "problem", text: answer.message });
    setList((old) => ({ ...old, items: old.items.filter((e) => e.id !== entry.id) }));
    setMessage({ tone: "ok", text: `${entry.email} was removed from the invite list.` });
  }

  return (
    <div className="flex flex-col gap-6">
      <AdminCard className="p-5 sm:p-7" testId="invite-form-card">
        <h2 className="mb-5 font-display text-xl font-bold tracking-tight text-text">Invite someone</h2>
        <form onSubmit={(e) => void onAdd(e)} noValidate className="flex flex-col gap-3 lg:flex-row lg:items-stretch">
          <label className="flex-1">
            <span className="sr-only">Email</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" autoComplete="off" maxLength={254} disabled={adding} className={inputClass} data-testid="invite-email" />
          </label>
          <label className="lg:flex-[1.4]">
            <span className="sr-only">Note (optional)</span>
            <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional), e.g. Physics teacher, Pune" maxLength={200} disabled={adding} className={inputClass} data-testid="invite-note" />
          </label>
          <Button type="submit" size="sm" disabled={adding} className="shrink-0" data-testid="invite-add">
            {adding ? "Adding…" : "Add to invite list"}
          </Button>
        </form>
        <p className="mt-4 text-[13px] leading-relaxed text-muted">Only invited emails can sign up. Removing an email stops future sign-ups; it doesn&apos;t close an existing account.</p>
      </AdminCard>

      {message && (
        <Notice tone={message.tone} onClose={() => setMessage(null)} testId="invite-message">
          {message.text}
        </Notice>
      )}

      <AdminCard className="overflow-hidden" testId="invite-list">
        <div className="px-5 pt-5 pb-4 sm:px-6">
          <SearchBox value={q} onChange={setQ} placeholder="Search by email" label="Search the invite list by email" className="sm:max-w-sm" />
        </div>
        <div className="relative w-full overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left">
            <thead>
              <tr className={tableHead}>
                <th scope="col" className="px-6 py-3.5 font-medium">Email</th>
                <th scope="col" className="px-6 py-3.5 font-medium">Note</th>
                <th scope="col" className="px-6 py-3.5 font-medium whitespace-nowrap">Added</th>
                <th scope="col" className="px-6 py-3.5 font-medium">Status</th>
                <th scope="col" className="px-6 py-3.5 text-right font-medium">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-[15px]">
              {list.items.map((entry) => (
                <tr key={entry.id} className="transition-colors hover:bg-surface-2/70" data-testid="invite-row">
                  <td className="px-6 py-4 font-medium whitespace-nowrap text-text">{entry.email}</td>
                  <td className="max-w-xs truncate px-6 py-4 text-[13px] text-muted">{entry.note ?? "—"}</td>
                  <td className="px-6 py-4 font-mono text-[13px] whitespace-nowrap text-muted">{istDate(entry.createdAt)}</td>
                  <td className="px-6 py-4">
                    {entry.signedUpUserId ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-success-bg px-3 py-1 text-[13px] font-medium whitespace-nowrap text-success">
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                        Signed up
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 px-3 py-1 text-[13px] font-medium whitespace-nowrap text-muted">
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-current opacity-50" />
                        Not yet
                      </span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-right">
                    <button
                      type="button"
                      onClick={() => void onRemove(entry)}
                      disabled={removing === entry.id}
                      aria-label={`Remove ${entry.email} from the invite list`}
                      className="min-h-9 cursor-pointer rounded-full bg-surface-2 px-3.5 py-1 text-[13px] text-muted transition hover:bg-danger-bg hover:text-danger disabled:opacity-50"
                    >
                      {removing === entry.id ? "Removing…" : "Remove"}
                    </button>
                  </td>
                </tr>
              ))}
              {list.items.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-6 py-10 text-center text-sm text-muted">
                    {q.trim() ? "No invited email starts with that." : "Nobody is on the invite list yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {list.nextCursor && <LoadMore onClick={() => void load(list.q, list.nextCursor)} busy={loadingMore} testId="invite-more" />}
      </AdminCard>
    </div>
  );
}
