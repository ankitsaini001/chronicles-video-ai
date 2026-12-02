# F34 — Admin: invite list, users and API costs

| | |
|---|---|
| **Status** | 🧪 Testing |
| **Phase** | A6 · Settings, admin and launch |
| **Depends on** | F33 |
| **Design** | Stitch "ByteReel — Admin" (project 12598835654714979579): `docs/design/stitch/admin-invite-list.html`, `admin-users.html` (approved screenshots `runs/f34-design/invite-list.png`, `users.png`). The API costs tab has no Stitch file: built in the same style |
| **Data (MongoDB / storage)** | `user` (role, status), `allowlist`, `deletionRequests`, `providerUsage` (read only), `renders` (read only), `jobs`, `posts`, `session`, `auditLogs`. No new field, no new index |
| **API endpoints** (docs/API.md) | I1–I6 + new read-only I13–I15 (API costs), API.md §14.9 |

## Goal
Manage the invite list and users from a screen instead of commands, and see what every paid API costs, separately per service, so the founder knows the real cost per user and per video before deciding to open sign-up to everyone.

## What you will see
`/admin` (admins only, an **Admin** link in the top bar only for them) with three tabs: **Invite list**, **Users**, **API costs**.

## In scope
- **Invite list (I1–I3):** add an email with an optional note, search by email prefix, each row shows Signed up / Not yet, Remove (stops future sign-ups only; an existing account is not touched).
- **Users (I4–I6):** list with name, email, status, joined, last login, projects, videos this month, cost this month (₹), Instagram username; search + status filter; 50 per page with "Load more". A detail panel: today's usage, failed logins / lock, last 10 jobs.
  - **Suspend** (reason required), ONE transaction: `status = suspended`, all sessions deleted, active jobs asked to stop, `scheduled`/`publish_failed` posts → `approval_invalidated` (waiting publish jobs cancelled). Never your own account.
  - **Reactivate:** `active` again, login lock cleared.
  - **Restore** a `deleting` account before its `eraseAfter` (30-day grace period; DATABASE.md §6.7): the same transaction as `npm run db -- restore-account`; after `eraseAfter` → refused. The panel shows "N days left to restore".
- **API costs (read only):**
  - A summary for a period (Today, This month, Last 30 days, a chosen month), one card per service: **Gemini** (calls, failed calls, tokens, split by storyboard / changes / brainstorm / caption), **ElevenLabs** (calls, characters), **Meta / Instagram** (call count only, free), **Video rendering** (₹0 while it runs on our own server).
  - Two amounts everywhere: **Paid now** (what we actually pay: the stored `estCostInr`, ₹0 on free plans) and **On paid plans** (the same usage priced with the paid-tier price list, calculated when read from the stored tokens/characters, so it works for past calls too; no database change).
  - **Cost per user:** videos made, Gemini ₹, voice ₹, total, average ₹ per video.
  - **Call log, separate per service** (Gemini / ElevenLabs / Meta switch): time, user, purpose, model, tokens or characters, result, ₹; "Load more". Never what the creator typed.
  - **Price list:** one file in the code with the official paid prices (looked up at the build, founder OKs the numbers before use) and a fixed USD → INR rate.
- **Admin-only access** everywhere: page and `/api/v1/admin/*`.
- **First admin:** `npm run db -- make-admin <email> [--apply]` (dry run by default; audit `user.made_admin`, `via: ops_cli`).
- **Suspended user at log in:** "Your account is suspended. Contact us at <email>."

## Not in this feature
- Password-reset link button (F35, I7).
- Failed / stuck jobs list + retry, spend ceilings that pause video making, editing limits and settings (F36).
- Changing another user's role (V1 has one admin).
- CSV export of costs.

