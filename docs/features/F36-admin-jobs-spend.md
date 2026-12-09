# F36 — Admin: jobs, spend and limits

| | |
|---|---|
| **Status** | ✅ Done (founder approved 2026-12-09; plan 2026-12-04, design 2026-12-07, built 2026-12-08, code review and browser QA 2026-12-09) |
| **Phase** | A6 · Settings, admin and launch |
| **Depends on** | F35 |
| **Design** | Stitch (project 12598835654714979579), approved 2026-12-07: "ByteReel — Admin (Jobs)", "ByteReel — Admin (Settings)", "ByteReel — Admin API costs (Today box)", "ByteReel — Creator paused + maintenance" (screenshots `runs/f36-design/*.png`, not in git). Built in the app's real shell (no Stitch footer); the Retry dialog reuses the F34 Suspend dialog pattern |
| **Data (MongoDB / storage)** | `settings` (`_id: "global"`: new sections `maintenance`, `limits`, `ceilings`), `providerUsage` (read: today's Gemini requests and ₹), `usageCounters` (read), `jobs`, `auditLogs` |
| **API endpoints** (docs/API.md) | I8 (jobs), I9 (admin retry), I10 (today's usage against the app limits), I11/I12 (more settings sections) |

## Goal
See failed and stuck jobs from every creator and retry them, see today's usage against the app's limits, and let the admin change every limit; when an app-wide limit is reached, new AI and video work pauses with a friendly message.

## What you will see
- **Admin → Settings** (admins only), below "Password reset emails":
  - **Limits per creator:** videos a day (3), projects a day (5), storyboard requests per project (20), voice characters a month (3,000).
  - **Limits for the whole app:** voice characters a month (9,000), Gemini requests a day (400, new), spend in ₹ a day (₹100, new).
  - **Maintenance mode:** on/off + an optional message.
- **Admin → Jobs** (new tab, admins only): failed and stuck jobs of all creators, newest first, with **Retry**.
- **Admin → API costs:** a **Today** box at the top: voice characters this month, Gemini requests today, ₹ today, videos made today, each against its limit.
- **Creators:** "Video generation is paused for today" when an app-wide daily limit is reached; a maintenance banner when maintenance mode is on.

## In scope
1. **Editable limits** (Settings, saved like the F35 email limits: `expectedVersion`, 409 STALE_VERSION, audit `settings.updated`). Each starts at today's number, so nothing changes until the admin edits it. A save applies to the next request (no cache: one quick read by `_id`).
2. **App-wide daily limits pause new work.** Gemini requests a day and ₹ a day, counted for the India day from the call log (`providerUsage`), no new counter. Reached → refused with 503 `SPEND_CEILING` "Video generation is paused for today": new storyboard (C2), change request (D5), Try again (E2), Approve & make video (D8), Brainstorm (C7), AI caption (H1), the admin's Retry (I9). Viewing, downloading and publishing are not affected. The monthly voice limit (9,000) keeps its own rule and message, now editable.
3. **Maintenance mode.** On → creators see a banner (with the admin's message, if any), and every AI / video action is refused with 503 `MAINTENANCE`. Viewing, downloading and publishing keep working.
4. **Jobs tab (I8, I9).** Failed and stuck jobs of all creators (type, project, creator's email, reason, attempt, time); filters Failed / Stuck / All recent and type. Opening the tab runs the same stuck-job check as the project pages, so a stuck job becomes failed and can be retried. **Retry** follows the same rules as the creator's own Try again (approval re-checked, the voice limit must still fit, the full publish re-check), Idempotency-Key, audit `admin.job_retried`.
5. **Today box (I10)** on API costs: app-wide usage against each app limit with a bar. Managers see it too (they already see API costs).

## Not in this feature
- AI model and voice choices in Settings (stay in `.env`: one typo would break every video, and the price list is per model; only English voices are on).
- The render-minutes limit (rendering runs on our own server, ₹0).
- The 60 s settings cache.
- The statistics in the planned I10 (render success rate, median times): after real users.
- Managers on the Jobs tab.

## Founder decisions (2026-12-04, "ok to all")
1. Models and voices are not in Settings.
2. Spend in ₹ a day: default **₹100**; Gemini requests a day: default **400**.
3. Jobs tab: **admins only**.
4. Spend is a **Today box on API costs**, not a separate Spend tab.

## Steps
1. ✅ **Design (Stitch):** the four screens above → founder OK (2026-12-07).
2. ✅ **Settings data:** the new sections and their ranges; every place that reads a fixed limit (`USAGE_LIMITS`, `APP_VOICE_CHARACTERS_PER_MONTH`) reads it from the settings.
3. ✅ **App-wide daily limits:** the Gemini and ₹ checks and their message.
4. ✅ **Maintenance mode:** banner + refusals.
5. ✅ **Jobs tab:** I8 + I9.
6. ✅ **Today box:** I10.
7. ✅ **Tests + docs:** unit tests; an e2e on a private test server with `bytereel_test` and stand-in AI services; API.md, DATABASE.md and this file.
8. ✅ **Checks:** code review + fixes, QA browser test (incognito) + fixes, founder test.

## How we test it (done when all are ticked)
- [x] Ceiling reached → 'Video generation is paused for today' message (e2e: Gemini and ₹ limits)
- [x] A changed limit applies to the next request; a stale save → "Settings were changed by someone else"
- [x] Maintenance on → banner, AI actions refused, viewing and publishing still work
- [x] Jobs tab lists failed and stuck jobs; Retry restarts one (and a double-click starts one job only) (e2e: failed jobs, Retry, the stuck-job rule on the first page with the "Was stuck" chip, a scheduled post never touched)
- [x] Today box shows the usage against each limit
- [x] Code review passed (code-reviewer agent; fixes in ff5c0ed) and QA browser test passed (fixes in d671254)
- [x] Founder tested it and said OK (2026-12-09)

## Progress log
| Date | What happened |
|---|---|
| 2026-12-04 | Plan approved by the founder ("ok to all and start"); decisions above. Step 1 (design) started |
| 2026-12-07 | Stitch screens made: "Admin (Jobs)", "Admin (Settings)", "Admin API costs (Today box)", "Creator paused + maintenance" (screenshots `runs/f36-design/*.png`). Founder: "ok" (design approved). Build started (software-engineer agent) |
| 2026-12-08 | Steps 2–7 built. **Settings:** `maintenance`, `limits`, `ceilings` in the settings document (each section optional in I12, complete when sent; one Save on the page); every limit check reads them (no cache), brainstorms a day stay fixed. **Pause:** maintenance first, then Gemini requests and ₹ per India day from `providerUsage` → 503 `MAINTENANCE` / `SPEND_CEILING` on C2, D5, D8 (not when the video is reused), E2/I9 (storyboard, change, video jobs), C7, H1, before anything is counted; a pre-check, so a slight overshoot is possible (documented). Decision: **everyone is paused alike, staff included** (an admin can still switch maintenance off); caption fixes (no AI) and publishing are never paused. Screens: the banner under the top bar; each screen's paused line (the idea form: "Your idea is still here: try again after midnight (India time)." because C2 saves nothing when refused). **Jobs tab** (admins only; I8 runs the stuck-job rule first; "Was stuck" chip from the rule's error text; "Not retryable now"); **I9** runs the owner's own retry function + audit `admin.job_retried` in the same transaction. **Today box** (I10, staff). Tests: unit 1,606 (new `tests/admin-jobs-limits.test.ts`), typecheck clean; e2e `tools/e2e/f36-admin-jobs-limits.ts` 66/66; re-runs F35 76/76, F34 110/110, F27 50/50, F21 73/73 |
| 2026-12-09 | Code review fixes (committed build 6526a66). S1: D5 checks the project (404) and the language (422) before the pause, like the other routes. S2: `planRequestLimit` is now required in `ProjectRelated` (and `ProjectWithJobs`), read from the settings by every caller (archive, H2, F4, D7, new project), so a lowered limit shows in `allowedActions` everywhere. S3: the Jobs list runs the stuck-job check on the first page only, never on a scheduled post's sleeping publish job. N4: the admin's Retry uses the owner's timezone only when valid (else India time). N5: "Videos made today" counts new videos only (not caption-fix re-renders). N6: the Settings page refreshes after a save (the banner shows at once). N7: the message error is linked to the box. N8: `checkPause` required. N9: B1 reads the settings with the other reads. N10: a race with the creator is told in admin words. N11: a shared `EmptyBodySchema`. Admin Retry on publish jobs unchanged (a question for the founder). Tests: unit 1,616; typecheck clean; e2e F36 73/73 (new: the stuck path and "Was stuck", Load more doesn't settle, the scheduled post untouched, a lowered request limit in C3, D5 404 while paused, the banner right after Save), F35 76/76 |
| 2026-12-09 | Browser-QA fixes (on ff5c0ed). Q1: the "used all its AI requests" sentence on the storyboard and video pages names the saved limit (`requestLimit` passed down; no other screen text hard-codes the old numbers). Q2: Reload settings also refreshes the page (the banner follows). Q3: "Not retryable now" only on failed jobs; a scheduled post's waiting publish job reads "Scheduled for <time>" in the admin's timezone (`scheduledFor` on I8 rows). N1: pause messages use the amber paused box (`PausedBox`) on the idea form, storyboard job panel, brainstorm, storyboard, Ask for changes, making video and caption; under maintenance the storyboard says it twice (banner + the amber short reason by Approve). N2: the Retry dialog's lines per job type. N3: ranges on every limit, the Settings cards are named groups, "per creator" / "whole app" voice labels. N4: the switch is named "Maintenance mode" with aria-checked. N5: Today box tracks always drawn, the voice month "Resets 1 Jan (UTC)", "An admin sets these limits." for managers. N6: focus on the first new row after Load more. Tests: unit 1,628; typecheck clean; e2e F36 87/87 (14 new QA checks), F35 76/76, F27 50/50, F26 64/64 |
| 2026-12-09 | Code review fixes committed ff5c0ed; browser-QA fixes committed d671254. Ready for the founder test. Open question for the founder: should an admin's Retry be allowed on a failed Instagram post (it reuses the creator's earlier approval), or only the creator's own Try again? |
| 2026-12-09 | Founder: "F36 is approved". ✅ Done. Still open (founder's call, not blocking): admin Retry on a failed Instagram post stays allowed (reuses the creator's approval) unless the founder decides only the creator's Try again may publish |
