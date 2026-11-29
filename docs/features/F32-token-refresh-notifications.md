# F32 — Instagram token refresh + notifications bell

| | |
|---|---|
| **Status** | 🧪 Testing (built with the stand-in Instagram 2026-11-28; waiting for code review and the founder's test) |
| **Phase** | A5 · Instagram publishing |
| **Depends on** | F31 |
| **Design** | Stitch: ByteReel — My videos (Notifications Open), My videos (Reconnect Banner) (`docs/design/stitch/notifications-panel.html`, `reconnect-banner.html`; screenshots `runs/f32-design/`). Approved extras: empty state "No notifications yet.", full-width panel on phones |
| **Data (MongoDB / storage)** | `notifications` (new kinds, read by the bell, 30-day TTL index), `instagramConnections` (token renewed; `expired`), `auditLogs` |
| **API endpoints** (docs/API.md) | B5, B6 (B1 unread count; G2 `returnTo=page:`) |

## Goal
Keep Instagram connected automatically; tell you in-app when something needs attention.

## What you will see
Bell icon with notifications. A "Instagram needs reconnecting" banner on every page when the connection stops working.

## In scope
- Daily token refresh
- Reconnect alert, scheduled posts paused (never lost)
- Notifications: storyboard ready, video ready, post published/failed

## Not in this feature
- Toasts (founder: no toasts in V1)
- Email notifications (decision D3)
- Polling the bell (it updates on every page load and when it is opened)

## Decisions (founder, 2026-11-28; plan and design approved)
1. **Renewal:** a **daily Inngest cron** renews every `active` connection whose token has < 10 days left and is > 24 h old (`GET graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token`, token in the address as Meta documents, never logged), stored encrypted (same AES-256-GCM + AAD), new end from `expires_in`, `lastRefreshedAt`. **Plus** the publish job renews the approved connection's token first if it has < 10 days left. ONE shared function, safe when two callers race (conditional write on the old ciphertext; the loser re-reads).
2. **Failures:** Meta says invalid / expired (code 190, OAuthException) or the token is past its end → connection `expired`, ONE `instagram_reconnect` notification (not repeated daily), audit. Temporary errors (5xx, 429, timeouts, network) → nothing changes, try again the next day. Scheduled posts are **not** invalidated ("paused, nothing lost"): at the time → the F30/F31 `INSTAGRAM_TOKEN_EXPIRED`; reconnecting the SAME account keeps the approval, Try again posts. Reconnecting sets the connection active and clears the banner. F31's H2 rule (token valid at scheduledAt + 1 h) stays.
3. **Notifications:** `storyboard_ready`, `storyboard_failed`, `video_ready`, `video_failed` (written in the job's own ending transaction) + the existing `post_published`, `post_failed` (incl. missed), `approval_invalidated`, and `instagram_reconnect`. Plain titles and messages; each links to its project (`post_published` to the reel).
4. **Bell:** updates on every page load (B1 unread count) and when opened (B5). No polling. Clicking an item marks it read (B6 ids) and opens it; "Mark all as read" (B6 all).
5. **Retention 30 days:** TTL index on `notifications.createdAt` in the F32 index list — **the founder applies it**.
6. **No toasts in V1.**

**Built choices** (not in the decisions; please confirm in the test):
- **Which job endings notify:** plan and video jobs on success AND failure; a storyboard change (revise) and a caption fix (re-render) **only when they fail** (their success shows on the page the creator asked from); a cancel never. A video job that ends "the storyboard needs a change" is a `video_failed` with its own words. `storyboard_failed` / `video_failed` replace the never-written `needs_input` / `generate_failed` of the first design.
- **Cron time:** 10:30 AM India time (`TZ=Asia/Kolkata 30 10 * * *`), when the founder's computer is usually on; on the server any time works. The same function also runs on the event `instagram.tokens.refresh.requested` (tests; "Send event" in the Inngest Dev Server).
- **B5 additions (additive):** `unreadCount` on the page (the bell refreshes its dot when opened) and per item `icon` (the design's chip) and `link`.
- **Banner's way back:** G2 accepts `returnTo=page:<path>` for `/dashboard`, `/projects/new` and the user's own project pages, so "Reconnect Instagram" comes back to the same page. A failed connect shows its plain reason inside the banner (not on Step 4, which shows its own).
- **B1:** an `active` connection whose token end has passed already reads `expired` (the banner doesn't wait for the daily job).
- **Reconnecting** marks the unread `instagram_reconnect` notifications read.
- **Any other refusal** from Meta's refresh (not code 190 / 102, not temporary; any other OAuthException included, see the code review) changes nothing (logged), tried again the next day. Token keys missing or a token that can't be decrypted also change nothing (that's our setup, not the creator's connection).
- **B6** has its own 30/min counter (`notifications-read`), no Idempotency-Key (repeating it is harmless).

**Code review fixes (2026-11-29; no MUST):**
- **SHOULD 1:** only Meta code **190** (any subcode) and **102** mean a dead token. Other `OAuthException` codes (100 bad parameter, 10 / 200–299 permissions, 368 temporary block, …) change nothing and are tried again the next day; a token past its end is still caught by its date.
- **SHOULD 2:** one status everywhere (`effectiveConnectionStatus` in `packages/db/src/instagram-connections.ts`): B1, G1, the Step 4 card and the caption suggestions read an active connection past its end as `expired`, so the banner and the card never disagree (the card shows "Instagram needs reconnecting", no Publish/Schedule form).
- **NICE 3:** the daily run takes at most 900 connections (Inngest's 1,000 steps per run); the rest the next day.
- **NICE 4:** G4 Disconnect marks the `instagram_reconnect` notifications read in its transaction.
- **NICE 5:** e2e on real MongoDB: two renewals from the same starting document → the first saves, the second writes nothing; a renewal or expiry started before a reconnect changes nothing.

**How it works (as built):** API.md B5/B6 "As built (F32)", ARCHITECTURE §17.6 and §19 (+ §13.1 `refresh-instagram-tokens`, `publish-post`), DATABASE.md 4.21 and 4.24 "As built (F32)".

## Steps
- [x] 1. Server: B5, B6, the new notifications at the job endings, the shared renewal function + daily cron + renewal in the publish job, expiry → expired + notification, G2 `page:`, TTL index in the list; unit tests
- [x] 2. Screens: the bell panel (mark read, mark all, show older, empty/error states), the reconnect banner in the app shell
- [x] 3. Tests with the stand-in Instagram (refresh ok / 190 / 500) and a private Inngest: `tools/e2e/f32-notifications.ts`; F30, F31, F28 e2e again
- [x] 4. Docs: API.md, openapi.yaml, DATABASE.md, ARCHITECTURE.md, this file, the tracker
- [x] 5. Code review + fixes *(2026-11-29: no MUST; SHOULD 1–2 and NICE 3–5 fixed)*
- [ ] 6. Founder test (apply the F32 index; see below)

## How we test it (done when all are ticked)
- [ ] Notifications appear and can be marked read *(passes with the stand-ins: every type appears in the bell; click and Mark all as read)*
- [ ] Expired token shows a Reconnect message *(passes with the stand-in: banner on every page, one notification; reconnecting the same account clears it and Try again posts)*
- [ ] Code review passed (code-reviewer agent)
- [ ] Founder tested it and said OK

**Founder test:**
1. Apply the index once: `npm run db -- indexes --feature F32 --apply` (the 30-day clean-up of old notifications; until then nothing is deleted).
2. Restart `npm run dev` (the Inngest Dev Server picks up the new daily function "Renew Instagram tokens").
3. Make a storyboard: the bell shows a dot; open it → "Your storyboard is ready"; click it → it opens the project and the dot goes away. Try "Mark all as read".
4. Renewal (after F28's real connect): in the Inngest Dev Server (http://localhost:8288) → Functions → "Renew Instagram tokens" → Invoke. With a fresh token nothing happens (it renews only when fewer than 10 days are left). It also runs by itself every day at 10:30 AM while `npm run dev` is running.
5. The banner can be seen without waiting 60 days by asking me to mark a test connection expired on `bytereel_test`; never on the real database.

## Progress log
| Date | What happened |
|---|---|
| 2026-11-28 | Plan and design approved by the founder (decisions 1–6); building with the stand-in Instagram. Stitch screens downloaded to `docs/design/stitch/`. |
| 2026-11-28 | Step 1 (server, commit a38c99b): `packages/db/src/notifications.ts` (types, words, B5 list + cursor, B6), `packages/db/src/instagram-token-renewal.ts` (due rule, conditional save, expire + notification), job endings notify, `apps/web/lib/instagram/refresh-client.ts` + stand-in, `token-renewal.ts` (the one function), `renewal-server.ts`, Inngest `refresh-instagram-tokens`, publish job `renew-token` step, B5/B6 routes, B1 unread count, G2 `page:`, TTL index (F32). Unit tests `tests/notifications.test.ts`; fakes in older tests updated. |
| 2026-11-28 | Step 2 (screens, commit 64e5d06): `NotificationsBell.tsx` (panel per design), `ReconnectBanner.tsx` in the app layout, new icons. Checked in headless Chrome at 1280 px and 390 px (screenshots `runs/f32-work/*.png`). |
| 2026-11-29 | Step 3 (tests, commit 01c63f3): `tools/e2e/f32-notifications.ts` 40/40 (private Inngest running the real daily function by its event; stand-in refresh ok / 190 / 500); F30 71/71, F31 49/49, F28 43/43; full unit suite and `next build` pass. |
| 2026-11-29 | Step 4 docs (API.md, openapi.yaml, DATABASE.md, ARCHITECTURE.md, tracker). Next: code review, then the founder's test. |
| 2026-11-29 | Code review (no MUST) fixes: SHOULD 1 (dead = 190/102 only), SHOULD 2 (one connection status for B1/G1/Step 4), NICE 3 (900 per run), NICE 4 (Disconnect marks reconnect notifications read), NICE 5 (race cases on real MongoDB). Unit 1,349/1,349; F32 e2e 43/43, F30 71/71, F31 49/49, F28 43/43; typecheck and `next build` pass. Next: the founder's test. |