## Founder decisions (2026-12-02)
1. First admin by the `make-admin` command, run once by the founder on the real database.
2. A non-admin opening `/admin` gets the normal "Page not found" (nobody learns the page exists); the API answers `403 FORBIDDEN` `admin_only` (API.md §14.9).
3. The audit log records every admin **change** (invite added/removed, suspend, reactivate, restore, make-admin), not page views.
4. Suspended users get their own log-in message (above).
5. Out of scope as listed under "Not in this feature".
6. **API costs tab added to F34** (founder 2026-12-02: "I also need a log of API costs … separate logs … I might plan to change the login system where users can directly create their account"). Read only; ceilings stay in F36.
7. **Design fixes** (founder, on the Stitch screens): eyebrow "ADMIN" only; no "SYSTEM v2.4", "ACCESS CONTROL", "ACTIVE POOL"; tabs under the heading; "was added to the invite list"; search by email only on invites; "on paid plans" not "tier"; the Users table scrolls sideways instead of cutting columns; the app's normal shell; India time everywhere.

## Price list (needs the founder's OK before the numbers are used for decisions)
One file: `packages/db/src/price-list.ts` (sources and the date checked are in its comments). Checked on 2 December 2026:

| Service | Model / plan | Paid price | Source |
|---|---|---|---|
| Gemini (storyboard, changes, captions by default) | `gemini-3.6-flash` | $0.75 per 1M input tokens, $3.75 per 1M output tokens (thinking included) **until 31 Dec 2026**; **$1.50 / $7.50 from 1 Jan 2027** | ai.google.dev/gemini-api/docs/pricing (→ aistudio.google.com/docs/pricing), "Standard" paid tier |
| Gemini (pipeline baseline) | `gemini-3.8-flash` | same as 3.6 Flash (and the same change on 1 Jan 2027) | same |
| Gemini (brainstorm) | `gemini-3.1-flash-lite` | $0.25 per 1M input, $1.50 per 1M output | same |
| ElevenLabs (narration) | **Starter** plan, `eleven_multilingual_v2` | $6 / month for 30,000 credits, 1 credit per character → **$0.20 per 1,000 characters** | elevenlabs.io/pricing (plan card + FAQ). For comparison elevenlabs.io/pricing/api lists Multilingual v2 at $0.08 per 1K characters; we use the higher plan rate |
| Meta / Instagram API | — | free | — |
| Video rendering | our own server | ₹0 | — |
| USD → INR | fixed | **₹92.05** (FBIL reference rate 1 Dec 2026: 92.0456) | FBIL rate via the MSEI archive |

- Why **Starter**: PRD §14 names "ElevenLabs Starter (~$6/month) for commercial rights"; ARCHITECTURE §25.3 says "Starter/Creator". Creator ($22 / 121k credits ≈ $0.18 per 1,000) would be slightly cheaper per character.
- Each call is priced with the price **of the day it was made** (UTC), so calls from 1 Jan 2027 cost twice as much on Gemini Flash as December's.
- A model that is not in the list (e.g. the e2e stand-in `gemini-e2e`) shows "price unknown", never ₹0. A call with no tokens/characters costs ₹0.

## Built choices (2026-12-02)
- **`/admin` has its own route group** `app/(admin)`: its layout gives everyone but an admin the normal 404 (the (app) group would redirect a signed-out visitor to /login). The shell (top bar, banner) is shared as `components/app/AppShell.tsx`, a little wider on /admin. The page title "Admin" is only set for admins, so the 404 page doesn't name it.
- **The admin check** sits in the shared API pipeline (`admin: true`), right after the session and before the rate limit (one counter `admin`, 120 per minute per admin).
- **No email in the invite audit entries:** an audit entry outlives the invite, and the account erase only anonymizes entries that point to the user, so `allowlist.added` / `allowlist.removed` keep the entry id only.
- **Suspend** marks the posts `approval_invalidated` with a new reason `account_suspended` (the Publish page says "Needs approval: your account was paused") and leaves the project on its step (like Disconnect Instagram). Already suspended → unchanged. A deleting account can't be suspended (restore it instead).
- **Last 10 jobs** are metadata only (type, state, project title, times, error code): no job messages, no plan text.
- **The suspension reason** is not a new field: the panel reads it from the latest `user.suspended` audit entry.
- **Costs:** read time only, grouped by owner, service, operation, model and day in MongoDB (so each day gets its own price); "videos made" = renders that became ready in the period (caption-fix videos count too). Rows of erased accounts are one "Deleted user" row. The cost-per-user table shows at most 200 rows.
- **Meta calls:** nothing writes Meta calls to `providerUsage` yet, so the Meta card shows 0 until they are logged (they are free).
- **No new index:** the cost views use `providerUsage` `at`, `provider_at` and `ownerId_at`; the users list, the last 10 jobs (no `jobs.ownerId` index: a scan, read for one user at a time) and the audit read are small admin-only reads.
- **No new dependency.**

