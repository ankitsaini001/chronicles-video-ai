"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Note } from "@/components/storyboard/Note";
import { apiSend } from "@/components/storyboard/client";
import { Button, PlainLinkButton } from "@/components/ui";
import { INSTAGRAM_MESSAGES, type InstagramNotice } from "@/lib/instagram/messages";
import { SettingsCard } from "./SettingsCard";

// Settings → Instagram (F33; Stitch "Settings (Corrected)"). The same connection logic as ④ Publish's
// InstagramCard (F28/F32): the status is `effectiveConnectionStatus` (read by the page on the server),
// Connect / Reconnect is a real page load to G2 with `returnTo=settings` (G3 comes back to /settings with
// ?instagram=connected or ?instagram_error=…, shown as one plain line), Disconnect is G4 (the token is
// deleted at once; refused while a post is being published).

export type SettingsConnection = {
  username: string;
  profilePictureUrl: string | null;
  accountType: "BUSINESS" | "MEDIA_CREATOR";
  status: "active" | "expired" | "error";
};

const CONNECT_HREF = `/api/v1/instagram/connect?returnTo=settings`;

export function InstagramSettingsCard({ connection, notice }: { connection: SettingsConnection | null; notice: InstagramNotice | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<InstagramNotice | null>(notice);

  async function disconnect() {
    if (busy) return;
    setBusy(true);
    setShown(null);
    const answer = await apiSend("DELETE", "/api/v1/instagram/connection");
    setBusy(false);
    if (!answer.ok && answer.status !== 404) return setShown({ tone: "problem", text: answer.message });
    setShown({ tone: "success", text: INSTAGRAM_MESSAGES.disconnected });
    router.replace("/settings");
    router.refresh();
  }

  const initial = (connection?.username[0] ?? "I").toUpperCase();
  const active = connection?.status === "active";

  return (
    <SettingsCard title="Instagram" testId="settings-instagram">
      {shown && (
        <div role={shown.tone === "problem" ? "alert" : "status"} data-testid="instagram-notice" className="mb-5">
          {shown.tone === "problem" ? (
            <Note tone="problem" label="Instagram: ">
              {shown.text}
            </Note>
          ) : (
            <p className="rounded-xl border border-success/25 bg-success-bg px-3.5 py-2.5 text-xs text-success">{shown.text}</p>
          )}
        </div>
      )}
      {connection ? (
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3.5">
            {connection.profilePictureUrl ? (
              // Instagram's own picture address (its CDN): a plain <img>, no referrer sent.
              <img src={connection.profilePictureUrl} alt="" referrerPolicy="no-referrer" className="size-11 shrink-0 rounded-full border border-line object-cover" />
            ) : (
              <span aria-hidden="true" className="flex size-11 shrink-0 items-center justify-center rounded-full border border-line bg-surface-2 font-display text-base font-bold text-text">
                {initial}
              </span>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2.5">
                <span data-testid="instagram-username" className="text-[15px] font-medium break-all text-text">
                  @{connection.username}
                </span>
                {active ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-success/20 bg-success-bg px-2.5 py-0.5 text-xs font-medium text-success">
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
                    Connected
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-warning/25 bg-warning-bg px-2.5 py-0.5 text-xs font-medium text-warning">
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                    Needs reconnecting
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[13px] text-muted">{connection.accountType === "BUSINESS" ? "Business account" : "Creator account"}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2.5">
            {!active && (
              <PlainLinkButton href={CONNECT_HREF} data-testid="instagram-reconnect-button" arrow={false}>
                Reconnect
              </PlainLinkButton>
            )}
            <Button type="button" variant="secondary" size="sm" onClick={() => void disconnect()} disabled={busy} data-testid="instagram-disconnect">
              {busy ? "Disconnecting…" : "Disconnect"}
            </Button>
          </div>
          {!active && <Note tone="warning" className="w-full">{INSTAGRAM_MESSAGES.needsReconnect} Your scheduled posts are paused, nothing is lost.</Note>}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="max-w-md text-sm leading-relaxed text-muted">Not connected. Connect an Instagram Creator or Business account to publish your reels. Nothing is posted without your approval.</p>
          <PlainLinkButton href={CONNECT_HREF} variant="secondary" arrow={false} data-testid="instagram-connect-button">
            Connect Instagram
          </PlainLinkButton>
        </div>
      )}
    </SettingsCard>
  );
}
