# F35 — Forgot password (email) + admin reset link

| | |
|---|---|
| **Status** | 🔄 In progress |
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

## When the domain exists (F38, nothing else to build)
1. Add the domain in Resend and the DNS records it shows (in the founder's own Cloudflare).
2. Put `RESEND_API_KEY` and `EMAIL_FROM` (e.g. `no-reply@<domain>`) in `.env` / the hosting settings.
3. Send one real test email to yourself.

## Steps
1. Design (Stitch): Forgot password page (form + "check your inbox"), the reset email, Set a new password page (form, expired/used, done), the admin Create reset link dialog. Founder approves.
2. Server: A7, A6, I7, the email sender (Resend + stand-in), limits and daily cap, audit; unit tests.
3. Screens: the pages, the login link, the admin dialog and panel note.
4. Tests: e2e on `bytereel_test` with the email stand-in.
5. Docs: API.md (§3.2, §3.5, A6, A7, I7, limits), DATABASE.md, ARCHITECTURE (D3, §24.3), openapi, this file, the tracker; Privacy sentence for the founder's OK. Code review and fixes.
6. Founder test.

## How we test it (done when all are ticked)
- [ ] Forgot password: a known and an unknown email get the same answer; only the known one gets an email
- [ ] The link works once; a used or expired link shows the invalid message
- [ ] Reset logs the user out everywhere and clears the login lock
- [ ] Limits: per email, per IP, and the daily cap
- [ ] Without a Resend key the page says reset by email isn't switched on
- [ ] Admin reset link: shown once, a new one cancels the old one, managers can't create one, not for yourself
- [ ] Code review passed (code-reviewer agent)
- [ ] Founder tested it and said OK

## Progress log
| Date | What happened |
|---|---|
| 2026-12-02 | Plan approved by the founder ("start"): self-service reset by email via Resend + admin link as backup; domain later (F38) |
