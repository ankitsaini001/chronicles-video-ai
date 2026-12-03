# F35 — Forgot password (email) + admin reset link

| | |
|---|---|
| **Status** | ✅ Done (founder approved 2026-12-03) |
| **Phase** | A6 · Settings, admin and launch |
| **Depends on** | F34 |
| **Design** | Stitch "ByteReel — Reset password" (project 12598835654714979579): Forgot password page, the reset email, Set a new password page, the admin Create reset link dialog |
| **Data (MongoDB / storage)** | `verification` (reset links, existing indexes), `rateLimits`, `user` (lock cleared), `session` (deleted on reset), `auditLogs` |
| **API endpoints** (docs/API.md) | A6 (reset password), new A7 (request a reset email), I7 (admin reset link) |

## Goal
A creator who forgot their password resets it **by themselves**: "Forgot password?" → an email with a one-time link → a new password. The admin's reset link stays as a backup (email in spam, a typo in the address).

## What you will see
- Log in: **Forgot password?** link (always shown).
- `/forgot-password`: email field → always "If an account exists for this email, we've sent a link. Check your inbox and spam."
- An email from the app (Resend) with a **Reset password** button.
- `/reset-password?token=…`: new password + confirm (show/hide) → "Password updated" → Log in. A used or expired link: "This reset link is invalid or has expired." with a link to ask for a new one.
- Admin → Users → panel: **Create reset link** (admins only) → the link shown once with **Copy** and its expiry time; the panel shows "A reset link is open, expires …" (never the link).

