# F36 — Admin: jobs, spend and limits

| | |
|---|---|
| **Status** | ⬜ Not started |
| **Phase** | A6 · Settings, admin and launch |
| **Depends on** | F35 |
| **Design** | — |
| **Data (MongoDB / storage)** | — |
| **API endpoints** (docs/API.md) | I8–I12 |

## Goal
See failed jobs, retry them, and watch daily spend with automatic pause at the ceiling.

## What you will see
Jobs and Spend tabs in Admin.

## In scope
- Failed/stuck jobs + retry
- Spend today and narration this month
- Spend ceilings pause new generations

- **Already there from F35 (2026-12-02):** the Admin → **Settings** tab (admins only), I11 `GET` / I12 `PUT /api/v1/admin/settings` with `expectedVersion` (409 STALE_VERSION) and audit `settings.updated`, and the `settings` document (`_id: "global"`, `packages/db/src/settings.ts`) with its first section `emails` (password-reset limits). F36 adds `maintenance`, `limits`, `ceilings`, `models` and `voices` to the same document, the same endpoints (body sections) and the same tab, and decides whether to add the 60 s cache (A7 reads directly today).

## Not in this feature
- —

## Steps
_We break this into small steps together when we start this feature._

## How we test it (done when all are ticked)
- [ ] Ceiling reached → 'Video generation is paused for today' message
- [ ] Code review passed (code-reviewer agent)
- [ ] Founder tested it and said OK

## Progress log
| Date | What happened |
|---|---|
| | |
