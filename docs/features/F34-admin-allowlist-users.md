# F34 — Admin: invite list, users and API costs

| | |
|---|---|
| **Status** | 🧪 Testing |
| **Phase** | A6 · Settings, admin and launch |
| **Depends on** | F33 |
| **Design** | Stitch "ByteReel — Admin" (project 12598835654714979579): `docs/design/stitch/admin-invite-list.html`, `admin-users.html` (approved screenshots `runs/f34-design/invite-list.png`, `users.png`). The API costs tab has no Stitch file: built in the same style |
| **Data (MongoDB / storage)** | `user` (role, status), `allowlist`, `deletionRequests`, `providerUsage` (read only), `renders` (read only), `jobs`, `posts`, `session`, `auditLogs`. No new field, no new index |
| **API endpoints** (docs/API.md) | I1–I6 + new read-only I13–I15 (API costs) + new I16 (change a role, admins only), API.md §14.9 |

## Goal
Manage the invite list and users from a screen instead of commands, and see what every paid API costs, separately per service, so the founder knows the real cost per user and per video before deciding to open sign-up to everyone.

## What you will see
`/admin` (staff only: managers and admins, an **Admin** link in the top bar only for them) with three tabs: **Invite list**, **Users**, **API costs**. Admins also get a **Role** control in the user panel.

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
- **Roles (founder 2026-12-02):** `creator` | `manager` | `admin`. Manager is ONE fixed role (no per-person ticks):

  | | Creator | Manager | Admin |
  |---|---|---|---|
  | Normal app | ✓ | ✓ | ✓ |
  | Admin link in the top bar + open /admin | — | ✓ | ✓ |
  | Invite list add / remove (I1–I3) | — | ✓ | ✓ |
  | Users tab + detail (I4, I5) | — | ✓ | ✓ |
  | Suspend / reactivate / restore, only CREATOR accounts (I6) | — | ✓ | ✓ |
  | API costs (I13–I15) | — | ✓ | ✓ |
  | Change someone's role (I16) | — | — | ✓ |

  - **Role control** (admins only) in the user panel: Creator / Manager / Admin + a confirm dialog ("Make Riya (riya@…) a Manager? Managers can use the invite list, see users and API costs, and suspend or restore creator accounts. They can't change roles."). Disabled on your own row. Only an `active` account can be made a manager or admin; anyone can be made a creator.
  - An admin or manager account can't be suspended (or reactivated / restored) by anyone: "Change their role to Creator first."
  - A role change counts from the user's next click (roles are read on every request), no logout. One transaction with the audit entry `user.role_changed` `{ from, to }` (no email); the same role again changes nothing.
  - "Admin" and "Manager" badges next to the name in the Users table.
- **Staff-only access** everywhere: page and `/api/v1/admin/*` (I16 admins only).
- **First admin:** `npm run db -- make-admin <email> [--apply]` (dry run by default; audit `user.made_admin`, `via: ops_cli`).
- **Suspended user at log in:** "Your account is suspended. Contact us at <email>."

## Not in this feature
- Password-reset link button (F35, I7).
- Failed / stuck jobs list + retry, spend ceilings that pause video making, editing limits and settings (F36).
- Per-person permission ticks for managers (one fixed Manager role).
- CSV export of costs.

## Founder decisions (2026-12-02)
1. First admin by the `make-admin` command, run once by the founder on the real database.
2. A non-admin opening `/admin` gets the normal "Page not found" (nobody learns the page exists); the API answers `403 FORBIDDEN` `admin_only` (API.md §14.9).
3. The audit log records every admin **change** (invite added/removed, suspend, reactivate, restore, make-admin), not page views.
4. Suspended users get their own log-in message (above).
5. Out of scope as listed under "Not in this feature".
6. **API costs tab added to F34** (founder 2026-12-02: "I also need a log of API costs … separate logs … I might plan to change the login system where users can directly create their account"). Read only; ceilings stay in F36.
7. **Design fixes** (founder, on the Stitch screens): eyebrow "ADMIN" only; no "SYSTEM v2.4", "ACCESS CONTROL", "ACTIVE POOL"; tabs under the heading; "was added to the invite list"; search by email only on invites; "on paid plans" not "tier"; the Users table scrolls sideways instead of cutting columns; the app's normal shell; India time everywhere.
8. **(2026-12-02) A third role, Manager, and role changes from the page** (table above): managers get everything on /admin except changing roles; only admins change roles (I16), never their own; only an active account can be promoted; staff accounts can't be suspended ("Change their role to Creator first."); a change counts from the next request, no logout; one transaction with the audit `user.role_changed`. No new Stitch screen: the approved user panel and the Suspend dialog pattern are reused. Heading and eyebrow stay "Admin" for both roles. `make-admin` stays as it is (first admin, emergency).
9. **(2026-12-02) Future admin features (F35 reset link, F36 jobs / spend / limits) are admin-only by default**; the founder decides per feature whether managers get them too.

