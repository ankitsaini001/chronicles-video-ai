# F33 — Settings page

| | |
|---|---|
| **Status** | 🧪 Testing |
| **Phase** | A6 · Settings, admin and launch |
| **Depends on** | F32 |
| **Design** | Stitch "ByteReel — Settings (Corrected)" + "Settings (Delete Account Dialog)" (project 12598835654714979579): `docs/design/stitch/settings.html`, `settings-delete-dialog.html` |
| **Data (MongoDB / storage)** | `user` (name, defaults, status), `deletionRequests`, `deletionLog`; at the erase every owner-scoped collection and the R2 folder `users/<id>/`. No new index |
| **API endpoints** (docs/API.md) | B1, B2, B3, A5 |

## Goal
Defaults, usage, password change and account deletion.

## What you will see
The 'ByteReel — Settings' screen.

## In scope
- Name, default language/voice, timezone
- Today's usage
- Change password
- Delete account: 30-day soft delete (hidden + logged out now, Instagram disconnected now), then personal data and videos erased and one anonymous `deletionLog` entry written (DATABASE.md §6.7, founder decision 2026-11-13). The Settings screen tells the user about the 30 days
- **From the F30 code reviews (2026-11-26), B3 MUST:**
  - **Refuse while a post is being published.** Check `hasPostInFlight(db, { ownerId })` (`packages/db/src/post-approval.ts`) inside B3's transaction. While a post is `publishing` / `outcome_unknown`, answer 409 with a plain message ("A post is being published to Instagram right now. Please try again in a few minutes."), like G4 Disconnect does. Otherwise the running job could post after the account is gone.
  - **The user stops being `active` at once.** The publish job's approval re-check already requires `user.status === "active"` (`recheckPublishApproval`, reason `user_not_active`). B3 must set the status (soft-deleted, not `active`) in the same transaction, so no scheduled or retried post can publish afterwards.
  - Also cancel the user's open posts (`scheduled` / `publish_failed`) in the same transaction (`cancelOpenPosts` per project, or `invalidateOpenPosts`).

## Not in this feature
- The admin restore button (built in F34: `/admin` → Users → Restore; the ops command below still works). Changing the time zone (shown read-only).

## Founder decisions (2026-11-29)
1. The day-30 erase runs from the existing daily Inngest job (F32's, 10:30 IST), now shown as **"Daily maintenance"** (still ONE function, id unchanged). Capped at 50 erases per run (with at most 900 token renewals: under Inngest's 1,000 steps).
2. Restore before F34 with `npm run db -- restore-account <email> [--apply]` (since F34 also `/admin` → Users → Restore); for the founder's own real test `npm run db -- erase-account-now <email> [--apply]`. Both dry runs by default.
3. Time zone shown read-only as "India time (IST)". **Built choice:** B2 does NOT accept `timezone` (it is refused like any unknown field), so the usage resets and schedule times can never disagree with what the page says.
4. Language: only the English chip + "Hindi and Hinglish are coming soon." (both built from `ENABLED_LANGUAGES`).
5. Deletion wording as in the design.

## Built choices (2026-11-29)
- **B3 fingerprint without the password:** the Idempotency-Key fingerprint leaves the password out, so no hash of a password is ever stored. The page sends a new key per click.
- **B3 also** moves projects on their publish step back to `video_ready` (like H5) and cancels the waiting publish jobs (+ `job.cancelled`), so a restored account finds its videos ready to approve again.
- **Instagram:** the connection DOCUMENT is deleted right after B3 (not just the token); each daily run deletes any left for a pending deletion.
- **Login after deletion:** a new answer `ACCOUNT_CLOSED` ("This account was closed. To restore it within 30 days, contact the ByteReel team.") instead of the "paused" one; the page after deleting is the log in page with "Your account is closed.".
- **A5:** our handler counts 5 tries per 15 minutes per user, checks the body strictly and always sends `revokeOtherSessions: true`.
- **`returnTo=settings`** (Instagram connect) now comes back to `/settings` (it went to `/dashboard` before this page existed).
- **Voice ▶ samples** use the same server-side list as the ① Idea screen (the same data B4 returns; no extra request).
- **The erase** deletes R2 files BEFORE any MongoDB record; if R2 fails, nothing is erased and the next daily run tries again.