## Steps
1. ✅ Design (Stitch): Invite list tab, Users tab, user detail panel, Suspend and Restore dialogs, API costs tab (summary, cost per user, call log), the Admin link in the top bar. Founder approved (Invite list and Users; API costs built in the same style).
2. ✅ Server: admin check, I1–I6 (each change in one transaction with its audit entry), API-cost endpoints I13–I15 + price list, `make-admin`, the suspended log-in message; unit tests (`tests/admin.test.ts`).
3. ✅ Screens: `/admin` with the three tabs, the panel, the dialogs, the top-bar link.
4. ✅ Tests: `tools/e2e/f34-admin.ts` on `bytereel_test` (stand-ins, private Inngest): 74/74; F33 73/73, F28 43/43, F11 all passed again (the top bar changed).
5. ✅ Docs: API.md (§3.2, §10.3, §12, §13, §14.9 as built + I13–I15), openapi.yaml, DATABASE.md (§4.1, §4.5, §4.15, §4.16, §4.22 reason, §4.25, §6.7, §7.2 row 16), ARCHITECTURE §24.3, this file, the tracker. Then code review and fixes.
6. Founder test.

## How we test it (done when all are ticked)
- [x] A non-admin can't open /admin (e2e: 404 page for a creator and a signed-out visitor, 403 admin_only from the API)
- [x] Added email can sign up (e2e; a removed one can't)
- [x] Suspend logs the user out and their scheduled post needs approval again (e2e: also not published at its time; refused while publishing; never yourself)
- [x] Restore works within 30 days and is refused after (e2e)
- [x] API cost totals per service and per user match the recorded calls (e2e: seeded rows in June 2026, a deleted user's row and a model with no price included)
- [ ] Code review passed (code-reviewer agent)
- [ ] Founder OK of the price list numbers (table above)
- [ ] Founder tested it and said OK

## Founder test (about 10 minutes, no AI cost)
1. Make yourself admin: `npm run db -- make-admin <your email>` (shows the plan), then the same with `--apply`. Reload the app: **Admin** appears in the top bar.
2. Log in with a **test account** in another browser and open `/admin`: "This page could not be found".
3. **Invite list:** add a test email with a note → "… was added to the invite list"; search by its first letters; sign up with it in a private window → the row says Signed up. Add another, Remove it → signing up with it says private beta.
4. **Users:** click the test account → the panel. **Suspend account**, type a reason → the test browser is logged out; logging in says "Your account is suspended. Contact us at …". **Reactivate account** → it can log in again.
5. With the test account: Settings → Delete account. In **Users** it shows Deleting and "30 days left to restore" → **Restore account** → it can log in again.
6. **API costs:** This month / Last 30 days / a month: the Gemini and ElevenLabs cards, the cost per user and the call log (Gemini | ElevenLabs | Meta). Check the price list table above and say OK (or give new numbers).

## Progress log
| Date | What happened |
|---|---|
| 2026-12-02 | Plan approved by the founder ("start"), API costs tab added on request |
| 2026-12-02 | Built: server (admin check, I1–I6, I13–I15 + price list, make-admin, suspended message; unit 1,438), screens (`/admin` three tabs, panel, Suspend / Restore dialogs, Admin link), e2e `tools/e2e/f34-admin.ts` 74/74 (F33 73/73, F28 43/43, F11 all passed), docs. Status Testing; waiting for code review, the price list OK and the founder's test |