## Price list (founder OK 2026-12-02)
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

### Round 2 choices (2026-12-02: Manager role + review fixes)
- **Names:** `packages/db/src/roles.ts` (`creator` | `manager` | `admin`, "staff" = manager or admin; a missing or unknown stored value reads as creator). Each admin route says `access: "staff"` (I1–I6, I13–I15) or `access: "admin"` (I16) in the shared pipeline; the page uses `requireStaffOrNotFound`. A unit test reads every route file under `app/api/v1/admin` and fails if one has no `access`.
- **Error codes:** not allowed → `403 FORBIDDEN` `admin_only` ("You don't have access to this page." for a creator, "Only an admin can do this." for a manager on I16), before the rate limit counts. I16: your own role → `409 INVALID_STATE` `self`; promoting a non-active account → `409` `not_active`; changed meanwhile → `409` `changed`; bad body `400`; unknown user `404`. I6 on a staff account → `409` `staff`.
- **Staff in suspended / deleting states (rule 4):** I6 only ever changes **creator** accounts, for every change (suspend, reactivate, restore) and whoever asks. A staff account can only be suspended or deleting if it got there outside I6 (the database by hand, or its own Settings → Delete account): an admin then makes it a creator (I16 allows that in any status), restores or reactivates it, and promotes it again if wanted. Managers can't do that path (they can't change roles): the panel tells them "Only an admin can change roles."
- **Keeping an admin:** nobody can change their own role, and the last active admin can't delete their account (Settings → Delete account: `409 last_admin` "You're the only admin. Make someone else an admin first.", shown in the dialog; the ops `delete-account` prints a warning and goes on). Two admins demoting each other, or closing their accounts, at the same moment is an accepted risk (founder's simple-and-safe rule). If no admin is left anyway, the way back is `npm run db -- restore-account <email>` (within the 30 days) or `npm run db -- make-admin <email>`.
- **Race with a promotion:** the suspend transaction reads the role again and its write needs a non-staff role; I16 writes the same user, so one of the two retries and sees the other's result.
- **Review fixes:** S1 (each list drops an answer that is no longer the latest; Load more continues the list it belongs to and is dropped if the search / service / period changed), S3 (`perVideo` carries `unpricedCalls`; the page shows "+ N calls: price unknown"), N2 (restore via admin clears the login lock; a "changed meanwhile" restore is `409 changed`, never a 500), N3 (`truncated` → "Top 200 users"), N4 (focus on the result message after a change), N5 (long reasons wrap), N6 ("suspended" everywhere, the Publish page says "Needs approval: your account was suspended"). S2 and N1 skipped by the founder (model names match; indexes wait for real users).
- **Dialog focus (found by the new browser e2e):** React's `autoFocus` ran before `showModal()`, so the dialog focused Cancel; and Cancel / Esc focused the opener while the page behind the modal was still inert. Now the dialog focuses its `data-autofocus` element after opening, and the opener gets the focus back once the dialog has closed.