## Ops: restore or erase now
- Restore (the creator wrote "I deleted by mistake", within 30 days): `npm run db -- restore-account <email>` (shows the plan), then the same with `--apply`. The account is active again; cancelled posts stay cancelled; they connect Instagram again.
- A user emailed "please delete my account" (check it's really their email): `npm run db -- delete-account <email>` (shows the plan), then with `--apply`. Exactly what Settings → Delete account does, without their password; refused while one of their posts is being published. (Run it with `INNGEST_DEV=1` in front while `npm run inngest` runs, so the cancelled scheduled posts' waiting runs are stopped at once; without it they end by themselves when they wake.)
- Your own real test of the erase: delete a test account in Settings, then `npm run db -- erase-account-now <email> --apply`, then run the daily job now: Inngest Dev Server (http://localhost:8288) → Functions → **Daily maintenance** → Invoke, or Events → Send event, name `daily.maintenance.requested`, data `{}`.

## Steps
1. ✅ Server: B2, the Idea screen defaults, A5 forced revoke + limit, B3 with the safety rules, login refusal, the erase in the daily job, the two CLI commands; unit tests.
2. ✅ Screens: `/settings` (five cards), the delete dialog, the top-bar link, "Your account is closed" on the log in page.
3. ✅ Tests: `tools/e2e/f33-settings.ts` (stand-ins, `bytereel_test`, R2 only under two fresh test users' folders); F28, F30, F31, F32, F11 e2e again.
4. ✅ Docs: API.md (A5/B2/B3 as built, ACCOUNT_CLOSED, G2), openapi.yaml, DATABASE.md (§4.25, §4.26, §6.7, §7.2), ARCHITECTURE §13.1/§22, this file, the tracker.

## How we test it (done when all are ticked)
- [x] Defaults are used on the Idea screen (e2e)
- [x] Password change works (e2e: old fails, new works, other browser logged out, this one stays)
- [x] Delete removes your data from Atlas and R2 (e2e: erase by the daily job, deletionLog once, R2 folder of the test user)
- [ ] Code review passed (code-reviewer agent)
- [ ] Founder tested it and said OK

## Founder test (about 10 minutes, no AI cost)
1. Open Settings from the top bar. Change your name and voice, Save changes, open New video: the voice starts as you chose.
2. Change your password (log in on a second browser first: it gets logged out; this one stays in).
3. With a **test account** (not your real one): schedule nothing, open Settings → Delete account → type the password and DELETE → you land on the log in page with "Your account is closed."; logging in says the account was closed.
4. `npm run db -- restore-account <test email>` then with `--apply` → you can log in again.
5. Delete it again, `npm run db -- erase-account-now <test email> --apply`, run **Daily maintenance** in the Inngest Dev Server → in Atlas the test user, its projects and its allowlist entry are gone and one `deletionLog` entry exists.

## Progress log
| Date | What happened |
|---|---|
| 2026-11-29 | Founder approved the plan and the design (Stitch "Settings (Corrected)" + "Delete Account Dialog"). Step 1 (server) built: B2, B3 with the safety rules, ACCOUNT_CLOSED login refusal, A5 forced revoke + 5/15 min, the erase step in the daily job, `restore-account` / `erase-account-now` |
| 2026-11-29 | Steps 2–4: Settings screens and dialog, `tools/e2e/f33-settings.ts` (61/61), docs. Status Testing |
| 2026-11-29 | Code review (no MUST) fixes: SHOULD 1 a failing erase is recorded (`error` + audit `account.erase_failed`) and the daily run goes on; the R2 folder's own marker key is deleted with it; SHOULD 2 G3 never saves a connection for a user who isn't active (back to /login); NICE 4 clean-up before renewals; NICE 5 clean-up only for owners that still have a connection, oldest first; NICE 6 one redundant delete removed; NICE 7 API.md B3 example + `not_active`; NICE 8 real-MongoDB races in the e2e (B3 vs B3: 202 + 409; B3 vs Publish now: no reel; B3 vs a scheduled wake: no reel for a deleted account); NICE 9 dialog; ops `npm run db -- delete-account <email> [--apply]`; the old F11 e2e matches today's screens. Unit 1,405/1,405; e2e F33 73/73, F32 43/43, F31 49/49, F30 71/71, F28 43/43, F11 all passed; typecheck and `next build` pass |
| 2026-12-01 | Code review follow-up: H2 (Publish now and Schedule) refuses inside its transaction when the account is no longer active (a conditional WRITE on the user, `lastPostApprovedAt`: the first e2e run with a read-only check showed both requests committing, write skew) (409 `not_active` "Your account isn't active, so nothing can be posted.", nothing saved), so a delete that wins the race leaves no post at all. Unit test; e2e race case now expects no post when the delete wins. |