## In scope
- **A7 request a reset email** (anonymous, Origin check): the same answer whether the email exists or not (no account enumeration, also in timing as far as practical).
  - Sent only to `active` or `suspended` accounts (suspended still can't log in until reactivated); never to unknown emails or `deleting` accounts.
  - Limits: 3 per email per hour, 10 per IP per hour, and an **app-wide daily cap** (default 50 emails / day, stays inside Resend's free plan); over the cap: "Too many reset emails today. Try again tomorrow or contact us at <email>."
- **One live link per user:** a new link (email or admin) deletes the older ones. Token: 32 random bytes, valid **1 hour**, used **once**; never logged, never in the audit log.
- **A6 set the new password** (5 tries / 15 min per IP): password rules as sign-up; on success the link is deleted, **all sessions deleted**, login lock cleared, audit `user.password_reset`.
- **I7 admin reset link** (admins only, not managers): `active`/`suspended` only, never your own account (use Settings → Change password), refused for `deleting`; audit `user.password_reset_link_created` (no token).
- **Email via Resend**, plain HTTPS call (no new library), from the address in `.env`; a short plain email (text + simple HTML): the button, "valid for 1 hour", "If you didn't ask for this, ignore this email." Product name from `SITE`.
- **Not set up yet** (no Resend key): the Forgot password page says "Password reset by email isn't switched on yet. Contact us at <email>."; nothing is sent. Tests use a stand-in that writes the email to a file under `runs/`.
- **Privacy page:** one sentence naming Resend as the email service (founder OKs the exact text first).

## Not in this feature
- The domain and its DNS records for Resend (done at F38, see "When the domain exists").
- Any other email (welcome, notifications, email verification).
- Managers creating reset links.

## Founder decisions (2026-12-02)
1. Self-service reset by email instead of admin-only (reverses ARCHITECTURE D3 "no email in V1" for password resets only).
2. Email service: **Resend** (free plan).
3. **Forgot password?** is always shown; everything is built now; only the domain part waits.
4. The admin reset link stays as a backup, admins only.
5. (2026-12-02, after the code review) The per-email limit is **3 per day (India time)** instead of 3 per hour (first built as 3 per 24 hours; changed after the settings review on 2026-12-02 so "per day" means the same India day as the app-wide limit, midnight to midnight IST).
6. (2026-12-02) The Privacy sentence below is OK'd and is now on the Privacy page.
7. (2026-12-02) The email limits are **editable by admins** in Admin → Settings → "Password reset emails" (the start of F36's global settings): per email address per 24 hours (1–10, default 3) and per day for the whole app (0–100, default 50; 0 switches reset by email off). The per-IP limit stays 10 per hour.

## When the domain exists (F38, nothing else to build)
1. Add the domain in Resend and the DNS records it shows (in the founder's own Cloudflare).
2. Put `RESEND_API_KEY` and `EMAIL_FROM` (e.g. `no-reply@<domain>`) in `.env` / the hosting settings.
3. Send one real test email to yourself.

## How it was built (2026-12-02)
In plain words, the choices made while building (the approved plan above is unchanged):
- **Where "Forgot password" lives (A7):** `POST /api/auth/request-password-reset`, next to log in and sign-up, so it gets the same lockdown, Origin and JSON checks and the same `{ code, message }` error shape the forms already handle. **Our own route handler answers it; it never reaches Better Auth.** Better Auth's own "request password reset" stays switched off (its token, redirect address and missing status checks don't fit our rules). Same for **A6** `POST /api/auth/reset-password`: answered by our handler in ONE database transaction (link deleted, password set with Better Auth's own scrypt hasher, every session deleted, login lock cleared, audit), so it is all-or-nothing.
- **Same answer for every email:** A7 always answers `200 { status: true }` (account or not). Looking the email up, making the link and sending happen **after** the answer (Next's `after()`), so even the time it takes doesn't tell.
- **The daily cap:** 50 sent reset emails per **India day** (midnight to midnight IST), for the whole app (Resend's free plan allows 100 a day). Only emails really sent count; a failed send gives its place back.
- **Not switched on:** without `RESEND_API_KEY` A7 answers `503 EMAIL_NOT_CONFIGURED`; the Forgot password page already knows when it loads and shows "Password reset by email isn't switched on yet. Contact us at <contact email>." (no form).
- **Where `via` is stored:** on the reset link's row in `verification` (`via: "email" | "admin"`); `value` stays the user id exactly as Better Auth would write it. The audit entry `user.password_reset` copies it.
- **The token:** 32 random bytes (43 characters). It only exists in the email and the admin's one-time answer; the database keeps only its SHA-256 (after the code review). Never in a log (`next dev` doesn't log `/reset-password?…` requests), the audit log or the admin's user details (`resetLink` shows only the expiry). The reset page sends no Referer, loads nothing from other sites and isn't indexed. The token stays in the address bar, so reloading the form still works.
- **A failed email doesn't break an older link** (after the code review): the new link is saved, the email is sent, and only then are the older links deleted. If the email fails (a Resend timeout too), only the new link is removed.
- **The admin's link** uses the app's own address (`BETTER_AUTH_URL`), like the Instagram callback. Admins can also make one for a manager or another admin (only "your own account" and "deleting" are refused).
- **Closing an account** (Settings → Delete account) also deletes its open reset link.
- **The email:** plain text + simple HTML with a dark header, "Reset your password", a gold **Reset password** button, the link written out, "Works once, for 1 hour. If you didn't ask for this, ignore this email." No name, no images, no tracking.
- **Tests never email anyone:** with `EMAIL_OUTBOX_DIR` the email is written as two files (`.txt` + `.html`) into a folder inside the project. That works with `npm run dev`; in production it is refused (only the automated test server may use it, with `E2E_FAKE_EMAIL=1` on the test database). On the test database the real Resend is never used.
- **Admin → Settings (decision 7):** the global `settings` document (`_id: "global"`) now exists with its first section, `emails`. A7 reads it on every request (no cache: A7 is rare), so a change applies at once; if the database can't be read, the defaults are used and logged. The per-address limit counts per India day, midnight to midnight IST, the same day as the app-wide limit (counter `reset-email-email-day`), so "try again tomorrow" is exact; a daily limit lowered below today's count stops today's emails; 0 = switched off, with its own message (the same for every email). Saving is one transaction with the version check and an audit entry `settings.updated { from, to }`. Files: `packages/db/src/settings.ts`, `apps/web/app/api/v1/admin/settings/route.ts`, `apps/web/lib/admin/settings.ts`, `apps/web/components/admin/SettingsPanel.tsx`, the admin page.
- **No new index, no new npm package, no cost.** Files: `packages/db/src/password-reset.ts`, `apps/web/lib/email/` (settings, sender, the email), `apps/web/lib/auth/password-reset.ts` (sending after the answer), `apps/web/lib/auth/handler.ts` (A6, A7), `apps/web/app/forgot-password`, `apps/web/app/reset-password`, `apps/web/components/auth/ForgotPasswordForm.tsx`, `ResetPasswordForm.tsx`, `ResetBits.tsx`, I7 `apps/web/app/api/v1/admin/users/[userId]/password-reset-links/route.ts`, the Users panel.

## Privacy sentence (OK'd by the founder 2026-12-02; on the Privacy page since then, "Last updated 2 December 2026")
The bullet in "4. Services that process data for us", after ElevenLabs:
> **Resend** (email): your email address and a one-time link to set a new password, only when you ask to reset your password.

## Steps
1. ✅ Design (Stitch): Forgot password page (form + "check your inbox"), the reset email, Set a new password page (form, expired/used, done), the admin Create reset link dialog. Founder approved ("ok", 2026-12-02).
2. ✅ Server: A7, A6, I7, the email sender (Resend + stand-in), limits and daily cap, audit; unit tests.
3. ✅ Screens: the pages, the login link, the admin dialog and panel note.
4. ✅ Tests: e2e on `bytereel_test` with the email stand-in.
5. ✅ Docs: API.md (§3.1, §3.2, §3.5, A6, A7, §3.7, I5, I7, §12, §13), DATABASE.md (§4.4, §4.6, §4.16, §7.2), ARCHITECTURE (D3, §10.1, §11, §24.3, §26.2), openapi, `.env.example`, this file, the tracker; Privacy sentence drafted above for the founder's OK. ✅ Code review and fixes (see "Code review" below).
6. ✅ Founder decisions 5–7 (2026-12-02): the per-email limit 3 per day (India time); the Privacy bullet; Admin → Settings with the editable email limits (the `settings` document, I11/I12, admins only; A7 reads it directly, no cache; a daily limit of 0 shows "Password reset by email is switched off for now. Contact us at …").
7. ⬜ Founder test.

## How we test it (done when all are ticked)
- [x] Forgot password: a known and an unknown email get the same answer; only the known one gets an email
- [x] The link works once; a used or expired link shows the invalid message
- [x] Reset logs the user out everywhere and clears the login lock
- [x] Limits: per email, per IP, and the daily cap
- [x] Without a Resend key the page says reset by email isn't switched on
- [x] Admin reset link: shown once, a new one cancels the old one, managers can't create one, not for yourself
- [x] Code review passed (code-reviewer agent): no MUST items; SHOULD 2 and NICE 3, 4, 6, 7, 8 fixed
- [x] Admin → Settings: an admin changes both email limits (audited), the new per-address limit and daily limit apply at once, 0 switches reset by email off, a stale page gets "Settings were changed by someone else", managers get 403 and see no Settings tab
- [x] The Privacy page shows the Resend bullet
- [x] Founder tested it and said OK (2026-12-03: "F35 is approved", after the browser test the founder asked the QA agent to run)

## Code review (2026-12-02)
No MUST items. Fixed:
- **SHOULD 2, the token in the dev log:** `next dev` printed every request with its address, so `/reset-password?token=…` would show the token in the terminal. `apps/web/next.config.ts` now tells Next not to log those requests (`logging.incomingRequests.ignore`); our own code only ever logs the API path, never a query.
- **NICE 3, a failed email killed the older link:** now the new link is saved, the email sent, and only then the older links deleted. A failed send (a timeout too) removes only the new link. The admin's link stays one transaction (nothing to wait for).
- **NICE 4 + 8, the status check:** creating a link (email or admin) and A6 now check "active or suspended" with a guarded write on the user inside the transaction, so they can't slip past a Delete account happening at the same moment; the duplicate checks before the I7 transaction are gone.
- **NICE 7, the token stored hashed:** the database keeps only the token's SHA-256; the reset page and A6 hash the token they receive. No migration (no old rows exist). DATABASE.md §4.4 and Q15 updated.
- **NICE 6, outdated doc lines:** DATABASE.md (`emailVerified`, notifications, passwords, Q15) and ARCHITECTURE's risk table.
- Skipped on purpose: **NICE 5** (removing the token from the address bar): kept, so reloading the form works.
- The per-email limit (3 per hour → 3 per day, India time) was then approved by the founder and built (decision 5).

## Settings review (2026-12-02)
No MUST items. Fixed:
- **S1, one meaning of "day":** the per-address limit now counts per India day (midnight to midnight IST), like the app-wide limit. The setting is now called `resetPerAddressPerDay`, the field "Reset emails per email address, per day (India time) (1–10)". Rate-limit rules can shift their window (`offsetSeconds`); only this rule uses it.
- **S2, the limit when the email is really sent:** the email step reads the daily limit again just before sending, so a limit switched to 0 (or lowered) after the request still stops the email; a limit of 0 never takes a place.
- **N1, accepted risk:** a very low daily limit could reveal whether an address has an account. Documented in API.md A7 ("keep it at 5 or more"); nothing on screen.
- **N2, focus:** after a stale save the focus goes to "Reload settings"; after another problem to the message; a failed reload keeps the Reload button.
- **N3:** one shared transaction helper (`packages/db/src/transaction.ts`) for admin, password reset and settings; behaviour unchanged (F34 e2e 110/110).
- **N4, docs:** the counter name, how two first saves end (a write conflict, then 409), the planned F36 schemas marked in openapi.

## Founder test
**A. On your computer, no account needed (nothing is sent; the email is written as a file):**
1. In the `.env` file in the project root add one line: `EMAIL_OUTBOX_DIR=runs/email-outbox`, then restart `npm run dev`.
2. Open http://localhost:3000/login → **Forgot your password?** → type the email of one of your test accounts → **Send reset link**. You see "Check your inbox".
3. Open the folder `runs/email-outbox/`: there is a `.html` file (open it in your browser: that's the email) and a `.txt` file. Click **Reset password**.
4. Set a new password (try two different passwords first: "The two passwords don't match."). You see "Password updated". Any other browser where that account was logged in is now logged out.
5. Log in with the new password. Open the same email link again: "This reset link is invalid or has expired."
6. Try an email that has no account: the page says the same "Check your inbox", but no new file appears in the folder.
7. As an admin: Admin → Users → a creator → **Create reset link** → Copy. The panel then says "A reset link is open, expires …". On your own row the button is greyed out.
8. As an admin: Admin → **Settings** (only admins see this tab). Change "Reset emails per email address, per day (India time)" to 1 and Save ("Saved."). Ask for a reset link twice for the same address: the second time the page says "Too many reset requests for this email. Please try again tomorrow." Set it back to 3.
9. Still in Settings: set "Reset emails per day for the whole app" to 0 and Save. Forgot password now says "Password reset by email is switched off for now. Contact us at …". Set it back to 50. "Sent today: N of 50" shows how many went out today (India day).
10. Open /privacy: section 4 lists **Resend** after ElevenLabs.
11. Remove the `EMAIL_OUTBOX_DIR` line and restart: Forgot password now says "Password reset by email isn't switched on yet. Contact us at …".

**B. Optional: one real email (free Resend account, no domain needed yet):**
1. Sign up at resend.com with the email address you want to receive the test at (Resend's test sender only delivers to the account owner's own address).
2. Resend → API Keys → create a key with "Sending access". In `.env` set `RESEND_API_KEY=<the key>` and `EMAIL_FROM=onboarding@resend.dev` (and no `EMAIL_OUTBOX_DIR` line, which would win). Restart `npm run dev`.
3. Use Forgot password with an app account whose email is that same address. The email arrives (check spam too). Any other address gets nothing from Resend (the page still says the same thing, on purpose).

**When the domain exists (F38):** see "When the domain exists" above.

## Progress log
| Date | What happened |
|---|---|
| 2026-12-02 | Plan approved by the founder ("start"): self-service reset by email via Resend + admin link as backup; domain later (F38) |
| 2026-12-02 | Design approved ("ok"): the Log in card reused, no new Stitch screen (reference `runs/f35-design/old-reset.png`) |
| 2026-12-02 | Built: A7 + A6 answered by our auth handler (one transaction for the reset), I7 admin link + I5 `resetLink`, the email (Resend by plain `fetch`, or the local outbox), limits + daily cap (50 per India day), the pages, the admin dialog; B3 also deletes open links. Unit 1,520 (51 new), e2e F35 58/58, F34 110/110, F33 73/73, F09 49/49 (its login-link check updated and a stale `deleting` check fixed), F11 44/44; `next build` OK. Status 🧪 Testing: next the code review, then the founder's test (Privacy sentence waiting for the OK) |
| 2026-12-02 | Code review: no MUST items. Fixed SHOULD 2 (dev log ignores `/reset-password?…`), NICE 3 (older link deleted only after the email was sent), NICE 4 + 8 (guarded user write inside the transactions), NICE 7 (only the token's SHA-256 stored), NICE 6 (outdated doc lines); NICE 5 kept as is (token stays in the address). Per-email limit change (3 per 24 h) waits for the founder. Unit 1,522, e2e F35 58/58, F34 110/110 (one transient CLI hiccup on the first run, clean on the rerun), F33 73/73, F09 49/49; `next build` OK. Next: the founder's test |
| 2026-12-02 | Founder decisions 5–7 ("ok to both", "start"): the per-email limit is 3 per 24 hours; the Privacy bullet is on /privacy (updated 2 December 2026); Admin → Settings → "Password reset emails" (admins only) with the two editable limits, the start of the global settings (I11/I12, the `settings` document, audit `settings.updated`); 0 per day switches reset by email off. Unit 1,546, e2e F35 75/75, F34 110/110, F33 73/73 (one dropped connection on the first run, clean on the rerun), F09 49/49; `next build` OK. Next: the founder's test |
| 2026-12-02 | Settings review (no MUST items): S1 per-address limit per India day (setting renamed `resetPerAddressPerDay`), S2 the daily limit re-read when sending (0 never sends), N1 documented, N2 focus, N3 shared transaction helper, N4 docs. Unit 1,549, e2e F35 75/75, F34 110/110, F33 73/73; `next build` OK. Next: the founder's test |
| 2026-12-03 | Browser test by the QA agent (private server, `bytereel_test`, incognito): all part A steps passed, no F35 bugs. Founder asked to fix two small findings: the tab title on the invalid card (now from the page's metadata on load, "Reset link not valid"; the form updates it after a submit) and the Create reset link dialog now opens with focus on Cancel (Enter creates nothing). Unit 1,549, e2e F35 76/76. Next: the founder's OK |
| 2026-12-03 | Founder approved F35 ("F35 is approved"). Status ✅ Done |