### Round 2 review follow-ups (2026-12-02; no MUST items)
- **SHOULD 1, last admin:** the guard above, checked inside B3's transaction (`isLastActiveAdmin` in packages/db/src/account.ts; `allowLastAdmin` only for the ops command).
- **SHOULD 2:** the API costs tab has two problem lines, one for the summary / cost per user (with **Try again**, which loads the current period again) and one in the call log card; each is cleared only by its own next answer.
- **NICE 1:** the restore's "changed meanwhile" error is `AccountStateChangedError` (exported from account.ts), mapped with `instanceof`; the CLI output is unchanged.
- **NICE 2:** the same dialog-focus fix in Settings → Delete account (focus in the password field, back to the button after Esc / "Keep my account") and in the My videos Rename / Archive dialogs (back to the card's menu button once the dialog has closed; checked once in the browser, the F21 e2e is HTTP only).
- **NICE 3:** one definition of "staff": `isStaffRole` in roles.ts, used by the API pipeline and, through the new client-safe subpath `@bytereel/db/roles`, by the Users panel (the main `@bytereel/db` entry would pull the MongoDB driver into the page bundle). The unused `isUserRole` is gone.

## Steps
1. ✅ Design (Stitch): Invite list tab, Users tab, user detail panel, Suspend and Restore dialogs, API costs tab (summary, cost per user, call log), the Admin link in the top bar. Founder approved (Invite list and Users; API costs built in the same style).
2. ✅ Server: admin check, I1–I6 (each change in one transaction with its audit entry), API-cost endpoints I13–I15 + price list, `make-admin`, the suspended log-in message; unit tests (`tests/admin.test.ts`).
3. ✅ Screens: `/admin` with the three tabs, the panel, the dialogs, the top-bar link.
4. ✅ Tests: `tools/e2e/f34-admin.ts` on `bytereel_test` (stand-ins, private Inngest): 74/74; F33 73/73, F28 43/43, F11 all passed again (the top bar changed).
5. ✅ Docs: API.md (§3.2, §10.3, §12, §13, §14.9 as built + I13–I15), openapi.yaml, DATABASE.md (§4.1, §4.5, §4.15, §4.16, §4.22 reason, §4.25, §6.7, §7.2 row 16), ARCHITECTURE §24.3, this file, the tracker. Then code review and fixes.
6. ✅ Round 2 server: roles.ts, `access: "staff" | "admin"` in the pipeline, staff on /admin, I16 `PUT /api/v1/admin/users/{userId}/role`, I6 only on creator accounts, review fixes N2, S3, N3; unit tests `tests/admin-roles.test.ts`.
7. ✅ Round 2 screens: badges, the Role control + confirm dialog (admins only), the staff note instead of Suspend, S1, N4, N5, N6; the dialog focus fix.
8. ✅ Round 2 tests: `tools/e2e/f34-admin.ts` 104/104 (now also in Remotion's headless Chrome for the Role control, the dialogs' focus and the S1 race); F33 73/73, F28 43/43, F11 all passed.
9. ✅ Round 2 docs: API.md (§3.1 roles, §4.2 FORBIDDEN, §10.3, §12 with I16 = 63 operations, §13, §14.9 roles / access / I6 / I13 / I14 / I16), openapi.yaml (UserRole, I16, UpdateUserRoleRequest, perVideo, truncated), DATABASE.md §4.1 and §4.16, ARCHITECTURE §24.3, this file, the tracker.
10. ✅ Code review of round 2 (no MUST items) and its follow-ups: the last-admin guard, the cost tab's two problem lines with Try again, `AccountStateChangedError`, the dialog focus in Settings and My videos, one `isStaffRole`.
11. Founder test.

## How we test it (done when all are ticked)
- [x] A non-admin can't open /admin (e2e: 404 page for a creator and a signed-out visitor, 403 admin_only from the API)
- [x] Added email can sign up (e2e; a removed one can't)
- [x] Suspend logs the user out and their scheduled post needs approval again (e2e: also not published at its time; refused while publishing; never yourself)
- [x] Restore works within 30 days and is refused after (e2e)
- [x] API cost totals per service and per user match the recorded calls (e2e: seeded rows in June 2026, a deleted user's row and a model with no price included)
- [x] Code review passed (code-reviewer agent; round 1 had no MUST items, its S1, S3, N2–N6 are fixed in round 2)
- [x] Founder OK of the price list numbers (table above; 2026-12-02 "ok for price list")
- [x] An admin makes a creator a manager; the manager's next request opens /admin (same session) and can use the invite list, users, suspend / reactivate / restore of a creator, and the API costs (e2e)
- [x] A manager gets 403 on I16 and sees no Role control; nobody can suspend a manager or an admin (e2e, API and the page)
- [x] The admin demotes the manager → on the next load /admin is the 404 page and the API 403, still logged in (e2e)
- [x] Your own role is refused; promoting a suspended account is refused; the same role again writes nothing (e2e + unit)
- [x] The Role dialog: modal, focus on its button, Tab stays inside, Esc closes it and focus goes back; after a change focus is on the result (e2e in the browser)
- [x] A slow, no-longer-latest answer is dropped (S1; e2e in the browser on the call log)
- [x] Code review of round 2 passed (code-reviewer agent; no MUST items, follow-ups done)
- [x] The last active admin can't delete their account (B3 409 last_admin, shown in the dialog; the ops dry run warns); with a second active admin it's allowed (e2e + unit)
- [ ] Founder tested it and said OK

## Founder test (about 10 minutes, no AI cost)
1. Make yourself admin: `npm run db -- make-admin <your email>` (shows the plan), then the same with `--apply`. Reload the app: **Admin** appears in the top bar.
2. Log in with a **test account** in another browser and open `/admin`: "This page could not be found".
3. **Invite list:** add a test email with a note → "… was added to the invite list"; search by its first letters; sign up with it in a private window → the row says Signed up. Add another, Remove it → signing up with it says private beta.
4. **Users:** click the test account → the panel. **Suspend account**, type a reason → the test browser is logged out; logging in says "Your account is suspended. Contact us at …". **Reactivate account** → it can log in again.
5. With the test account: Settings → Delete account. In **Users** it shows Deleting and "30 days left to restore" → **Restore account** → it can log in again.
6. **API costs:** This month / Last 30 days / a month: the Gemini and ElevenLabs cards, the cost per user and the call log (Gemini | ElevenLabs | Meta).
7. **Roles:** in **Users**, click the test account → **Role** → Manager → **Change role** → the dialog says what managers can do → **Make Manager**. The table shows a **Manager** badge. In the test browser, reload any page: the **Admin** link appears and /admin opens (no new log in). Your own row: the Role control is greyed out ("You can't change your own role.").
8. **As the manager** (the test browser): the invite list, Users and API costs work; there is no Role control; open your own (admin) account in Users → no Suspend button, "Change their role to Creator first."
9. **Back to Creator:** set the test account's role to Creator. In the test browser, reload: no Admin link, and /admin says "This page could not be found". It stays logged in.

## Progress log
| Date | What happened |
|---|---|
| 2026-12-02 | Plan approved by the founder ("start"), API costs tab added on request |
| 2026-12-02 | Built: server (admin check, I1–I6, I13–I15 + price list, make-admin, suspended message; unit 1,438), screens (`/admin` three tabs, panel, Suspend / Restore dialogs, Admin link), e2e `tools/e2e/f34-admin.ts` 74/74 (F33 73/73, F28 43/43, F11 all passed), docs. Status Testing; waiting for code review, the price list OK and the founder's test |
| 2026-12-02 | Code review of round 1: no MUST items; S1, S3, N2–N6 to fix; S2 not needed (the real `providerUsage` model names match the price list, checked read-only), N1 (indexes) deferred until real users |
| 2026-12-02 | Founder OK of the price list ("ok for price list"); numbers in `packages/db/src/price-list.ts` unchanged |
| 2026-12-02 | Founder approved round 2 ("start"): the Manager role and role changes from the page (decisions 8–9) + the review fixes |
| 2026-12-02 | Round 2 built: roles.ts, `access: "staff" \| "admin"`, I16 with its audit, I6 only on creator accounts, badges, the Role control and dialog, the review fixes, the dialog focus fix (found by the new browser e2e); unit 1,461, e2e F34 104/104, F33 73/73, F28 43/43, F11 all passed; docs. Status stays Testing; waiting for the code review of round 2 and the founder's test |
| 2026-12-02 | Code review of round 2: no MUST items. Follow-ups built: the last active admin can't delete their account (409 last_admin, dialog message, ops warning), the cost tab's separate problem lines + Try again, `AccountStateChangedError`, dialog focus in Settings → Delete account and My videos Rename / Archive, one `isStaffRole` (`@bytereel/db/roles`). The F21 e2e's field list caught up with F23's additive `activeJobState` / `videoFromOlderVersion`. Unit 1,466; e2e F34 110/110, F33 73/73, F28 43/43, F21 73/73, F11 all passed. Waiting for the founder's test |
