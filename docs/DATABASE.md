# ByteReel — Database Design (MongoDB)

| | |
|---|---|
| **Version** | 1.2 · 2026-11-13 (code-review fixes; all open questions decided; account deletion = 30-day soft delete + anonymous log) |
| **Status** | Draft for founder review (feature F04). Nothing is created yet: this is a document only |
| **Sources** (priority order) | [`ARCHITECTURE.md`](ARCHITECTURE.md) §7, §8, §9, §20.5 · [`API.md`](API.md) · [`PRD.md`](../PRD.md) §15 (older short list, see §12.2) |
| **Companion** | [`API.md`](API.md): every endpoint that reads or writes these collections |
| **Reader** | The founder: knows JS/React/Laravel/MySQL, new to MongoDB |

**What this document answers:** *what* ByteReel stores, *where* it lives, and *why*. Every collection and field here comes from ARCHITECTURE §8 or API.md. Where those documents don't define something, this document says so in **Open questions (§12.3)** instead of guessing.

---

## Table of contents
1. MongoDB in 2 minutes (for a MySQL/Laravel developer)
2. Where your data lives
3. Collections at a glance
4. Every collection in detail
5. How the collections connect
6. Safety and privacy rules
7. Transactions (all-or-nothing changes)
8. Indexes summary
9. How big will it get?
10. Backups
11. What gets created when
12. Glossary, differences from PRD §15, open questions

---

## 1. MongoDB in 2 minutes

### 1.1 The same ideas, different names

| MySQL / Laravel | MongoDB | In ByteReel |
|---|---|---|
| Database | **Database** | One database for the app (§2.2) |
| Table | **Collection** | `projects`, `posts`, … |
| Row | **Document** | One project, one post |
| Column | **Field** | `title`, `state` |
| `id` (auto-increment number) | **`_id`** (an **ObjectId**, see 1.2) | `"67330d5e9f1e4b2a7c0d2a10"` |
| Foreign key (`user_id`) | **Reference**: the other document's `_id` stored in a field | `projects.ownerId` = the user's `_id` |
| `JOIN` | A second query (or `$lookup`). We mostly do two small queries | |
| JSON column | Normal: a field can hold a nested object or a list | A whole storyboard lives inside one `planVersions` document |
| Migration (`ALTER TABLE`) | Not needed to add a field. A small **setup script** creates indexes and validators (ARCHITECTURE §26.3, `packages/db/migrations`) | |
| Form Request validation | **Zod** schemas in our code (first check) + a **validator** in the database (last safety net, see 1.4) | |
| `DB::transaction(fn …)` | A **transaction** (see 1.6) | Approve, publish, delete account |

### 1.2 Documents and `_id`
A **document** is a JSON-like record. Atlas shows it like this:

```js
{
  _id: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  title: "How UPI payments work",
  input: { type: "topic", text: "How UPI payments work" },
  createdAt: ISODate("2026-11-12T05:00:00.000Z")
}
```

- **ObjectId**: a 24-character hex id. The app (not the database) creates it, so we know the id before saving. It is unique across the whole database and contains the time it was made. There is no 1, 2, 3 counter.
- **ISODate**: a date. ByteReel always stores dates in **UTC** and shows them in the user's timezone (default `Asia/Kolkata`).
- The examples in this document use this "Atlas view" style, with **fake data** only.

### 1.3 No fixed table shape
MySQL refuses a row that doesn't fit the table. MongoDB, by default, accepts any document. That's flexible, but it also means mistakes can slip in. We protect against that in two layers (1.4).

### 1.4 Validators (the database's own rules)
A **validator** is a rule attached to a collection, for example "`state` must be one of these 12 words" or "`ownerId` is required". MongoDB rejects a write that breaks the rule. Our code checks everything with **Zod** first: that is the real check, and the **Rules** under each collection describe what our code enforces. The database validator is kept **minimal** (Q9): on every collection that belongs to a user, it only requires `ownerId` (an ObjectId) and `schemaVersion` (except the short-lived helper records `idempotencyKeys` and `usageCounters`, which only require `ownerId`). That one rule catches the worst bug (a document with no owner, which could leak between users) without making every future change a two-place edit. Better Auth's own collections get no validator.

### 1.5 Indexes
An **index** works the same as in MySQL: a sorted lookup list that makes a search fast. A **unique** index also forbids duplicates ("one account per email"). Two kinds you may not have used:
- **Partial index**: applies only to some documents ("unique `igUserId`, but only among *active* connections").
- **TTL index** (time to live): MongoDB deletes documents automatically after a time ("forget idempotency keys after 24 hours"). Four things to know:
  - The clean-up runs in the background **about every 60 seconds** and can fall behind when the server is busy, so an expired document may still be there for a minute or more.
  - A TTL index works on **one date field** only.
  - A document whose TTL field is **missing or not a date** is **never** deleted.
  - Because of the delay, **our code still checks the expiry itself** ("is `expiresAt` in the past?") and treats an expired document as gone. TTL is only the tidy-up.

### 1.6 Transactions
A **transaction** groups several writes so they **all happen or none happen**, like `DB::transaction()` in Laravel. Example: approving a storyboard must save the approval *and* create the video job *and* update the project. If one fails, all are undone. A change to **one** document is always all-or-nothing on its own; transactions are for changes to **several** documents. Full list in §7.

### 1.7 Two conventions used everywhere (ARCHITECTURE §8)
- Every document that belongs to a user has **`ownerId`** (the user's `_id`). Every query filters by it (§6.3).
- Documents carry **`schemaVersion`** (starts at `1`), so a future change of shape can be detected and fixed by a data migration. **Versioned documents are insert-only**: a new version is a new document; old ones are never edited.

---

## 2. Where your data lives

### 2.1 MongoDB Atlas, in your own account
- **Service:** MongoDB Atlas, the company's cloud database.
- **Plan:** the free **M0** cluster: **512 MB** of storage, no automatic backups (§10). A *cluster* is the database server Atlas runs for us; M0 is the free size.
- **Owner:** **your own Atlas account**, created together in **F05**. You log in to Atlas and see every record yourself. No hidden or local database is used by the app.
- **Region:** the database must sit **next to the server that talks to it**, not next to the users: every page load makes several database calls from the Vercel function, and each call travels between the two. So we pick the **Atlas region and the Vercel function region together**. Recommended: **Atlas Mumbai (AWS `ap-south-1`) + Vercel functions in Mumbai (`bom1`)**, if Atlas offers Mumbai for free clusters (otherwise the nearest free region, with Vercel set to match). **Founder decision (2026-11-13): Mumbai for both** (the founder is in Pune). Set up in **F05**; the Vercel side is set again in F38.
- **Connection:** the app connects with a connection string (`MONGODB_URI`) that contains a database user and password created in F05. The connection is encrypted (TLS). Atlas also has a network access list (which computers may connect), set up in F05.

### 2.2 Database name
- ARCHITECTURE only names the setting (`MONGODB_DB`, §26.2), not its value. **F05 uses `bytereel`**, so this document uses **`bytereel`**.
- Production gets its own free cluster in a second Atlas project at F38 (**Q1**).

### 2.3 Local development uses the Atlas dev database
- When you run the app on your computer, it connects to the **same Atlas dev database** (`bytereel` on your free M0), through `MONGODB_URI` in your `.env`. No MongoDB is installed on your computer.
- Why not a local Docker MongoDB: a single local MongoDB server (a "standalone" `mongod`) **can't run transactions**, and ByteReel needs them (§7). Making a local one that can is extra setup for no gain. One database is also simplest: what you see in Atlas is exactly what the app wrote.
- Automated tests may still use a throw-away in-memory MongoDB that runs as a replica set (ARCHITECTURE §26.4); that is for tests only, never for running the app.

### 2.4 What is NOT in MongoDB

| What | Where it lives | What MongoDB keeps |
|---|---|---|
| Videos (`output.mp4`), narration audio (`audio.mp3`), thumbnails, preview frames, timeline/captions/alignment JSON files | **Cloudflare R2**, a private file store in your own account (set up in F22), bucket `reel-app-dev` / `reel-app-prod` (ARCHITECTURE §9) | Only the **file key** (its path), e.g. `users/<ownerId>/projects/<projectId>/renders/<renderId>/output.mp4`, plus its size and SHA-256 hash |
| Secrets: API keys (Gemini, ElevenLabs, Meta), `BETTER_AUTH_SECRET`, the token encryption keys | **Environment variables** (`.env` locally, Vercel settings in production). Never in the database, never in git | Nothing |
| Pre-recorded voice samples | Static files in `public/voices/` (decision D7) | Nothing |
| Brainstorm ideas and AI caption suggestions | Not stored (only shown to the creator) | Only what the creator picks: `project.input.brainstormChoice`, `post.caption` |

Why: video and audio files are large (a 75-second reel ≈ 18 MB). 512 MB of database would fill after about 25 videos. R2 has 10 GB free. Keeping files out keeps the database small and fast.

### 2.5 How you can look at the data
- **Atlas website:** Database → **Browse Collections** (the *Data Explorer*). You can open every collection and read every document. We tour it in F05.
- **MongoDB Compass:** MongoDB's free desktop app. Paste the same connection string and you get the same view, plus export to JSON/CSV (useful for the safety net in §10).
- Rule for both: **look, don't edit by hand**, unless we agree on it. Editing a document by hand can skip rules our code enforces (approvals, versions).

### 2.6 The big picture

```
  Creator's browser
        │  HTTPS (pages + /api/v1)
        ▼
  ┌───────────────────────────────┐     reads / writes      ┌──────────────────────────────┐
  │ Next.js app on Vercel         │ ──────────────────────► │ MongoDB Atlas (your account) │
  │ + background jobs (Inngest)   │                         │ database "bytereel"          │
  │                               │                         │ text records: users,         │
  │ secrets: environment          │                         │ projects, plans, jobs, posts │
  │ variables only                │                         └──────────────────────────────┘
  └───────────────┬───────────────┘
                  │ uploads files, creates short-lived links (presigned URLs)
                  ▼
  ┌───────────────────────────────┐
  │ Cloudflare R2 (your account)  │ ◄── the browser plays / downloads a video
  │ private bucket: mp4, mp3, jpg,│     with a link valid for 15 minutes
  │ json files                    │
  └───────────────────────────────┘
```

---

## 3. Collections at a glance

**Phase A2 (F05–F11) only needs the Better Auth collections (`user`, `session`, `account`) and the `allowlist`**, plus a small `rateLimits` collection for the sign-up/login limits (API.md §3.7) and a temporary `healthchecks` test in F06. Everything else arrives with the feature that needs it.

| § | Collection | What it holds (one line) | First used in | Phase |
|---|---|---|---|---|
| 4.1 | `user` | One document per person with an account (Better Auth) | F08 | A2 |
| 4.2 | `session` | One document per logged-in browser (Better Auth) | F08, F09 | A2 |
| 4.3 | `account` | The hashed password for each user (Better Auth) | F08 | A2 |
| 4.4 | `verification` | One-time password-reset links, emailed (A7) or admin-issued (I7) (Better Auth's collection, written by our code) | F35 | A6, A7, I7 |
| 4.5 | `allowlist` | Emails invited to the private beta | F07 | A2 |
| 4.6 | `rateLimits` | Short-lived counters for "too many attempts" | F08, F09 | A2 |
| 4.7 | `healthchecks` | Temporary: one test record to prove the connection; dropped at the end of F06 | F06 | A2 |
| 4.8 | `projects` | One document per video project (idea, state, pointers) | F12 | A3 |
| 4.9 | `jobs` | Background work and its progress (plan, revise, generate, caption, publish) | F15 | A3 |
| 4.10 | `planVersions` | Every version of a storyboard (never edited) | F15 | A3 |
| 4.11 | `revisions` | The creator's change requests ("make it shorter") | F18 | A3 |
| 4.12 | `storyboardApprovals` | Approval #1: "I approve this exact storyboard" | F20 | A3 |
| 4.13 | `idempotencyKeys` | Remembers button clicks for 24 h so a double-click does nothing twice | F12 | A3 |
| 4.14 | `usageCounters` | Daily/monthly counts for the limits (projects, videos, voice characters) | F12 (projects counted and limited), F27 (the other limits enforced) | A3 |
| 4.15 | `providerUsage` | Every paid AI/render call and its estimated cost | F14 | A3 |
| 4.16 | `auditLogs` | Who did what important thing, and when | F20 | A3 |
| 4.17 | `settings` | One global document: limits, ceilings, models, maintenance | F27, F36 | A4 |
| 4.18 | `speechArtifacts` | Recorded narration per scene (file keys + reuse key) | F23 | A4 |
| 4.19 | `renders` | Every rendered video version (file keys + checks) | F23 | A4 |
| 4.20 | `captionOverrides` | The creator's caption text fixes | F25 | A4 |
| 4.21 | `instagramConnections` | The user's connected Instagram account (token encrypted) | F28 | A5 |
| 4.22 | `posts` | Publish/schedule requests with approval #2 | F30 | A5 |
| 4.23 | `publishAttempts` | Log of every call to Instagram for a post | F30 | A5 |
| 4.24 | `notifications` | In-app messages ("Your video is ready") | F32 | A5 |
| 4.25 | `deletionRequests` | Account deletion and Meta data-deletion requests | F33, F37 | A6 |
| 4.26 | `deletionLog` | Permanent anonymous facts about each deleted account (no personal data) | F33 | A6 |

26 collections in total (25 permanent + 1 temporary). Sources: 4.1–4.5, 4.8–4.12, 4.15–4.23 are in ARCHITECTURE §8; 4.6, 4.13, 4.14, 4.24, 4.25 are named only in API.md, and 4.26 was added by the founder's account-deletion decision (6.7); their fields are defined in this document (Q2) and copied into ARCHITECTURE §8 (Q3); 4.7 is from the F06 feature file.

---

## 4. Every collection in detail

How to read each section: **Purpose** → **Example** (fake data) → **Fields** → **Rules** (validator highlights and behaviour) → **Indexes**. "Req" = required: **Yes**, **No** (may be missing or `null`), or **Auto** (set by the server or Better Auth).

### Accounts (phase A2, plus `verification` in A6)

**Better Auth fields (4.1–4.4).** The core fields below come from Better Auth's core schema (`user`, `session`, `account`, `verification`). **Confirmed in F08 (2026-11-13) against real documents written by Better Auth 1.7.14** (Q17). Two rules for all four collections:
- **All ids are ObjectId.** Better Auth calls its id `id`; in MongoDB it is stored as `_id`. Our code in `packages/db` converts between ObjectId (database) and string (API) in one place.
- **`userId` is stored as an ObjectId** in `session` and `account` (checked in F08), so lookups by the user's `_id` work directly and no conversion is needed. The adapter turns the string ids the API uses into ObjectIds itself. Only `account.accountId` is a **string** (the user's id as 24 hex characters).

#### 4.1 `user` (Better Auth)
**Purpose:** one document per person with a ByteReel account. Better Auth (our login library) creates and manages it; we add a few extra fields. Unlike a Laravel `users` table, **the password is not here**: it's in `account` (4.3).

```js
{
  _id: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  name: "Priya Sharma",
  email: "priya@example.com",
  emailVerified: false,
  image: null,
  role: "creator",
  status: "active",
  timezone: "Asia/Kolkata",
  defaultLanguage: "en",
  defaultVoiceGender: "female",
  failedLoginCount: 0,
  lockedUntil: null,
  lastLoginAt: ISODate("2026-11-12T04:30:00.000Z"),
  createdAt: ISODate("2026-11-12T04:30:00.000Z"),
  updatedAt: ISODate("2026-11-12T04:30:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | ObjectId | The user's id. Used as `ownerId` everywhere else | Auto |
| `name` | string, 1–80 | Display name from the sign-up form | Yes |
| `email` | string, lowercased, ≤ 254 | Login email | Yes |
| `emailVerified` | boolean | Better Auth field. Always `false` in V1 (no verification emails; the allow-list replaces verification. F35's password-reset email doesn't change it) | Auto |
| `image` | string \| null | Better Auth field. Not used in V1 | No |
| `role` | `creator` \| `manager` \| `admin` | **F34** (founder 2026-12-02): `manager` and `admin` ("staff") can open `/admin`; a manager can use the invite list, users, suspend / reactivate / restore **creator** accounts and the API costs; only an `admin` changes roles. Set by an admin on the Users tab (I16; audit `user.role_changed` `{ from, to }`; never your own; promoting needs `status: active`) or by the ops command `npm run db -- make-admin <email> [--apply]` (the first admin and the emergency way; audit `user.made_admin`). Never through sign-up or any auth endpoint. A missing or unknown value reads as `creator`. Read on every request (no cookie cache), so a change counts from the user's next request. The last `active` admin can't close their account in the app (B3 `409 last_admin`; the ops `delete-account` warns and goes on). Not indexed (the users list is small and admin-only) | Auto |
| `status` | `active` \| `suspended` \| `deleting` | Only `active` users can log in. `suspended` = an admin suspended the account (I6, F34; log in → `ACCOUNT_SUSPENDED`). `deleting` = account deletion in progress (API A-3) | Auto |
| `timezone` | string (IANA name) | For "today" limits and schedule times. Default `Asia/Kolkata` | Auto |
| `defaultLanguage` | `en` \| `hi` \| `hinglish` | Pre-selected language on the Idea step | Auto |
| `defaultVoiceGender` | `female` \| `male` | Pre-selected voice | Auto |
| `failedLoginCount` | int | Wrong passwords in a row. Reset to 0 on success. Added with one atomic update (F09, `packages/db/src/login-guard.ts`) | Auto |
| `lockedUntil` | date \| null | Set to now + 15 min at every 10th wrong password in a row (10, 20, …) | No |
| `lastLoginAt` | date \| null | Last successful login | No |
| `lastPostApprovedAt` | date | F33 code review: set by H2 (approval #2) inside its transaction, only while `status` is `active`. Its job is the write itself: it makes H2 and account deletion (B3) conflict, so a post can never be created for a closed account. Server-owned, never returned | No |
| `createdAt`, `updatedAt` | date | Better Auth timestamps | Auto |

**Rules**
- Every extra field (`role`, `status`, `failedLoginCount`, `lockedUntil`, `lastLoginAt`, `timezone`, `defaultLanguage`, `defaultVoiceGender`) is **server-owned** (`input: false`): nobody can set it through sign-up or any auth endpoint (§6.4). New users always start as `creator` + `active`.
- `timezone`, `defaultLanguage`, `defaultVoiceGender` and `name` change only through `PATCH /api/v1/me` (B2).
- Sign-up only succeeds if the email is in `allowlist` (4.5).

**Confirmed in F08:** a new user has exactly the fields in the example except `image`, which is **missing** (not `null`) when no picture is given; `lockedUntil` and `lastLoginAt` are stored as `null` until F09 fills them. The extra fields are set by the server only: the sign-up hook forces `role: creator`, `status: active` and the defaults, and the sign-up endpoint refuses a body that contains any of them (400).

**Indexes (required, phase A2):** unique `email` = one account per email. **We create the Better Auth indexes ourselves** (`npm run db -- indexes --feature F08 --apply`). **Checked in F08:** Better Auth 1.7.14's MongoDB adapter creates **no** indexes for `user`, `session`, `account` or `verification` (it only creates indexes that a plugin declares at table level, and we use none). Full list in §8.

#### 4.2 `session` (Better Auth)
**Purpose:** one document per logged-in browser. Your browser holds a cookie; on every request the server looks up the matching session here. Logging out deletes the document.

```js
{
  _id: ObjectId("67330c1b9f1e4b2a7c0d1f01"),
  userId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  token: "Qm9vX2V4YW1wbGVfdG9rZW5fbm90X3JlYWw",   // fake
  expiresAt: ISODate("2026-12-12T04:30:00.000Z"),
  ipAddress: "203.0.113.24",
  userAgent: "Mozilla/5.0 (Linux; Android 14) …",
  createdAt: ISODate("2026-11-12T04:30:00.000Z"),
  updatedAt: ISODate("2026-11-12T04:30:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` (`id`) | ObjectId | Session id | Auto |
| `userId` | ObjectId → `user` | Whose session | Auto |
| `token` | string | The session token (32 characters). Your cookie holds this token plus a signature | Auto |
| `expiresAt` | date | 30 days after the last refresh (rolling: pushed forward at most once a day while you use the app) | Auto |
| `ipAddress`, `userAgent` | string? | The browser's IP address and browser name when the session was made (Better Auth reads the IP from the request headers; outside Vercel this is whatever the browser sent, so treat it as a hint, not proof) | No |
| `createdAt`, `updatedAt` | date | Timestamps | Auto |

**Rules**
- Deleted on logout; **all** of a user's sessions are deleted on password reset, suspension and account deletion. Changing your password deletes all your *other* sessions.
- The cookie cache is off: every request reads this collection, so a deleted session stops working immediately.

**Security notes (plain words)**
- Better Auth stores the session **token in plain text** (the cookie is the token + a signature). So anyone who can **read the database** could copy a token and act as that user until the session ends. That's why the database user/password (`MONGODB_URI`) must be protected like a master key: only in `.env` and Vercel settings, never shared, never in git. Same reasoning as the reset tokens in Q15.
- `ipAddress` and `userAgent` are **personal data** (DPDP). We keep them only as long as the session: the TTL index deletes expired sessions, and account deletion deletes all sessions.

**Indexes (required, phase A2, created by us, see 4.1):** unique `token` (every request finds its session by token); `userId` (log a user out everywhere); **TTL on `expiresAt`** with `expireAfterSeconds: 0` (MongoDB deletes a session soon after it expires, see §1.5).

#### 4.3 `account` (Better Auth)
**Purpose:** holds the **login credential** for a user. In V1 the only kind is email + password (`providerId: "credential"`), so each user has exactly one `account` document holding the **password hash**.

```js
{
  _id: ObjectId("67330c1a9f1e4b2a7c0d1e11"),
  accountId: "67330c1a9f1e4b2a7c0d1e01",
  providerId: "credential",
  userId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  password: "9f2c4e…:b71a0d…",   // scrypt hash, never the real password
  createdAt: ISODate("2026-11-12T04:30:00.000Z"),
  updatedAt: ISODate("2026-11-12T04:30:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` (`id`) | ObjectId | Account id | Auto |
| `accountId` | string | The id of the account at the provider. For `credential` it is the user's id | Auto |
| `providerId` | string | Always `credential` in V1 (no Google/social login, decision D1) | Auto |
| `userId` | ObjectId → `user` | Whose credential | Auto |
| `password` | string | **scrypt hash** of the password (§6.1): `<salt, 32 hex characters>:<key, 128 hex characters>` (seen in F08). Unreadable and irreversible | Auto |
| `accessToken`, `refreshToken`, `idToken`, `accessTokenExpiresAt`, `refreshTokenExpiresAt`, `scope` | | Better Auth fields for social logins. **Unused in V1** (missing or `null`) | No |
| `createdAt`, `updatedAt` | date | Timestamps | Auto |

**Rules:** written only by Better Auth (sign-up, change password, reset password). Never returned by any endpoint, never logged.

**Indexes (required, phase A2, created by us, see 4.1):** `{ userId: 1, providerId: 1 }`: find a user's password on login.

#### 4.4 `verification` (Better Auth)
**Purpose:** stores the **one-time password-reset links**: the ones emailed by "Forgot password?" (A7) and the ones an admin creates (I7) (F35). Better Auth would normally use it for email verification too, but V1 sends no verification emails.

```js
{
  _id: ObjectId("67331a009f1e4b2a7c0d0b01"),
  identifier: "reset-password:Ue2v1Hq8m4ZQk0b9yTzXc7nJr5pLw3sAdFgH6iKoEuY",   // SHA-256 of the token, not the token
  value: "67330c1a9f1e4b2a7c0d1e01",
  expiresAt: ISODate("2026-11-12T08:00:00.000Z"),
  createdAt: ISODate("2026-11-12T07:00:00.000Z"),
  updatedAt: ISODate("2026-11-12T07:00:00.000Z"),
  via: "email"
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` (`id`) | ObjectId | Row id | Auto |
| `identifier` | string | `reset-password:<SHA-256 of the token, base64url>` (review NICE 7). The token itself (32 random bytes, base64url, 43 characters) is only in the email or the admin's one-time answer, never stored | Auto |
| `value` | string | The user's id (hex) the link belongs to, as Better Auth itself would store it | Auto |
| `expiresAt` | date | Created + **1 hour** | Auto |
| `createdAt`, `updatedAt` | date | Timestamps | Auto |
| `via` | `email` \| `admin` | F35: where the link came from; only used for the `user.password_reset` audit entry | Auto |

**Rules:** one live link per user: an admin's new link deletes the user's older reset rows in the same transaction; an emailed link is inserted first and the older rows are deleted only **after the email was sent** (if sending fails, a Resend timeout too, only the new row is removed and the older link keeps working; review NICE 3). The row is deleted when used (A6 deletes it first, in its transaction); after 1 hour it's invalid. Only `active` or `suspended` accounts get or can use one: checked by a guarded write on the user inside the transaction (`status` in active/suspended, `updatedAt` set), so it conflicts with B3's status write (review NICE 4); closing an account (B3) also deletes its rows. The token is never stored, logged or shown again (see Q15).
**As built (F35):** written and read only by our code (`packages/db/src/password-reset.ts`), never by Better Auth: only its own reset endpoints would read `reset-password:` rows, and they are disabled (our route handler serves A6/A7). Lookups hash the incoming token. No migration: F35 is the first feature that writes these rows. "Delete the older rows" filters by `value` + the `reset-password:` prefix without an index of its own: the collection holds at most one live row per user and expired rows delete themselves, so a scan is cheap. **No new index** (if the collection ever grows, add `{ value: 1 }` with the setup script; never by hand on the real database).

**Indexes (required, created by us, see 4.1):** `identifier` (find a reset link); **TTL on `expiresAt`** with `expireAfterSeconds: 0` (expired links delete themselves). Created in phase A2 with the other Better Auth indexes, although the collection is first used in F35.

#### 4.5 `allowlist`
**Purpose:** the invite list for the private beta. Sign-up is refused unless the email is here. Admins manage it (F34); in F07 you add your own email with a small command.

```js
{
  _id: ObjectId("67330b009f1e4b2a7c0d0a01"),
  email: "priya@example.com",
  note: "Physics teacher, Pune (beta wave 1)",
  invitedBy: ObjectId("67330a009f1e4b2a7c0d0001"),
  createdAt: ISODate("2026-11-12T03:00:00.000Z"),
  signedUpUserId: ObjectId("67330c1a9f1e4b2a7c0d1e01")
}
```
Your own entry, added in F07 before any admin exists, looks like this (Q14): `{ email: "<your email>", invitedBy: null, note: "added by setup command", … }`.

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | ObjectId | Entry id | Auto |
| `email` | string, lowercased, ≤ 254 | The invited email | Yes |
| `note` | string ≤ 200 | Admin's note ("who is this?") | No |
| `invitedBy` | ObjectId? → `user` | The admin who added it. `null` for entries added by the setup command (F07, Q14) | Auto |
| `createdAt` | date | When it was added | Auto |
| `signedUpUserId` | ObjectId \| null → `user` | Set when this person signs up | No |

**Rules:** emails are lowercased before saving and before checking. Removing an entry stops future sign-ups only; an existing account is not affected (suspend it instead).

**As built (F34, 2026-12-02):** the admin page adds (I2, `invitedBy` = the admin, note trimmed ≤ 200) and removes (I3) entries, each in one transaction with an audit entry (`allowlist.added` / `allowlist.removed`, holding only the entry id, never the email). The list (I1) is newest first (`createdAt` desc, `_id` desc) with an email-prefix search; no new index (a small collection; the unique `email` index serves the duplicate check).

**Indexes:** unique `email` = an email can be invited only once.

#### 4.6 `rateLimits`
**Purpose:** short-lived counters behind "Too many attempts. Please wait 15 minutes". Each counter belongs to an IP address, a lowercased email or a user, and counts attempts in a fixed time window (API.md §3.7, e.g. 5 sign-in attempts per 15 minutes per IP and per email).

```js
{
  _id: "signin-email:sha256:3f9a…c21e:2026-11-12T04:30:00.000Z",
  count: 3,
  expiresAt: ISODate("2026-11-12T04:45:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | string | `<rule>:sha256:<sha256(subject) as hex>:<windowStart>` (e.g. `signup-ip:sha256:3f9a…:2026-11-12T04:30:00.000Z`). `rule` names the limit (e.g. `signin-ip`, `signin-email`, `create-project`); `subject` is the IP address, the lowercased email or the user id; `windowStart` is when this fixed window began. **No raw IP or email is stored**, only the hash | Auto |
| `count` | int | Attempts in this window so far | Auto |
| `expiresAt` | date | End of the window | Auto |

**Rules**
- **One collection for all limits, including login and sign-up** (Q13). Each request does one atomic "add 1, create if missing" (`updateOne` with `$inc` and `upsert`) and compares `count` with the limit. Fixed windows: e.g. 5 sign-ins per 15 minutes.
- Better Auth's own rate limiter is **turned off**: by default it keeps its counters in server memory, which is useless on Vercel (every function instance has its own memory).
- Counters disappear when their window ends (TTL), and the code ignores a counter whose `expiresAt` has passed (§1.5).
- The account lockout (`failedLoginCount`, `lockedUntil`) is stored on `user`, not here.
- **Which IP (F08):** on Vercel the IP comes from `X-Forwarded-For`, which Vercel writes itself. Anywhere else (your computer, a plain `next start`) that header is whatever the caller sent, so it is ignored and all requests share one counter (`untrusted-network`); a made-up address never buys extra attempts. The code: `packages/db/src/rate-limit.ts` (counters) and `apps/web/lib/auth/handler.ts` (which IP).
- A plain hash of an IP address could be guessed back by trying every IP; we accept that because a counter lives at most one hour.

**As built (F35):** the password-reset counters `reset-password-ip` (A6, 5 / 15 min), `reset-email-ip` (A7, 10 / hour), `reset-email-email-day` (A7, per lowercased email, known or not, per **India day**, midnight to midnight IST, the same day as the daily cap: a day-long window shifted by the rule's `offsetSeconds`; the limit is the admin's setting `emails.resetPerAddressPerDay`, default 3; hashed like every subject; earlier names during F35: `reset-email-email` (1 hour) and `reset-email-email-24h` (UTC day), never sharing ids with this one) and **the app-wide daily cap of reset emails**: one counter per India (IST) day, `_id: "reset-email-day:app:<YYYY-MM-DD>"`, `count` = emails really sent that day, `expiresAt` = the next midnight IST. It is read before A7 answers (at or above the admin's daily limit `emails.resetPerDayApp`, default 50 → 429; a limit lowered below today's count stops today's emails) and taken atomically before each email (`count < limit` in the filter; at the cap the upsert's duplicate `_id` is refused = full); a failed send gives the place back (`count − 1`).

**Indexes:** TTL on `expiresAt` (`expireAfterSeconds: 0`). The `_id` itself is the lookup key, so no other index is needed.

#### 4.7 `healthchecks` (temporary)
**Purpose:** F06 writes **one test record** and reads it back to prove the app can talk to your Atlas database. Its fields are decided in F06 (something like a message and a time); it never holds user data. **At the end of F06**, after you have seen the record in Browse Collections, the record is deleted and the empty `healthchecks` collection is dropped (Q16). Later health checks don't write anything: they send MongoDB's `ping` command (`db.command({ ping: 1 })`).

### Projects and storyboard (phase A3)

#### 4.8 `projects`
**Purpose:** one document per video project. It holds the idea, the language and voice, the **state** (where the project is in the 4-step flow) and **pointers** to the current storyboard version, the approved version, the current video and the running job. Think of it as the project's "header row".

```js
{
  _id: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  schemaVersion: 1,
  title: "How UPI payments work",
  language: "en",
  voiceGender: "female",
  input: { type: "topic", text: "How UPI payments work — from scanning the QR code to money reaching the shop", brainstormChoice: null },
  state: "storyboard_ready",
  currentPlanVersionId: ObjectId("67330e019f1e4b2a7c0d2b02"),
  approvedPlanVersionId: null,
  currentRenderId: null,
  activeJobId: null,
  stateVersion: 4,
  planRequestCount: 2,
  lastError: null,
  createdAt: ISODate("2026-11-12T05:00:00.000Z"),
  updatedAt: ISODate("2026-11-12T05:12:40.000Z"),
  archivedAt: null
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId` | ObjectId | Project id; owner (the user) | Auto |
| `schemaVersion` | int | Document shape version (§1.7) | Auto |
| `title` | string 1–120 | Until the storyboard arrives: the picked brainstorm idea's title, otherwise the idea text (over 120 characters cut at a word break, ending with "…"); then the plan's topic; the creator can rename | Yes |
| `titleSetByUser` | bool? | **F21 review:** `true` once the creator chose the title (C4 rename, or Edit idea with a `title`); Edit idea without a title sets it back to `false`. A finishing storyboard job keeps such a title instead of using the plan's topic. Missing (older projects) = `false` | No |
| `language` | `en` \| `hi` \| `hinglish` | Chosen on the Idea step. **Can't be changed later** (PRD decision #25: make a new project) | Yes |
| `voiceGender` | `female` \| `male` | Narrator voice; switchable on the storyboard | Yes |
| `input` | object | The idea: `type` (`topic` \| `notes` \| `brainstorm`), `text`, `brainstormChoice` (`{ subject, title, hook }` or null) | Yes |
| `state` | enum | `draft`, `planning`, `plan_failed`, `storyboard_ready`, `generating`, `generate_failed`, `video_ready`, `scheduled`, `publishing`, `published`, `publish_failed`, `archived` (ARCHITECTURE §7.2) | Yes |
| `currentPlanVersionId` | ObjectId? → `planVersions` | The storyboard version on screen | No |
| `approvedPlanVersionId` | ObjectId? → `planVersions` | The version with a valid approval #1; reset to null by any storyboard change | No |
| `currentRenderId` | ObjectId? → `renders` | "The video" (latest successful render). **F23:** kept when a storyboard change (D3/D4/D5/D7) moves the project back to `storyboard_ready`, and while a new video is made or fails: the older video stays until a new one is ready | No |
| `activeJobId` | ObjectId? → `jobs` | The one job running for this project, or null | No |
| `stateVersion` | int ≥ 1 | +1 on every change. Stops two browser tabs from overwriting each other (`STALE_VERSION`, §7.3) | Auto |
| `planRequestCount` | int 0–limit | How many of the **20 plan + revision requests** this project has used: +1 per plan job attempt that sends a Gemini request (C2's job, each E2 retry; F15), per accepted revision (D5) and (F29) per AI caption suggestion (H1, counted once right before its first Gemini request, in one atomic update that also requires `video_ready` with that video). Increased in the same transaction, and only if still below the limit (Q7) | Auto |
| `lastError` | `{ code, message, at }`? | Plain-language error shown to the creator | No |
| `createdAt`, `updatedAt` | date | Timestamps | Auto |
| `archivedAt` | date? | When it was archived (soft delete, §6.6) | No |
| `stateBeforeArchive` | enum? | The state it had before archiving (API C5) | No |
| `captionDraftSeq` | int? | **F29 review.** The newest H7 save's `clientSeq`; a save whose number isn't higher is skipped (a late request) | No |
| `captionSuggestingUntil`, `captionSuggestingId` | date?, ObjectId? | **F29 review.** The 60 s lease of a running AI caption suggestion, taken in the same atomic update that counts the request (only when missing or expired) and removed by that request when it ends (`$unset`, only with its own id). While it is live, H1 answers `409 suggestion_in_progress` | No |
| `captionDraft` | `{ text, updatedAt, source }`? | **F29.** The Instagram caption being written on Step 4: `text` = caption + hashtags in one text (0–2,200 characters, counted as Unicode code points), `updatedAt`, `source` `ai` (saved by H1, an AI suggestion: caption + blank line + hashtags) or `edited` (saved by H7, the creator's typing). Missing = nothing saved yet (the page then asks the AI once). Not part of the project's state: saving it never changes `stateVersion` or `updatedAt` | No |

**Rules**
- Idea text length: topic 3–300, notes 20–5,000, brainstorm 3–300 characters (after trimming and NFC). `brainstormChoice` only when `type = brainstorm`.
- **Since F15:** C2 saves a new project in state `planning` with `planRequestCount: 0` and its queued `plan` job (API.md C2). Projects saved by F12 before F15 stay in state `draft` with `planRequestCount: 0` and no job. Code: `packages/db/src/projects.ts`, `packages/db/src/plan-jobs.ts`.
- **`planRequestCount` is enforced since F15:** a plan job attempt adds 1 when it sends its FIRST Gemini request (in the same transaction that counts the request on the job, only while below 20; `reservePlanRequest`). A job that never reached Gemini, or a Try again that reuses a saved answer, adds nothing. At 20, E2 answers `429` and a job that reaches Gemini fails with `QUOTA_EXCEEDED` (API.md E2, §10.1).
- **F29 `captionDraft`:** written only by `saveCaptionDraft` (H7, with the `clientSeq` condition) and `saveAiCaptionDraft` (H1; with `onlyIfEmpty` only into an empty box) in `packages/db/src/caption-drafts.ts`, with the owner in the filter and only while `state = video_ready`; single-document conditional updates (no transaction needed). `countCaptionRequest` counts and takes the lease in one `findOneAndUpdate`. No index: it is read with the project by `_id`. Kept when the video or storyboard later changes (the creator reviews it on Step 4 before publishing; approval #2 in F30 hashes the exact caption).
- At most **one active job** per project: `activeJobId` is set with a conditional update ("only if it is currently null").
- **F23 (founder decision, 2026-11-15): the video after a storyboard change.** D3 (narration edit), D4 (voice), D5 (a revision that succeeds) and D7 (undo/restore) set `state = storyboard_ready` and leave `currentRenderId` as it is: the old video stays "the video", shown on its My videos card with an "Older version" note (its render's `planVersionId` is no longer `currentPlanVersionId`), until a new `generate` job succeeds and points `currentRenderId` to the new render. A failed or cancelled video job leaves it untouched too. D8 on a version that already has a video points `currentRenderId` back to that render (`video_ready`).
- Every change needs the caller's `stateVersion`; a mismatch changes nothing.

**Indexes**
- `{ ownerId: 1, state: 1 }`: the tabs (Drafts, Ready, Scheduled, Published).
- `{ ownerId: 1, updatedAt: -1, _id: -1 }` (**F21**): the My videos pages (API.md C1) sort by `updatedAt` and then `_id` (the tie-breaker, so pages never skip or repeat a card). This index serves that whole sort; the tabs filter on `state` on the way. Create it with `npm run db -- indexes --feature F21 --apply`.
- No index on `activeJobId`: an earlier version of ARCHITECTURE §8.3 listed a sparse one, but it isn't needed. A job already stores its `projectId`, so "which project does this job belong to?" is a lookup by `_id`.

#### 4.9 `jobs`
**Purpose:** one document per piece of **background work**: making a storyboard (`plan`), applying a change request (`revise`), making the video (`generate`), re-rendering after a caption fix (`caption`), or publishing (`publish`). It stores the progress you see on screen ("Recording narration · scene 3 of 6") and lets a failed job **resume** without paying for finished steps again. It replaces the prototype's `manifest.json`.

```js
{
  _id: ObjectId("67330f109f1e4b2a7c0d3c03"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  schemaVersion: 1,
  type: "generate",
  inputRef: { planVersionId: ObjectId("67330e019f1e4b2a7c0d2b02") },
  state: "running",
  attempt: 1,
  stages: [
    { name: "approve", status: "succeeded", startedAt: ISODate("2026-11-12T05:40:01.000Z"), endedAt: ISODate("2026-11-12T05:40:01.200Z"), attempts: 1, error: null },
    { name: "speech",  status: "running",   startedAt: ISODate("2026-11-12T05:40:01.300Z"), endedAt: null, attempts: 1, error: null }
    // … compile, render, validate (pending)
  ],
  progress: { stage: "speech", percent: 24, message: "Recording narration · scene 3 of 6" },
  error: null,
  needsInput: null,
  result: null,
  idempotencyKey: "gen:67330e019f1e4b2a7c0d2b02",
  inngestRunId: "01JCXJZ8Y6V5T4S3R2Q1P0N9M8",
  cancelRequestedAt: null,
  createdAt: ISODate("2026-11-12T05:40:00.000Z"),
  updatedAt: ISODate("2026-11-12T05:40:19.000Z"),
  startedAt: ISODate("2026-11-12T05:40:01.000Z"),
  finishedAt: null
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId`, `projectId` | ObjectId | Job id; owner; project | Auto |
| `type` | `plan` \| `revise` \| `generate` \| `caption` \| `publish` | What kind of work | Yes |
| `inputRef` | `{ planVersionId?, revisionId?, postId? }` | What the job works on | Yes |
| `state` | `queued` \| `running` \| `succeeded` \| `failed` \| `needs_input` \| `cancelled` | Overall status (ARCHITECTURE §7.3) | Yes |
| `attempt` | int ≥ 1 | +1 on each retry | Auto |
| `stages` | list of `{ name, status, startedAt, endedAt, attempts, error }` | One entry per step; status `pending` \| `running` \| `succeeded` \| `failed` \| `skipped` \| `cancelled` | Yes |
| `progress` | `{ stage, percent 0–100, message }` | What the progress bar shows | Yes |
| `error` | `{ code, message, retryable }`? | Why it failed; `retryable` → show **Retry** | No |
| `needsInput` | `{ reason, message, sceneId }`? | When the creator must change something (e.g. video longer than 90 s). F18: a revise job whose answer changed nothing (`clarification_needed`) | No |
| `result` | `{ planVersionId?, renderId?, revisionId?, postId? }`? | What the job produced | No |
| `idempotencyKey` | string, unique, **required** | Stops duplicate jobs from double-clicks. One format per job type (Q6): `plan:{projectId}:{inputHash}`, `rev:{revisionId}`, `gen:{planVersionId}`, `cap:{captionOverrideSetId}`, `pubjob:{postId}`. Also used as the Inngest event id of the first attempt | Yes |
| `inputHash` | string (64 hex) | **Plan jobs (F15):** sha256 of the idea the job plans from (type, text, picked brainstorm choice, language, voice). An E2 retry after an Edit idea updates it and the key. **Revise jobs (F18):** sha256 of base version, scope, scene and message | Plan, revise |
| `event` | `{ id, sentAt, lastTriedAt }` | **F15:** the Inngest event that starts the current attempt (`id` = the key, or `{jobId}:retry:{attempt}`), when it was handed to Inngest and when that was last tried (for the stuck-job rule, API.md §8.5) | Yes |
| `voice` | `{ cacheKeys: string[], characters, sentKeys: string[], period: { user, app } }`? | **Generate jobs (F23; code review 2026-11-16):** every ElevenLabs request is counted BEFORE it is sent. `cacheKeys` = recordings reserved up front and **not sent yet** (each covers ONE request; removed when it is sent); `sentKeys` = recordings this job has sent at least once (any later request is counted again); `characters` = all characters this job counted; `period` = the months `cacheKeys` were counted in (the creator's month in their timezone, e.g. `"2026-11"`, and the app's UTC month): in another month they cover nothing and are reserved again. Older jobs without `sentKeys`/`period` simply have no valid reservation | Generate |
| `render` | `{ renderId, startedAt }`? | **Generate jobs (F23):** the render attempt in progress; every attempt gets a NEW `renderId` (its own R2 folder); cleared when the job ends | Generate |
| `planner` | `{ attempt, inputHash, planVersionId, requests, answers[] }`? | **Plan and revise jobs (F15, F18): the checkpoint.** `requests` = Gemini requests made in this attempt (counted before sending, at most 4); `answers` = each answer as soon as it arrives `{ n (1 first, 2 repair), text, model, finishReason, usage, valid, issueCount }`; `planVersionId` = the id the saved version gets. A re-run step or a retry for the same idea reuses a saved answer instead of asking again | Plan |
| `queuedAt` | date | When the job last became `queued` (C2 or E2), for the stuck-job rule | Yes |
| `inngestRunId` | string? | Link to the run in the Inngest dashboard (for debugging) | No |
| `cancelRequestedAt` | date? | Set when the creator presses Cancel; the job stops between steps | No |
| `createdAt`, `updatedAt`, `startedAt`, `finishedAt` | date | Timestamps | Auto |

**Caption jobs (F25, as built):** key `cap:{captionOverrideSetId}`, `inputRef { planVersionId (the video's storyboard version), renderId (the video the fixes were made on), captionOverrideSetId }`, `inputHash` = sha256 (hex) of the set's fixes. Stages `compile` → `render` → `validate`; progress "Waiting to start…", "Updating captions…", "Rendering · N%", "Checking the video…", "Saving your video…", "Your captions are fixed.". Uses `render` like a generate job (every attempt a new `renderId`), never `voice`. `result.renderId` on success. Ending failed or cancelled puts the project back to `video_ready` (the previous video stays current). Shares the one render queue and its stuck-job rule with generate jobs. Code: `packages/db/src/caption-fixes.ts`.

**Generate jobs (F23):** key `gen:{planVersionId}`, `inputRef.planVersionId`, `inputHash` = the version's plan hash (hex). Stages `approve` → `speech` → `compile` → `render` → `validate`; progress "Waiting to start…" (queued), "Recording narration · scene N of M", "Timing animations…", "Adding captions…", "Rendering · N%", "Checking the video…", "Saving your video…", "Your video is ready.". `result.renderId` on success. Code: `packages/db/src/generate-jobs.ts`.

**Rules:** every job **must** have an `idempotencyKey` (a missing key would count as `null` in the unique index, so only one such job could ever exist). Only one active job per project (`projects.activeJobId`). A retry keeps the same job, adds 1 to `attempt`, and skips finished stages (no repeated paid calls). Jobs never create approvals. **F15:** every write of the background function is conditional on "still running this attempt", so a late write of an older attempt or of a job the stuck-job rule already failed changes nothing. `planner.answers[].text` is the model's answer (the storyboard JSON, not what the creator typed) and stays on the job. **Created in F15** (`packages/db/src/jobs.ts`, `plan-jobs.ts`).

**Indexes**
- unique `idempotencyKey`: the same job can't be created twice.
- `{ projectId: 1, createdAt: -1 }`: a project's jobs, newest first.
- `{ state: 1, updatedAt: 1 }`: the "stuck job" sweeper finds jobs running with no update for 30 minutes.

#### 4.10 `planVersions` (insert-only)
**Purpose:** every version of a storyboard. The AI's first plan is version 1; every narration edit, voice switch or AI revision adds a **new** version. Old versions are never changed, which makes **Undo** safe and makes approvals trustworthy: an approval points to one exact, unchangeable version.

```js
{
  _id: ObjectId("67330e019f1e4b2a7c0d2b02"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  schemaVersion: 1,
  versionNumber: 2,
  parentVersionId: ObjectId("67330d5f9f1e4b2a7c0d2b01"),
  source: "ai_revision",
  plan: {
    schemaVersion: 1, topic: "How UPI payments work", language: "en", voicePreset: "indian-english-female",
    audience: "…", learningObjective: "…", sources: [], warnings: [],
    scenes: [ /* 3–10 scenes: narration, objects, events (API.md §11.2) */ ]
  },
  planHash: "sha256:5d7a0c9e1f3b4a6d8c2e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0d2e4f6a8b0c",
  validation: { valid: true, issues: [], warnings: [] },
  stats: { sceneCount: 6, wordCount: 176, estimatedSeconds: 70.4 },
  plannerUsage: { model: "gemini-3.6-flash", promptTokens: 9100, outputTokens: 2600, thinkingTokens: 1800, attempts: 1 },
  createdAt: ISODate("2026-11-12T05:12:40.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId`, `projectId` | ObjectId | Version id; owner; project | Auto |
| `versionNumber` | int | 1, 2, 3… per project | Auto |
| `parentVersionId` | ObjectId? → `planVersions` | The version this one was made from (null for version 1) | No |
| `source` | `ai_plan` \| `ai_revision` \| `user_edit` \| `caption_edit` | Who made it. `caption_edit` is reserved, not used in V1 (API A-7) | Yes |
| `plan` | object | The full storyboard, exactly the code contract (PIPELINE_DESIGN §5, API.md §11.2) | Yes |
| `planHash` | string `sha256:…` | Fingerprint of the plan. Any change gives a different hash | Yes |
| `validation` | `{ valid, issues[], warnings[] }` | Result of the plan checks | Yes |
| `stats` | `{ sceneCount, wordCount, estimatedSeconds }` | Shown on the storyboard. Same names as the code (`PlanStats` in `packages/pipeline/src/planning/semantic-validation.ts`, Q4) | Yes |
| `plannerUsage` | `{ model, promptTokens, outputTokens, thinkingTokens, attempts }` | The AI call that made it (for AI-made versions) | No |
| `createdAt` | date | When it was made | Auto |

**Rules**
- **Insert-only.** Never updated, never deleted (except account deletion).
- A version is saved **even if it fails validation** (so no typing is lost); it just can't be approved until fixed.
- `plan.ownerId`, `plan.projectId`, `plan.versionId` are set by code, never by the AI.
- **Hero objects (F22b, 2026-11-15):** each narration block may carry `hero` (one name from the hero catalog, `packages/pipeline/src/planning/hero-catalog.ts`): the big object shown while that block is spoken. The planner writes it; `null` means the planner said "none" (no hero fits: the scene's icon is shown in a medallion for that block). It is **optional and left out when absent**, like an object's `icon`, so plans saved before F22b are unchanged, keep their `planHash` and still render (the timeline compiler then picks heroes from keywords). A narration edit (D3) that changes a block's words removes its `hero` (the keyword fallback picks from the new words). No `schemaVersion` change. Adding or changing a hero is a plan change (new hash, approval #1 needed again).
- **No copy of the plan in R2** (decision in F22): MongoDB holds every version, and the render step reads the plan from here. ARCHITECTURE §9 no longer has a `plans/` key.
- **F15:** the AI's first plan is saved only when it is valid (an answer still invalid after the one repair fails the job with `PLAN_INVALID`, PRD decision #24b); `parentVersionId` is `null` for `ai_plan`; `versionNumber` = the project's highest + 1, in the same transaction that points the project at it. **Created in F15** (`packages/db/src/plan-versions.ts`).
- **F17, F19 (`user_edit`):** a narration edit (D3: the edited blocks of one scene, together, as ONE version) or voice switch (D4) copies the current version's plan with the new `versionId`/`parentVersionId`, applies the change, runs the same plan validator as the AI's plans and saves it in ONE transaction with the project's pointers (`currentPlanVersionId`, `approvedPlanVersionId = null`, `stateVersion + 1`, and `voiceGender` for D4). Saved even when invalid. `plannerUsage: null`. Undo/restore (D7) adds no version. Until F30, D3/D4/D5/D7 are refused while the project is `scheduled` or `publish_failed` (F30 adds the post invalidation in the same transaction, then allows them). Code: `packages/db/src/storyboard-edits.ts`.
- **F18 (`ai_revision`):** saved by the `revise` job only when valid and only when at least one scene changed; `parentVersionId` = the version the request was made on. Code: `packages/db/src/revisions.ts`.

**Indexes**
- unique `{ projectId: 1, versionNumber: -1 }`: no two "version 3"s in one project; also lists versions newest first.
- `{ ownerId: 1, projectId: 1 }`: owner-scoped lookups.

#### 4.11 `revisions`
**Purpose:** the revision chat. One document per change request the creator types ("make it shorter", "explain scene 2 better"), with the AI's reply and which version it produced.

```js
{
  _id: ObjectId("67330e009f1e4b2a7c0d4d01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  schemaVersion: 1,
  stage: "storyboard",
  scope: "project",
  sceneId: null,
  message: "Make it shorter and simpler for college students",
  basePlanVersionId: ObjectId("67330d5f9f1e4b2a7c0d2b01"),
  resultPlanVersionId: ObjectId("67330e019f1e4b2a7c0d2b02"),
  status: "succeeded",
  assistantReply: "Shortened to 6 scenes (about 70 s) and simplified the bank steps.",
  diff: { changedSceneIds: ["scene-hook", "scene-flow"], addedSceneIds: [], removedSceneIds: ["scene-settlement"], narrationChanged: true },
  jobId: ObjectId("67330e009f1e4b2a7c0d3c02"),
  createdAt: ISODate("2026-11-12T05:11:58.000Z"),
  updatedAt: ISODate("2026-11-12T05:12:40.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId`, `projectId` | ObjectId | Revision id; owner; project | Auto |
| `stage` | `storyboard` \| `video` | Asked from step ② or step ③ | Yes |
| `scope` | `project` \| `scene` | Whole video or one scene | Yes |
| `sceneId` | string? | The scene, when `scope = scene` | No |
| `message` | string 3–500 | What the creator asked | Yes |
| `basePlanVersionId` | ObjectId → `planVersions` | The version it started from | Yes |
| `resultPlanVersionId` | ObjectId? → `planVersions` | The new version, on success | No |
| `status` | `pending` \| `succeeded` \| `failed` \| `rejected` | `rejected` = unclear or unsafe request; the AI asks a question instead | Yes |
| `assistantReply` | string? | The AI's short answer or follow-up question | No |
| `diff` | `{ changedSceneIds[], addedSceneIds[], removedSceneIds[], narrationChanged }`? | What changed (for highlighting) | No |
| `jobId` | ObjectId → `jobs` | The `revise` job doing the work | Yes |
| `createdAt`, `updatedAt` | date | Timestamps | Auto |

**Rules:** each accepted revision counts toward the **20 plan + revision requests per project** (with the first plan and each plan retry after an Edit idea). A revision can't change the project language.

**As built (F18):** D5 inserts the revision (`pending`) and its queued `revise` job in ONE transaction with the project's `activeJobId`. The 20-request count happens when the job's attempt sends its first Gemini request (`reservePlanRequest`, as for F15's Try again), not at acceptance; D5 refuses at 20. The job finishes in ONE transaction: `succeeded` (with `resultPlanVersionId`, `diff`, and a short `assistantReply` built by code, e.g. "Done. I changed scene 3. Now 6 scenes, about 70 seconds."), `rejected` (the answer changed no scene: `assistantReply` asks what to change, no new version, job `needs_input`), or `failed` (the storyboard stays as it was; E2 Try again puts it back to `pending`). The language stays the project's (code-owned plan field). Code: `packages/db/src/revisions.ts`. **Created in F18.** Index: `npm run db -- indexes --feature F18 --apply`.

**Indexes:** `{ projectId: 1, createdAt: -1 }`: the chat history, newest first.

#### 4.12 `storyboardApprovals` (insert-only)
**Purpose:** **approval #1**. Proof that the creator clicked "Approve & generate" on one exact storyboard version. The video job checks it before spending money on narration and rendering.

```js
{
  _id: ObjectId("67330f109f1e4b2a7c0d5e01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  schemaVersion: 1,
  planVersionId: ObjectId("67330e019f1e4b2a7c0d2b02"),
  planHash: "sha256:5d7a0c9e1f3b4a6d8c2e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0d2e4f6a8b0c",
  approvedBy: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  approvedAt: ISODate("2026-11-12T05:40:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | ObjectId | Approval id | Auto |
| `ownerId`, `projectId` | ObjectId | Owner; project | Auto |
| `planVersionId` | ObjectId → `planVersions` | The approved version | Yes |
| `planHash` | string | The approved version's fingerprint: binds the approval to the exact plan | Yes |
| `approvedBy` | ObjectId → `user` | Who approved (always the owner) | Yes |
| `approvedAt` | date | When | Yes |

**Rules:** created **only** by the signed-in creator through D8. Background jobs, admins and the AI can never create one. Any new storyboard version has no approval, so it must be approved again.

**As built (F20):** D8 checks (current version, same `planHash`, `validation.valid`, no job, `stateVersion`) and, in ONE transaction, inserts the approval (or reuses this exact version's existing one, e.g. after an undo), writes an `auditLogs` entry (`storyboard.approved`) and sets `projects.approvedPlanVersionId`. **No `generate` job and no `usageCounters` videos +1 until F23**: the project stays `storyboard_ready` with `approvedPlanVersionId === currentPlanVersionId`, the state F23's D8 continues from (it then creates the job without a second approval). Code: `packages/db/src/storyboard-approvals.ts`. **Created in F20.** Index: `npm run db -- indexes --feature F20 --apply`.

**Indexes:** unique `planVersionId` = a version can be approved only once (approving it again reuses the same approval).

#### 4.13 `idempotencyKeys`
**Purpose:** remembers recent important button clicks for **24 hours**. Each click sends a random key; if the same key arrives again (a double-click, a network retry), the server replays the first answer instead of creating a second project, job or post (API.md §6).

```js
{
  _id: ObjectId("67330d5e9f1e4b2a7c0d0c01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  key: "9b2f4c1e-7d3a-4e8b-a1c5-2f6d8e0b4a71",
  fingerprint: "sha256:0c4e…9a1f",
  status: "done",
  lockedUntil: null,
  responseStatus: 202,
  responseBody: { /* the original answer, replayed on a repeat */ },
  createdAt: ISODate("2026-11-12T05:00:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId` | ObjectId | Record id; whose click | Auto |
| `key` | string 8–128 | The `Idempotency-Key` header sent by the browser | Yes |
| `fingerprint` | string | `sha256` of method + path + body: proves the repeat is the same request | Yes |
| `status` | `in_progress` \| `done` | `in_progress` while the first request is still running | Yes |
| `lockedUntil` | date? | Only while `in_progress`: now + **~60 s**. If the first request crashed, the marker would block the key forever; after `lockedUntil` the marker counts as **abandoned** and the next request with the key may run it again | No |
| `lockId` | string? | Only while `in_progress`: a new random value for **every** check-in, also for a takeover of an abandoned marker. Saving the answer and releasing the record both require it, so a slow first request can neither overwrite nor delete the record of the request that took over (F12 review) | Auto |
| `responseStatus`, `responseBody` | int, object | The saved answer, once `done` | When done |
| `createdAt` | date | When the key was first seen | Auto |

**Rules:** scoped per user. A key reused with a different request body → `IDEMPOTENCY_KEY_REUSED`. A repeat while `in_progress` (and before `lockedUntil`) → `IDEMPOTENCY_IN_PROGRESS`. Server errors (5xx) are not saved (the record is removed, only by the request that owns it), so the client can retry.

**Abandoned lock (corrected in the F12 review).** After `lockedUntil` a repeat may take the marker over, while the first request may in fact still be running (e.g. a slow transaction). Two runs of the same click must then not both take effect:
- Actions that write in a transaction (C2 create project; later D5, D8, F4, H2 …) save their answer on the record **inside that transaction**, filtered on their own `lockId`. If nothing matches, another request owns the click now: the action throws and the **whole transaction rolls back** (no project, no counted quota). C2 then answers `409 IDEMPOTENCY_IN_PROGRESS`; a retry gets the winner's saved answer.
- The domain keys (`jobs.idempotencyKey`, `posts.publishKey`, unique approvals, API.md §6 "Second layer") stay as a further guard for jobs and posts. They would **not** stop a second project, which is why C2 relies on the in-transaction check above.
- Code: `packages/db/src/idempotency.ts`.

**Indexes:** unique `{ ownerId: 1, key: 1 }`; TTL on `createdAt` with `expireAfterSeconds: 86400` (24 hours).

#### 4.14 `usageCounters`
**Purpose:** counts for the daily limits shown as "Videos today: 1 of 3". API.md mentions it twice: creating a project adds 1 to the projects counter (C2) and approving a storyboard adds 1 to the videos counter (D8).

**Limits it supports (API.md §10.1):** 5 projects per user per day, 3 videos (accepted `generate` jobs) per user per day, reset at midnight in the user's timezone. **Caption fixes never count** toward the 3/day. Retries and reusing an existing video don't count either.

**In plain words: the voice limit is the one that really matters.** Each user may use **3,000 narration characters per month** (ARCHITECTURE §23: "ElevenLabs characters per user per month | 3,000"; API.md §10.1: "ElevenLabs characters per user per month | 3,000 | Reserved before each speech call"). One video needs about **1,000 characters** of narration (ARCHITECTURE §25.4: "ElevenLabs (~1,000 characters)"). So each user can make **about 3 voiced videos per month**, and the "3 videos per day" limit will rarely be reached. Re-using recorded narration (§4.18) and caption fixes don't use characters; re-recording after a narration edit uses characters only for the changed scenes.

```js
{
  _id: ObjectId("67330d5e9f1e4b2a7c0d0d01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  kind: "videos",
  period: "2026-11-13",
  count: 1,
  expiresAt: ISODate("2026-11-21T18:30:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId` | ObjectId | Record id; whose count | Auto |
| `kind` | `videos` \| `projects` \| `voiceChars` \| `brainstorms` \| `appVoiceChars` | What is counted (`brainstorms`: C7 requests, F14; `appVoiceChars`: the app-wide voice guard, F23) | Yes |
| `period` | string | The day (`"2026-11-13"`) for `videos`/`projects`/`brainstorms`, the month (`"2026-11"`) for `voiceChars`, **in the user's timezone** | Yes |
| `count` | int | Used so far in this period (characters for `voiceChars`) | Yes |
| `expiresAt` | date | A week after the period ends; old counters then delete themselves | Yes |

**Rules (Q7)**
- Increased inside the same transaction as the action (C2, D8; `voiceChars` when characters are reserved), with one atomic "add, create if missing" on `{ ownerId, kind, period }`, and only if the result stays within the limit.
- **Counting starts in F12** (projects) and grows with each feature. The **projects** limit (5 per day) is also **enforced since F12** (C2 answers `429 QUOTA_EXCEEDED` and saves nothing), because the check costs nothing and protects the paid storyboard calls coming in F15. The other limits are enforced as their actions arrive (videos: F20/F27; voice characters: F23/F27).
- **`brainstorms` (F14, 30 per day):** C7 saves nothing else, so there is no transaction: one atomic update "add 1 where `count < 30`, create the counter if missing" (`packages/db/src/brainstorm.ts`, `countBrainstormWithinLimit`). At the limit the filter matches nothing and the insert hits the unique index (E11000) = full, nothing added; two first brainstorms of the day at the same moment can also hit E11000, and the retry then adds to the new counter. Counted before the AI call; a busy or refused answer still counts. The 10 per hour are a `rateLimits` counter (4.6).
- Code: `packages/db/src/usage-counters.ts` (`addUsageWithinLimit` adds 1, and if that goes over the limit the caller throws so the transaction rolls the +1 back; two clicks at the same moment write the same counter, so MongoDB makes one of them wait and retry, and it sees the new count).
- The **20 plan + revision requests per project** are not here: they are `projects.planRequestCount` (4.8), because they never reset.
- **F23, videos and voice characters (counted and enforced):** `videos` +1 inside D8's transaction when it accepts a NEW video job (3 a day). `voiceChars` (3,000 a month, the creator's month) and the **app-wide guard** `appVoiceChars` (9,000 a month for the whole app, `APP_VOICE_CHARACTERS_PER_MONTH`; ONE counter with `ownerId` = `000000000000000000000000`, which no user has, and `period` = the UTC month) are increased together, in ONE transaction, when the video job reserves the characters of all the narration it still has to record, BEFORE its first ElevenLabs call (`reserveVoice`); a provider retry is reserved again. Never refunded. D8/E2 only read them (the check before starting). Code: `packages/db/src/generate-jobs.ts`.

**Indexes:** unique `{ ownerId: 1, kind: 1, period: 1 }`; TTL on `expiresAt` (`expireAfterSeconds: 0`).
**Warning:** the daily limits (projects and brainstorms) rely on the unique index. Without it, two first requests of the day can create two counters and each count from 0, so the limit can be passed. Apply the F12 indexes before using the app (`npm run db -- indexes --feature F12 --apply`).

#### 4.15 `providerUsage`
**Purpose:** a record of every paid call: Gemini (AI planner), ElevenLabs (voice), Vercel Sandbox (rendering), Meta (free, logged for completeness). It feeds the spend ceilings and the admin "spend" page, and later tells us the real cost per video.

```js
{
  _id: ObjectId("673310019f1e4b2a7c0d9101"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  jobId: ObjectId("67330f109f1e4b2a7c0d3c03"),
  schemaVersion: 1,
  provider: "elevenlabs",
  operation: "tts_with_timestamps",
  model: "eleven_multilingual_v2",
  units: { promptTokens: 0, outputTokens: 0, characters: 214, renderSeconds: 0 },
  estCostInr: 1.9,
  status: "final",
  outcome: "ok",
  latencyMs: 4210,
  at: ISODate("2026-11-12T05:40:20.000Z")
}
```

A C7 brainstorm call (F14) has no `projectId`/`jobId`:
```js
{ _id: ObjectId("…"), ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"), schemaVersion: 1, provider: "gemini", operation: "brainstorm", model: "gemini-3.1-flash-lite",
  units: { promptTokens: 559, outputTokens: 537, characters: 0, renderSeconds: 0 }, estCostInr: 0, status: "final", outcome: "ok", latencyMs: 3254, at: ISODate("2026-11-13T10:00:00.000Z") }
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId` | ObjectId | Record id; whose usage | Auto |
| `projectId`, `jobId` | ObjectId? | Which project/job caused it. **Not set** (field absent) when there is none, e.g. brainstorm | No |
| `provider` | `gemini` \| `elevenlabs` \| `vercel-sandbox` \| `meta` | Which service | Yes |
| `operation`, `model` | string | What was called | Yes |
| `units` | `{ promptTokens, outputTokens, characters, renderSeconds }` | How much was used. Gemini `outputTokens` = answer + thinking tokens (both are billed as output) | Yes |
| `estCostInr` | number | Estimated cost in rupees. **Rule (F14): what we actually pay, so `0` while on Gemini's free tier**; the tokens are always stored, so a paid-tier price can be applied later (price table with the spend ceilings, F27) | Yes |
| `status` | `reserved` \| `final` \| `failed` | `reserved` = written before the call with the estimate; `final` = the call finished, real units filled in; `failed` = the call failed (kept with the units the provider still billed, usually 0) | Yes |
| `outcome` | string? | How the call ended (null while `reserved`). Brainstorm: `ok`, `invalid_output` (answer failed our check), `unsuitable` (model said no safe video), `rejected` (safety block), `busy`, `timeout`, `error` (F14). Storyboard planner (`operation: "plan"`, with `projectId` and `jobId`, F15): `ok`, `invalid_output` (failed plan validation), `rejected`, `busy`, `timeout`, `error`. **Narration (F23, code review):** `provider: "elevenlabs"`, `operation: "tts_with_timestamps"`, with `projectId` and `jobId`, one row per request (each provider retry its own row), `units.characters` = the characters sent (reserved) / billed (`final`; a broken answer, `invalid_output`, keeps its characters: it may have been billed), `estCostInr: 0` on the free plan; outcomes `ok`, `invalid_output`, `busy`, `timeout`, `quota`, `error`. **Instagram caption (F29):** `provider: "gemini"`, `operation: "caption"`, with `projectId` (no job: H1 is synchronous), one row per request (retries and the repair included), outcomes as brainstorm, a failed one with `errorCode` | Yes (null while reserved) |
| `latencyMs` | int? | From sending the request to its end (null while `reserved`) (F14) | Yes (null while reserved) |
| `errorCode` | string? | **F26:** why a failed Gemini storyboard (`plan`) or change (`revise`) request failed, as a short fixed code built from the HTTP status, Google's status word and fixed labels, e.g. `transient 503 UNAVAILABLE`, `quota 429 RESOURCE_EXHAUSTED`, `transient timeout`, `bad-response no-candidates` (`planErrorCode`, max 80 chars). Never the provider's free text (it could quote the storyboard). Only on failed rows written since F26 | No |
| `at` | date | When | Yes |

**Rules:** written **before** the call (`status: reserved`) and finalized after (`final` or `failed`), so a crash can't hide spending: a `reserved` row still counts toward the ceilings. **One row per provider request**: each retry and each repair is its own row. **Never stores what the creator typed** (no subject, prompt or answer text). Kept 12 months (ARCHITECTURE §22; see Q10 for account deletion). **TODO F27** (spend ceilings): a row left `reserved` (the server stopped mid-call) counts toward the ceilings forever; F27 adds a cleanup that marks `reserved` rows older than e.g. 15 minutes as `failed` (outcome `abandoned`), keeping their estimate. **Created in F14** (C7 brainstorm calls; `packages/db/src/provider-usage.ts`).

**Indexes:** `{ at: -1 }` (totals by time), `{ ownerId: 1, at: -1 }` (one user's usage), `{ provider: 1, at: -1 }` (per service).

**As built (F34, read only, 2026-12-02):** the admin **API costs** tab (I13–I15) reads this collection: totals per service and per operation, per user, and the call log, for today / this month / the last 30 days / a chosen month (India time). Two amounts: **paid now** = the stored `estCostInr`; **on paid plans** = the stored units priced when read with `packages/db/src/price-list.ts` (no field is added or changed). A model missing from the price list is shown as "price unknown", never ₹0. Rows without `ownerId` (anonymized at the erase, §6.7) still count and show as "Deleted user". The users list (I4) shows each user's cost this month. **No new index:** the summary and the per-user table filter on `at` (index `at`), the call log on `provider` + `at` (index `provider_at`), the users list on `ownerId` + `at` (index `ownerId_at`). Nothing writes Meta calls here yet (the Meta card counts `provider: "meta"` rows, today none).

#### 4.16 `auditLogs`
**Purpose:** a short history of **important actions**: storyboard approved, post approved/published, Instagram connected/disconnected, password reset link created, admin actions, account deleted. Useful for "who did this and when?" questions.

```js
{
  _id: ObjectId("673310209f1e4b2a7c0d9201"),
  schemaVersion: 1,
  actorId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  action: "storyboard.approved",
  subject: { type: "planVersion", id: ObjectId("67330e019f1e4b2a7c0d2b02") },
  data: { projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10") },
  at: ISODate("2026-11-12T05:40:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | ObjectId | Entry id | Auto |
| `actorId` | ObjectId → `user` | Who did it | Yes |
| `action` | string | e.g. `storyboard.approved`, `post.published`, `instagram.connected`, `account.deleted` | Yes |
| `subject` | `{ type, id }` | What it was done to | Yes |
| `data` | object | Extra details, **redacted** (no tokens, passwords or secrets). Ids inside it are stored as ObjectId, like everywhere else | No |
| `at` | date | When | Yes |

**Rules:** append-only. No automatic expiry in V1. On account deletion the entries are **anonymized**, not deleted (§6.7).
**As built (F34):** admin changes (founder decision: changes, not page views): `allowlist.added` / `allowlist.removed` (`actorId` = the admin, `subject: { type: "allowlist", id }`, no email), `user.suspended` (`data.reason`), `user.reactivated`, `account.restored` (`data.via: "admin"` with the admin or manager as `actorId`, or `"ops_cli"` with `actorId: null`), `user.role_changed` (I16, F34 round 2: `actorId` = the admin, `data: { from, to }` with the roles `creator` / `manager` / `admin`, no email; only when the role really changes), `user.made_admin` (`actorId: null`, `data.via: "ops_cli"`); `subject: { type: "user", id }` for the user actions. `actorId` is whoever made the change, a manager too (managers can do every change except the role). The admin page reads the latest `user.suspended` entry of a user (I5) without an index (a small collection, read for one user at a time).
**As built (F35, settings):** `settings.updated` (I12; `actorId` = the admin, `subject: { type: "settings", id: "global" }`, `data: { from: { emails: {…} }, to: { emails: {…} } }` with only the changed fields). **F36:** the same entry for every section (`from: { limits: { videosPerUserPerDay: 3 } }, to: { limits: { videosPerUserPerDay: 4 } }`, only changed fields), and `admin.job_retried` (I9; `actorId` = the admin, `subject: { type: "job", id }`, `data: { ownerId, projectId, jobType, attempt }` with the attempt the retry starts), written in the retry's own transaction.
**As built (F35):** `user.password_reset_email_sent` (`actorId: null`, the email was asked for anonymously; no address, no token), `user.password_reset_link_created` (I7, `actorId` = the admin, no token) and `user.password_reset` (A6, `actorId` = the user, `data.via: "email" | "admin"`); `subject: { type: "user", id }`.
**As built (F28):** also `instagram.connected` and `instagram.disconnected` (`subject: { type: "instagramConnection", id }`, no token). **As built (F20):** the first entry type is `storyboard.approved` (`subject: { type: "planVersion", id }`, `data: { projectId, approvalId }`), written in the D8 transaction. Created in F20.

**Indexes:** none in V1 (Q8). Nothing on screen searches it yet; add one when the admin page needs it.

#### 4.17 `settings` (one global document)
**Purpose:** the admin's control panel values: limits, spend ceilings, AI models, enabled voices and a maintenance switch. There is exactly **one** document. The app caches it for 60 seconds.

```js
{
  _id: "global",
  version: 3,
  maintenance: { active: false, message: null },
  limits: { videosPerUserPerDay: 3, projectsPerUserPerDay: 5, planRequestsPerProject: 20, voiceCharactersPerUserPerMonth: 3000 },
  ceilings: { elevenLabsCharactersPerMonth: 9000, geminiRequestsPerDay: 400, sandboxRenderMinutesPerDay: 240, spendInrPerDay: 1000 },
  models: { planner: "gemini-3.6-flash", speech: "eleven_multilingual_v2" },
  voices: { enabledPresets: ["indian-english-male", "indian-english-female", "hindi-male", "hindi-female", "hinglish-male", "hinglish-female"] },
  updatedAt: ISODate("2026-11-12T03:00:00.000Z"),
  updatedBy: ObjectId("67330a009f1e4b2a7c0d0001")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | string, always `"global"` | Fixed id: the app always reads `{ _id: "global" }`, so there can never be a second settings document | Auto |
| `version` | int | +1 on every save; two admins can't overwrite each other | Auto |
| `maintenance` | `{ active, message ≤ 300 }` | Pauses all changes (reads still work) | Yes |
| `limits` | object | Per-user limits (ranges in API.md I12) | Yes |
| `ceilings` | object | Global monthly/daily ceilings | Yes |
| `models` | `{ planner, speech }` | Which AI models to use | Yes |
| `voices.enabledPresets` | list (not empty) | Which voice presets creators can pick | Yes |
| `updatedAt`, `updatedBy` | date, ObjectId | Last change and by which admin | Auto |

**Rules:** only admins change it (I12); the change is audit-logged. Never holds API keys (those are environment variables).

**As built (F35, founder 2026-12-02): only the `emails` section so far**; F36 adds `maintenance`, `limits`, `ceilings`, `models` and `voices` to the same document. Code: `packages/db/src/settings.ts`.
```js
{
  _id: "global",
  version: 2,
  emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 },
  updatedAt: ISODate("2026-12-02T10:00:00.000Z"),
  updatedBy: ObjectId("67330a009f1e4b2a7c0d0001")
}
```
| Field | Type | Meaning | Default |
|---|---|---|---|
| `emails.resetPerAddressPerDay` | int 1–10 | Password-reset emails one email address may ask for (A7) per India day (midnight to midnight IST), counted the same for addresses with and without an account | 3 |
| `emails.resetPerDayApp` | int 0–100 | Password-reset emails the whole app sends per India day; **0 switches reset by email off** (A7 `503 EMAIL_RESET_OFF`); 100 = Resend's free daily limit | 50 |

- **No document yet** (nobody saved) → `version: 0` and the defaults; a missing or out-of-range stored field → its default. A7 uses `readSettingsOrDefaults`: if the read fails, the defaults (and a log line).
- **No cache** (unlike the 60 s planned above): A7 is rare and rate limited, so it reads the document on every request and a save applies at once. F36 may add the cache when hotter paths (every generation) read it.
- **Saving (I12):** ONE transaction: the conditional write on `version` (the version the page read → +1; the first save inserts `version: 1`; two first saves at the same moment: the second one's insert hits a write conflict inside its transaction, MongoDB retries it, the retry reads version 1 ≠ the expected 0 → `409 STALE_VERSION`) + audit `settings.updated` (§4.16). Another admin's save in between → `409 STALE_VERSION`. The same values → nothing written, no audit.
- The per-IP limit of A7 (10 / hour) is fixed in code, not a setting.

**As built (F36, founder 2026-12-04/07): `maintenance`, `limits` and `ceilings`** join `emails` in the same document (no migration: a section never saved reads as its defaults). `models` and `voices` stay in `.env` (founder decision 1), and `ceilings.sandboxRenderMinutesPerDay` is not built (renders run on the founder's server).
```js
{
  _id: "global",
  version: 5,
  emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 },
  maintenance: { active: false, message: null },
  limits: { videosPerUserPerDay: 3, projectsPerUserPerDay: 5, planRequestsPerProject: 20, voiceCharactersPerUserPerMonth: 3000 },
  ceilings: { elevenLabsCharactersPerMonth: 9000, geminiRequestsPerDay: 400, spendInrPerDay: 100 },
  updatedAt: ISODate("2026-12-07T10:00:00.000Z"),
  updatedBy: ObjectId("67330a009f1e4b2a7c0d0001")
}
```
| Field | Type | Meaning | Default |
|---|---|---|---|
| `maintenance.active` | bool | On: every signed-in page shows the banner, and NEW AI / video work is refused (`503 MAINTENANCE`: C2, D5, D8, E2, C7, H1, I9) for everyone, staff included; viewing, downloading, publishing and caption fixes keep working | false |
| `maintenance.message` | string ≤ 300 or null | The admin's optional text in the banner (trimmed; empty → null) | null |
| `limits.videosPerUserPerDay` | int 0–50 | Videos a creator may start per day (their timezone) | 3 |
| `limits.projectsPerUserPerDay` | int 0–100 | Projects a creator may create per day | 5 |
| `limits.planRequestsPerProject` | int 1–200 | AI requests per project (storyboards, changes, AI captions together; never resets) | 20 |
| `limits.voiceCharactersPerUserPerMonth` | int 0–1,000,000 | Voice characters a creator may use per month | 3,000 |
| `ceilings.elevenLabsCharactersPerMonth` | int 0–1,000,000 | Voice characters for the whole app per UTC month (was the constant `APP_VOICE_CHARACTERS_PER_MONTH`, still the default) | 9,000 |
| `ceilings.geminiRequestsPerDay` | int 0–100,000 | Gemini requests for the whole app per India day, counted from `providerUsage` | 400 |
| `ceilings.spendInrPerDay` | int 0–100,000 | Rupees for the whole app per India day (the sum of `providerUsage.estCostInr`) | 100 |

- **Read on every check, no cache** (`readSettings` by `_id`; `readAppLimits` in `packages/db/src/app-limits.ts`): C2, D5, D8, E2, H1 and the workers' quota messages read the limits (inside their transaction where they count), so a save applies to the next request. One small read by `_id`; a cache can come later if it ever shows up in timings. Brainstorms a day (30) stay a fixed constant. `USAGE_LIMITS` / `APP_VOICE_CHARACTERS_PER_MONTH` remain only as the defaults.
- Lowering a limit below today's use just means it is reached (nothing is undone). A ceiling of 0 pauses new AI / video work at once.
- The daily app limits are a check before the work starts, not a reservation: requests already past it can go slightly over (API.md §10.2).

**Indexes:** none needed (one document).

### Video (phase A4)

#### 4.18 `speechArtifacts` (reusable, per owner)
**Purpose:** one document per **recorded narration clip** (one scene, one voice). The audio file is in R2; this document holds its keys and a **reuse key** (`cacheKey`). If the same text is recorded with the same voice again, the existing clip is reused, so we don't pay ElevenLabs twice.

```js
{
  _id: ObjectId("67330f2a9f1e4b2a7c0d6a01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  schemaVersion: 1,
  cacheKey: "sha256:4b1f…e90a",
  sceneId: "scene-flow",
  firstProjectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  voiceId: "<voice id from server config>",
  model: "eleven_multilingual_v2",
  settings: { /* voice settings used for the call */ },
  audioKey: "users/67330c1a9f1e4b2a7c0d1e01/speech/4b1f…e90a/audio.mp3",
  alignmentKey: "users/67330c1a9f1e4b2a7c0d1e01/speech/4b1f…e90a/alignment.json",
  normalizedAlignmentKey: "users/67330c1a9f1e4b2a7c0d1e01/speech/4b1f…e90a/alignment.normalized.json",
  durationMs: 9420,
  characters: 214,
  status: "ready",
  createdAt: ISODate("2026-11-12T05:40:20.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId` | ObjectId | Clip id; owner | Auto |
| `cacheKey` | string | Hash of narration + pronunciation mapping + voice + model + settings + format + seed | Yes |
| `sceneId`, `firstProjectId` | string, ObjectId | Where it was first recorded | Yes |
| `voiceId`, `model`, `settings` | | The exact voice setup. The voice id is never sent to the browser | Yes |
| `audioKey`, `alignmentKey`, `normalizedAlignmentKey` | string | R2 file keys: audio and word timings | Yes |
| `durationMs`, `characters` | int | Clip length; characters billed | Yes |
| `status` | `pending` \| `ready` \| `failed` | Recording state | Yes |
| `audio` | Binary? | **F23 (code review):** the paid MP3 bytes (about 100–250 KB), saved in the same write as `response`, BEFORE any upload; `$unset` once the files are in R2 (`ready`). Lets a retry, a Try again or another job of the owner upload the recording instead of paying ElevenLabs again | No |
| `createdAt` | date | When | Auto |

**Rules**
- **Reuse never crosses owners**: Priya's clip is never used in another user's video, even with identical text.
- A **retry after a failed recording updates the same document** (`status: failed` → `pending` → `ready`) instead of adding a new one: the unique `{ ownerId, cacheKey }` index allows only one document per recording setup.

**As built (F23): the speech lock** (ARCHITECTURE §9; `packages/db/src/speech-artifacts.ts`). Extra fields: `claim { jobId, attempt, at }` (who is recording it now; null otherwise), `response` (the provider's answer: request, both alignments, audio SHA-256, characters; saved BEFORE the files are uploaded, cleared when `ready`), `audioSha256` (checked when the audio is downloaded for a render), `paidByJobId`, `error { message, at }`, `updatedAt`, `readyAt`. `durationMs` comes from the alignment (the decoded length is measured again at every render). `cacheKey` is `sha256:<hex>` (its hex part is in the R2 keys).
1. The worker claims the document with a conditional insert (`$setOnInsert` with `upsert` on `{ ownerId, cacheKey }`) BEFORE any ElevenLabs call. Found `ready` → reused (free). A `failed` one → taken over at once (its saved answer and bytes, if any, are kept and used). A `pending` claim → taken over by its own job at once **only when the answer is saved**; without a saved answer only when older than 10 minutes, **even by the same job** (its first run may still be calling ElevenLabs, e.g. Inngest re-running a step). Otherwise the step waits 60 s (`step.sleep`, no retry used up) and looks again, up to 12 times (past the 10 minutes). `updatedAt` guards the takeover. 10 minutes stays above the longest time a request can be in flight before its answer is saved (3 tries × 120 s + 2 waits × 60 s = 8 min).
2. After the call: the answer AND the paid bytes (`audio`) are saved here in ONE write (a few quick tries); then `audio.mp3`, `alignment.json` (the full answer) and `alignment.normalized.json` go to R2 create-only (a few quick tries each; R2 refusing ends the job at once); then `status: ready` and `audio` is removed.
3. A re-run, a Try again or another job of the owner that finds a saved answer uploads its bytes (or, when the audio is already in R2 with the same SHA-256, just the timing files): **no second call, ever**. Only an answer saved before this rule (no bytes) whose audio never reached R2 is recorded again (counted again).
4. A job that ends (failed, cancelled, needs input, stuck) releases its `pending` claims: they become `failed` (answer and bytes kept), so no other job waits for them. If ElevenLabs answers AFTER that (the job ended while the request was in flight), the answer and bytes are still saved on that released document (`failed`, no claim, no answer yet; its status is left as it is) and that run stops: the next job uploads them, no second call (second review, 2026-11-16).

**Indexes:** unique `{ ownerId, cacheKey }`: one clip per owner per exact recording setup.

#### 4.19 `renders`
**Purpose:** one document per **video version**. The MP4, thumbnail and timing files are in R2; this document holds their keys, which storyboard version and narration clips were used, the automatic quality checks, and the MP4's fingerprint (`mp4Sha256`) that approval #2 is bound to. Earlier successful versions are never deleted.

```js
{
  _id: ObjectId("67330f109f1e4b2a7c0d6f01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  schemaVersion: 1,
  planVersionId: ObjectId("67330e019f1e4b2a7c0d2b02"),
  planHash: "sha256:5d7a0c9e1f3b4a6d8c2e0f1a3b5c7d9e1f2a4b6c8d0e2f4a6b8c0d2e4f6a8b0c",
  renderNumber: 1,
  speech: [ { sceneId: "scene-flow", speechArtifactId: ObjectId("67330f2a9f1e4b2a7c0d6a01") } ],
  captionOverrideSetId: null,
  timelineKey: "users/…/renders/67330f109f1e4b2a7c0d6f01/timeline.json",
  captionsKey: "users/…/renders/67330f109f1e4b2a7c0d6f01/captions.json",
  mp4Key: "users/…/renders/67330f109f1e4b2a7c0d6f01/output.mp4",
  thumbnailKey: "users/…/renders/67330f109f1e4b2a7c0d6f01/thumbnail.jpg",
  previewFrameKeys: ["users/…/renders/67330f109f1e4b2a7c0d6f01/frames/1.png"],
  renderInputHash: "sha256:c2d4…7f10",
  mp4Sha256: "sha256:9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d",
  qa: { /* resolution, fps, duration, audio track, frame count checks */ },
  status: "ready",
  metrics: { renderMs: 268000, sandboxMs: 301000, bytes: 18734120, durationMs: 73000, frames: 2190 },
  error: null,
  createdAt: ISODate("2026-11-12T05:40:59.000Z"),
  readyAt: ISODate("2026-11-12T05:46:10.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId`, `projectId` | ObjectId | Render id; owner; project | Auto |
| `planVersionId`, `planHash` | ObjectId, string | The exact storyboard version used | Yes |
| `renderNumber` | int | Video version 1, 2, 3… per project | Auto |
| `speech` | list of `{ sceneId, speechArtifactId }` | Which narration clip each scene used | Yes |
| `captionOverrideSetId` | ObjectId? → `captionOverrides` | Caption fixes applied, if any | No |
| `timelineKey`, `captionsKey`, `mp4Key`, `thumbnailKey`, `previewFrameKeys[]` | string | R2 file keys | Yes when ready |
| `renderInputHash` | string | Fingerprint of everything that goes into the render; identical input → reuse the existing video | Yes |
| `mp4Sha256` | string | Fingerprint of the finished MP4 (API.md §9) | Yes when ready |
| `qa` | object | Machine checks: 1080×1920, 30 fps, duration, audio track, frames | No |
| `status` | `pending` \| `rendering` \| `validating` \| `ready` \| `failed` | Render state | Yes |
| `metrics` | `{ renderMs, sandboxMs, bytes, durationMs, frames }` | Speed and size | No |
| `error` | `{ code, message }`? | Why it failed | No |
| `createdAt`, `readyAt` | date | Started; finished | Auto |

**Rules:** the R2 key layout is built by code from ids only, never from user or AI input. Only `ready` renders can be played, downloaded or published.

**As built (F23)** (`packages/db/src/renders.ts`, written by `completeGenerateJob` in `generate-jobs.ts`): a render document is inserted **only when the video is ready**, in the same transaction that points the project's `currentRenderId` to it, so `status` is always `ready` and failed or cancelled attempts never take a video number (the attempt in progress is `jobs.render.renderId`; every attempt gets a new `renderId`, i.e. its own R2 folder). Extra field `qaKey` (the MP4 checks in R2). `previewFrameKeys: []` (no preview frames yet). `metrics { renderMs, bundleMs, bytes, durationMs, frames }` (no `sandboxMs`: rendered on this computer, F23 decision 3). `renderInputHash` = sha256 of the plan hash, the recordings and the music switch (reusing an identical render by it comes later). `mp4Sha256` is also saved on the R2 object; publishing (F30) must check it before sending the video to Instagram.

**As built (F25):** a caption fix inserts a new render the same way (only when ready, the next `renderNumber`, in the transaction that makes it the project's video, `completeCaptionJob`), with `captionOverrideSetId` set, the SAME `speech[]` (the same recordings) and `planVersionId` as the video it fixed, and `renderInputHash` = sha256 of the plan hash, recordings, music switch **and the fixes** (without fixes it is exactly the F23 hash). Its `captions.json` carries `originalText` on each fixed phrase. API F2 reads it.

**As built (F24):** read only, by the Step 3 review screen and API F1/F3 (`listProjectRenders`, `findProjectRender` in `renders.ts`): always filtered by `ownerId` **and** `projectId`; F1 sorts by `renderNumber` desc (served by the F23 index `projectId_renderNumber_unique`). No new index.

**Indexes**
- unique `{ projectId, renderNumber }`: no two "video 2"s in a project.
- `{ ownerId: 1, projectId: 1 }`: owner-scoped list.
- `{ ownerId: 1, renderInputHash: 1 }`: find an identical earlier render to reuse.

#### 4.20 `captionOverrides`
**Purpose:** the creator's **caption text fixes** (e.g. "NPCI" spelled the way they like), applied without re-recording the narration. Each save creates a **new set** = the previous set's fixes + the new ones; the render that uses it points to it with `captionOverrideSetId`.

```js
{
  _id: ObjectId("67330fa09f1e4b2a7c0d7b01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  schemaVersion: 1,
  basePlanVersionId: ObjectId("67330e019f1e4b2a7c0d2b02"),
  overrides: [ { sceneId: "scene-flow", phraseIndex: 1, text: "to NPCI — the national switch" } ],
  createdAt: ISODate("2026-11-12T06:02:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId`, `projectId` | ObjectId | Set id; owner; project | Auto |
| `basePlanVersionId` | ObjectId → `planVersions` | The storyboard version the fixes belong to | Yes |
| `overrides` | list of `{ sceneId, phraseIndex, text 1–200 }` | Replacement caption text per phrase | Yes |
| `createdAt` | date | When the set was saved | Auto |

**Rules:** each (scene, phrase) appears once per set; Hindi text must be Devanagari and Hinglish Roman. Caption fixes **don't count** toward the 3 videos/day. Kept across visual-only revisions (PIPELINE_DESIGN §5).

**Indexes:** none in V1 (Q8). A set is always reached through `renders.captionOverrideSetId` (a lookup by `_id`).

**As built (F25)** (`packages/db/src/caption-fixes.ts`): created by API F4 in ONE transaction with its `caption` job (DATABASE §7.2 row 7, without the post part: posts come with F30). Extra fields: `baseRenderId` (the video the creator fixed) and, in each override, `originalText` (the phrase's text as the compiler made it from the narration; the render checks it, so a fix is never put on another phrase). A save = the previous set's fixes, **only if that set belongs to the same storyboard version** (`basePlanVersionId` = the video's `planVersionId`), + the new edits; a later edit of the same phrase replaces the earlier one; an edit back to the narration's own text removes the fix. **Fixes belong to their storyboard version (founder, 2026-11-16):** a new storyboard version (narration edit, voice switch, revision) starts with no fixes, so this collection is NOT "kept across visual-only revisions" yet. Insert-only. No index (Q8); no usage counter is touched.

### Instagram (phase A5)

#### 4.21 `instagramConnections`
**Purpose:** the creator's connected **Instagram professional account** and the **encrypted** access token ByteReel uses to publish. One per user.

```js
{
  _id: ObjectId("6733101a9f1e4b2a7c0d7a01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  schemaVersion: 1,
  igUserId: "17841400000000001",
  username: "physics.with.priya",
  accountType: "MEDIA_CREATOR",
  profilePictureUrl: "https://scontent.cdninstagram.com/v/t51.2885-19/profile_example.jpg",
  accessToken: { ciphertext: "q8V0…Zx==", iv: "M2l…w==", tag: "pQ9…A==", keyVersion: "1" },
  tokenExpiresAt: ISODate("2027-01-11T06:10:00.000Z"),
  lastRefreshedAt: ISODate("2026-11-12T06:10:00.000Z"),
  connectedAt: ISODate("2026-11-12T06:10:00.000Z"),
  revokedAt: null,
  scopes: ["instagram_business_basic", "instagram_business_content_publish"],
  status: "active"
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId` | ObjectId | Connection id; owner | Auto |
| `igUserId` | string | Instagram's id for the account | Yes |
| `username`, `accountType`, `profilePictureUrl` | string | Shown as "Publishing to @username". `accountType` must be `BUSINESS` or `MEDIA_CREATOR` | Yes / Yes / No |
| `accessToken` | `{ ciphertext, iv, tag, keyVersion }` | The token, **encrypted** (§6.2). Removed when disconnected | Yes while active |
| `tokenExpiresAt`, `lastRefreshedAt` | date | Tokens last ~60 days and are refreshed daily when < 10 days remain | Yes |
| `connectedAt`, `revokedAt` | date | When connected; when disconnected | Auto / No |
| `scopes` | list of strings | Permissions granted | Yes |
| `status` | `active` \| `expired` \| `revoked` \| `error` | Can we publish? | Yes |

**Rules:** the token is never returned to the browser, never logged. Disconnecting removes the token and invalidates `scheduled` and `publish_failed` posts. Connecting a *different* Instagram account invalidates them too.

**Indexes**
- unique `ownerId`: **one connection per user**.
- unique partial `igUserId` where `status = "active"`: **one ByteReel user per Instagram account**. A second user trying to connect the same account gets `INSTAGRAM_ACCOUNT_IN_USE` (PRD decision #24d). The index also catches two people finishing at the same moment.
- `{ status: 1, tokenExpiresAt: 1 }`: the daily refresh job finds tokens about to expire.

**As built (F32, 2026-11-28)** (`packages/db/src/instagram-token-renewal.ts`; ARCHITECTURE §17.6): no new field. The daily job reads `{ status: "active", accessToken exists, tokenExpiresAt < now + 10 days }` (the F28 index `status_tokenExpiresAt`) and, per connection due (> 24 h since `lastRefreshedAt`), saves the renewed `accessToken` (new IV, same AAD binding), `tokenExpiresAt`, `lastRefreshedAt` with a write **conditional on the old ciphertext + IV and `status: "active"`** (a racing caller or a reconnect wins; the loser writes nothing). A dead token or one past its end → `status: "expired"` (same condition) + one `instagram_reconnect` notification + audit, in one transaction; the token is kept until Disconnect or a reconnect replaces it. Posts are not touched. Dead = Meta code 190 or 102 only (code review SHOULD 1). At most 900 connections per daily run (`RENEWAL_RULES.batch`, NICE 3). G4 Disconnect marks the unread `instagram_reconnect` notifications read in its transaction (NICE 4). Audit actions: `instagram.token_refreshed` (`data: { igUserId, tokenExpiresAt, by: "system" }`), `instagram.token_expired` (`data: { igUserId, reason: "token_invalid" | "token_past_end", by: "system" }`); `actorId` is the owner (the job acts for them). Test only: the stand-in keeps `refresh:<igUserId>` (`mode`) and `refreshcalls:<igUserId>` (`count`) documents in `e2eFakeInstagram` (bytereel_test).

**As built (F28, 2026-11-22):** code `packages/db/src/instagram-connections.ts` (owner-scoped: every filter has `ownerId`) and `token-crypto.ts`. Connect (G3) is ONE transaction: check that no OTHER user has this `igUserId` `active` → insert, or replace the user's own document (same `_id`, `connectedAt`/`lastRefreshedAt` = now, `revokedAt: null`, `status: active`) → audit `instagram.connected` (`subject: { type: "instagramConnection", id }`, `data: { igUserId, username, accountType, reconnected, sameAccount }`, never the token). A duplicate key on `igUserId` (two users at the same moment) → `INSTAGRAM_ACCOUNT_IN_USE`; a duplicate on `ownerId` (the same user twice at once) is tried once more. Disconnect (G4) is ONE transaction: `$unset accessToken`, `status: revoked`, `revokedAt`, audit `instagram.disconnected`; already revoked → nothing written. `accessToken`: AES-256-GCM, a new 12-byte IV each time, 16-byte tag, base64 fields, `keyVersion` = `TOKEN_ENCRYPTION_ACTIVE_VERSION`, and **bound to its record** with the additional authenticated data `${ownerId}:${igUserId}` (code review 2026-11-22: a ciphertext copied into another document can't be decrypted; the refresh job (F32) and publishing (F30) must pass the same value). `scopes` = what Instagram granted (a token without `instagram_business_content_publish` is never saved); `[]` when Instagram sent no list. `accountType` is stored upper case. **Not yet:** post invalidation (no posts before F30; `TODO(F30)` in the code). Indexes (names `ownerId_unique`, `igUserId_active_unique` with `partialFilterExpression: { status: "active" }`, `status_tokenExpiresAt`): `npm run db -- indexes --feature F28 --apply`, **before the first real connect** (the "one account per user, both ways" rule relies on both unique ones).

#### 4.22 `posts`
**Purpose:** one document per **publish or schedule request**. It contains **approval #2**: a snapshot of exactly what the creator approved (which video, its fingerprint, which Instagram account, which caption). The publish job checks this snapshot right before posting; if anything changed, it does not publish.

```js
{
  _id: ObjectId("673310209f1e4b2a7c0d8b01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  schemaVersion: 1,
  renderId: ObjectId("67330fa09f1e4b2a7c0d6f02"),
  connectionId: ObjectId("6733101a9f1e4b2a7c0d7a01"),
  caption: "Ever wondered how ₹20 reaches the chaiwala in 2 seconds? 👇\n\n#UPI #DigitalIndia",
  mode: "scheduled",
  scheduledAt: ISODate("2026-11-13T13:30:00.000Z"),
  approval: {
    id: ObjectId("673310209f1e4b2a7c0d8e01"),
    renderId: ObjectId("67330fa09f1e4b2a7c0d6f02"),
    mp4Sha256: "sha256:1f2e3d4c5b6a79880a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f",
    connectionId: ObjectId("6733101a9f1e4b2a7c0d7a01"),
    igUserId: "17841400000000001",
    captionHash: "sha256:7b3c9d1e5f2a4b6c8d0e1f3a5b7c9d2e4f6a8b0c1d3e5f7a9b2c4d6e8f0a1b3c",
    approvedBy: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
    approvedAt: ISODate("2026-11-12T06:20:00.000Z")
  },
  publishKey: "pub:67330d5e9f1e4b2a7c0d2a10:67330fa09f1e4b2a7c0d6f02:6733101a9f1e4b2a7c0d7a01:673310209f1e4b2a7c0d8e01",
  state: "scheduled",
  jobId: ObjectId("673310209f1e4b2a7c0d3c05"),
  igContainerId: null, igMediaId: null, permalink: null,
  attempts: 0, nextAttemptAt: null, lastError: null, publishedAt: null,
  createdAt: ISODate("2026-11-12T06:20:00.000Z"),
  updatedAt: ISODate("2026-11-12T06:20:00.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId`, `projectId` | ObjectId | Post id; owner; project | Auto |
| `renderId`, `connectionId` | ObjectId | Which video, which Instagram connection | Yes |
| `caption` | string 1–2,200 | Caption + hashtags (≤ 30 hashtags) | Yes |
| `mode` | `now` \| `scheduled` | Publish now or later | Yes |
| `scheduledAt` | date? (UTC) | 10 min to **7 days** ahead, on a 5-minute step (F31, founder 2026-11-26; was 75 days); shown in India time (IST) | When scheduled |
| `approval` | `{ id, renderId, mp4Sha256, connectionId, igUserId, captionHash, approvedBy, approvedAt }` | **Approval #2 snapshot.** `id` is a new approval id for **every** approval | Yes |
| `publishKey` | string, unique | `pub:{projectId}:{renderId}:{connectionId}:{approvalId}`: at most **one post document per approval**. *(Corrected 2026-11-26, F30 code review: the key alone does not stop a second reel; the post's state, the `media_publish` claim and the unconfirmed-attempt rule do, see "As built (F30)".)* | Yes |
| `state` | `draft` (reserved) \| `scheduled` \| `publishing` \| `outcome_unknown` \| `published` \| `publish_failed` \| `approval_invalidated` \| `cancelled` | Post status (ARCHITECTURE §7.4) | Yes |
| `jobId` | ObjectId? → `jobs` | The `publish` job | No |
| `igContainerId`, `igMediaId`, `permalink` | string? | Instagram's ids and the public link once posted | No |
| `attempts`, `nextAttemptAt` | int, date? | Retry bookkeeping | Auto |
| `lastError` | `{ code, message, at }`? | Plain-language reason it failed | No |
| `publishedAt`, `createdAt`, `updatedAt` | date | Timestamps | Auto |

**Rules (the hard rule: nothing publishes without approval)**
- A post is created **only** by the creator through H2. Jobs, admins and the AI can never create an approval.
- **Any change requested on the project** (revision, narration edit, voice switch, undo, caption fix), disconnecting or switching the Instagram account, Meta's deauthorize callback, suspending the user, or a new render moves a post that is **`scheduled` or `publish_failed`** to `approval_invalidated` **at the moment the change is requested**, in the same transaction (§7). Why `publish_failed` too: a failed post can be retried (H6, admin I9), and a retry must never publish with an approval that no longer matches. Archiving the project and deleting the account move both states to `cancelled` instead. Re-approving creates a new approval id, so a new `publishKey`.
- The publish job uses **conditional updates** ("move to `publishing` only if the post is still `scheduled`"), so a change made at the last second can't slip through. The real guard is the post's **`state`** plus the full re-check below, not `approval.renderId`: the approval snapshot never changes on a post, so checking it against itself proves nothing. Every change moves the post out of `scheduled`/`publish_failed` in the same transaction, so the `state` filter catches it.
- **The full re-check** (right before posting, and in every retry, H6 and I9) also requires: the project is **not archived**, the owner's `user.status` is **`active`**, the project's `currentRenderId` is still `approval.renderId`, and the project's `currentPlanVersionId` and `approvedPlanVersionId` still equal that render's `planVersionId`. Any difference → no publish.
- `captionHash` is computed by the server; `igUserId` is copied from the connection.

**Indexes**
- unique `publishKey`: one post document per approval (not, by itself, "never posts twice": see "As built (F30)").
- `{ ownerId: 1, createdAt: -1 }`: the user's posts, newest first.
- `{ state: 1, scheduledAt: 1 }`: find scheduled posts that are due. **Open item for F30/F31:** a post can be scheduled up to 75 days ahead, and the publish job waits with Inngest's `sleepUntil`. Check the Inngest **free plan's maximum sleep** before F31. If it is shorter than 75 days, a small cron uses this index to start posts that are due. *(Settled in F31: the window is 7 days, Inngest's free-plan sleep limit, so no cron is needed; the index stays for a later sweep/admin view.)*
- unique partial `projectId` where `state` is `scheduled`, `publishing` or `outcome_unknown`: **one live post per project** (API A-14; see Q5).

**As built (F31 "Schedule a post", 2026-11-26/27).** No new collection, field or index (`posts.mode`, `posts.scheduledAt` and `{ state, scheduledAt }` already existed).
- **H2 Schedule** (§7.2 row 9): post `scheduled` (`mode: "scheduled"`, `scheduledAt` UTC, `attempts: 0`), its `publish` job `queued` (`progress.message` "Scheduled for Sat 28 Nov, 7:00 PM IST"), project `scheduled` with **`activeJobId: null`** (the sleeping job is not the project's active job, so changes stay allowed and cancel the approval at once). The window (now + 10 min to now + 7 days) and the 5-minute step are refused, never rounded.
- **The wake** (`wakeScheduledPost`, `packages/db/src/scheduled-posts.ts`), ONE transaction, conditional on the post still being `scheduled`: post → `publishing` (`attempts` +1), project `scheduled` (no active job, same `stateVersion`) → `publishing` with `activeJobId` = the job (+1), job `queuedAt` = now and `inngestRunId` (the run that woke it; `startPublishAttempt` refuses a scheduled post's first attempt for any other run, code review MUST 1). Every attempt-1 run of a scheduled post goes through the wake, whatever the post's state. Otherwise nothing is sent; a still-`queued` job of a post that is no longer `scheduled` → `cancelled`.
- **Missed** (`SCHEDULE_MISSED`, not retryable): a post still `scheduled` more than 1 hour after `scheduledAt` → post `publish_failed` (`lastError`), job `failed`, project `scheduled` → `publish_failed` (+1, only while it has no active job), notification `post_failed` (missed words), audit `post.missed` (`via: job | read`), ONE transaction. Found by the job when it wakes late, or at read time by the stuck-job rule (which never fails a sleeping scheduled job for waiting, and re-sends its start event only if it was never handed over).
- **Changes / archive:** `invalidateOpenPosts` and `cancelOpenPosts` also mark a `scheduled` post's waiting job `cancelled` (`cancelWaitingPublishJobs`: only `queued` publish jobs) in the same transaction.
- **H5** (§7.2 row 10, as planned): post `scheduled`/`approval_invalidated` → `cancelled` (conditional), the waiting job → `cancelled`, project → `video_ready` (+1, only while `scheduled`/`publish_failed` with no active job), audit `post.cancelled`; already `cancelled` → nothing written.
- **Caption box:** `CAPTION_EDIT_STATES` (H1, H7) now also has `scheduled`; a saved text that differs from a still-`scheduled` post's approved caption cancels that approval (the `publish_failed` rule).

#### 4.23 `publishAttempts`
**Purpose:** the paper trail of every call ByteReel made to Instagram for a post (PRD §7). If a post fails or a creator asks "did it post?", this shows each step and Instagram's answer.

```js
{
  _id: ObjectId("673310a09f1e4b2a7c0d8c01"),
  postId: ObjectId("673310209f1e4b2a7c0d8b01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  schemaVersion: 1,
  step: "create_container",
  request: { /* redacted: no token */ },
  response: { /* redacted */ },
  outcome: "ok",
  at: ISODate("2026-11-13T13:30:05.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `postId`, `ownerId` | ObjectId | Entry id; post; owner | Auto |
| `step` | `create_container` \| `poll` \| `publish` \| `reconcile` | Which call | Yes |
| `request`, `response` | object | What was sent and received, **redacted** (never the token) | Yes |
| `outcome` | string | Result of the call (values not listed in the docs) | Yes |
| `at` | date | When | Auto |

**Rules:** append-only. A Meta data-deletion request deletes the request/response payloads (§6.8).

**Indexes:** `{ postId: 1 }`: show a post's attempts, and find them for Meta data deletion (Q8).

**As built (F30, 2026-11-25)** (`packages/db/src/post-approval.ts`, `packages/db/src/posts.ts`, `packages/db/src/notifications.ts`, indexes in `packages/db/src/indexes.ts` feature `F30`):
- **`posts` extra fields:** `destination: { username, profilePictureUrl }` (the account as the creator saw it when approving; shown on the Published screen), `containerCreatedAt` (Instagram expires an unpublished container after 24 h; reused only while < 23 h old), `containerStatus` (last `status_code` read), **`publishAttemptedAt`** (when `media_publish` was last sent; set by a conditional update only while null, right before the call: while it is set and there is no `igMediaId`, nothing publishes again until a reconcile has looked at Instagram), `invalidatedAt`, `invalidatedReason` (`narration_edit` \| `voice_switch` \| `revision` \| `restore` \| `caption_fix` \| `caption_edit` \| `instagram_disconnected` \| `instagram_account_changed` \| `account_suspended` (F34, I6)). `attempts` starts at 1 (H2) and +1 per Try again. `mode` is always `now` until F31.
- **Writes:** H2 inserts the post (`publishing`) + its job in one transaction (§7.2 row 9) and moves an older `publish_failed`/`approval_invalidated` post of the project to `cancelled`; every worker write is conditional on "this job, this attempt, the post still `publishing`/`outcome_unknown`". Published (§7.2 row 18) and failed each change post + job + project + notification in ONE transaction. The approval-cancel rule (above) is `invalidateOpenPosts`, called inside the transaction of D3, D4, D5, D7, F4, H7 (only when the saved caption's NFC hash differs from `approval.captionHash`), G3 (another account) and G4; C5 calls `cancelOpenPosts` (→ `cancelled`).
- **Indexes (feature F30):** `publishKey_unique`; the unique partial one-live-post index on `projectId` (`scheduled`/`publishing`/`outcome_unknown`); `ownerId_createdAt`; `state_scheduledAt`; `publishAttempts.postId`; `notifications.ownerId_createdAt`. The two unique ones are part of "never posts twice": **apply them before the first real post** (`npm run db -- indexes --feature F30 --apply`). The project's newest post is read with `{ ownerId, projectId }` sorted by `createdAt` (covered well enough by the one-project filter at V1 sizes).
- **`publishAttempts` as built:** extra field `jobAttempt`; `step` also `permalink`; `request`/`response` hold only ids, counts, the HTTP status and Meta's numeric `code`/`subcode` (never the token, the video link or Meta's own text); `outcome`: `ok`, `error`, `unknown` (no clear answer from `media_publish`), the container's status in lower case for `poll` (`in_progress`, `finished`, `error`, …), and for `reconcile` `published` or the status seen.
- **`notifications`:** F30 saves `post_published`, `post_failed` and `approval_invalidated` (the bell that shows them came in F32, see 4.24 "As built (F32)").
- **Test only:** the e2e stand-in Instagram keeps its pretend containers and media in `e2eFakeInstagram`, which exists only in `bytereel_test` (plus its `outage:<igUserId>` switch for the Check again test).
- **Code review fixes (2026-11-26):**
  - New field **`firstPublishAttemptedAt`** (date?, set with `$min` by the claim, kept when the claim is released and taken again): reconcile and Check again only accept media posted at or after it minus 60 s.
  - **Unconfirmed post** = `publishAttemptedAt` set, `igMediaId` null, `state` not `published` (`isUnconfirmedPost`, `UNCONFIRMED_POST_FILTER`). While one exists for a project, H2 inserts nothing (`retry_instead`), so there is at most one; the project's newest post is that one (the `ownerId + createdAt` index serves the read).
  - **Check again** (H6 reconcile-only) writes in ONE transaction either: post → `published` (+ media id/permalink, `publishedAt`), project → `published` (+1 `stateVersion`, not when archived), notification `post_published`, audit `post.published` (`data.via: "check_again"`); or `publishAttemptedAt` → null with audit `post.not_posted` (post state kept). Both are conditional on the post still being unconfirmed and in `publish_failed`/`approval_invalidated`/`cancelled`.
  - `publishAttempts` rows from Check again have `jobAttempt: 0`, `step: "reconcile"`, `request.via: "check_again"`.
  - `lastError` and `jobs.stages[].error` hold only the fixed plain line of `PUBLISH_FAILURES` (no technical detail).
  - G3 to another `igUserId` reads `posts` for an in-flight post inside its transaction and is refused (nothing written) while one exists.
- **Re-review fixes (2026-11-26):**
  - The unconfirmed rule is based on **`firstPublishAttemptedAt`** (`{ firstPublishAttemptedAt: { $ne: null }, igMediaId: null, state: { $ne: "published" } }`), not `publishAttemptedAt`, which a released claim resets.
  - `releasePublishClaim` clears `firstPublishAttemptedAt` too only when Instagram clearly refused the FIRST send (`refused` and `publishAttemptedAt` equal to `firstPublishAttemptedAt`, conditional on both).
  - `clearCheckedPost` clears both marks.
  - `confirmCheckedPost` moves the project only while `currentRenderId` = `approval.renderId` (its audit records `projectPublished`).
  - Audit `via` is `check_again` or `ops_cli` (the founder's `npm run db -- clear-unconfirmed-post`, which needs `--apply` to write).
- **Final review fixes (2026-11-26):**
  - `claimPublishCall` is an update PIPELINE: `publishAttemptedAt` and **`lastPublishSentAt`** (new field: the latest send, kept when a claim is released) = now; `firstPublishAttemptedAt: { $ifNull: ["$firstPublishAttemptedAt", now] }`, which fills a missing OR null field. `$min` was wrong here: in MongoDB null ranks below every date, so `$min` never replaced an explicit null.
  - `releasePublishClaim` (refused first send) and `clearCheckedPost` remove `firstPublishAttemptedAt` and `lastPublishSentAt` with `$unset` (never write null).
  - Check again's 30-minute rule counts from `lastPublishSentAt`.

#### 4.24 `notifications`
**Purpose:** in-app messages for the bell and the banners on your next visit ("Your video is ready", "Post published", "Instagram needs reconnecting"). V1 sends no notification emails (the only email is F35's password reset), so this is how ByteReel tells you things.

```js
{
  _id: ObjectId("673310f19f1e4b2a7c0d9a01"),
  ownerId: ObjectId("67330c1a9f1e4b2a7c0d1e01"),
  schemaVersion: 1,
  type: "video_ready",
  projectId: ObjectId("67330d5e9f1e4b2a7c0d2a10"),
  postId: null,
  title: "Your video is ready",
  message: "\"How UPI payments work\" is ready to review.",
  readAt: null,
  createdAt: ISODate("2026-11-12T05:46:12.000Z")
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id`, `ownerId` | ObjectId | Notification id; owner | Auto |
| `schemaVersion` | int | Document shape version (§1.7) | Auto |
| `type` | `storyboard_ready` \| `video_ready` \| `needs_input` \| `generate_failed` \| `post_published` \| `post_failed` \| `approval_invalidated` \| `instagram_reconnect` | Kind | Yes |
| `projectId`, `postId` | ObjectId? | What it is about | No |
| `title`, `message` | string | The text shown | Yes |
| `readAt` | date? | When you marked it read | No |
| `createdAt` | date | When | Auto |

Source: the `Notification` shape in API.md §11.3 (+ `ownerId` and `schemaVersion`, which every user-owned document has); copied into ARCHITECTURE §8 (Q2, Q3).

**Rules:** created by the server only (in the same transaction as the event it reports, §7). B6 sets `readAt`. Deleted with the account.

**Indexes:** `{ ownerId: 1, createdAt: -1 }`: the bell list, newest first; also used for "unread only" (a user has few notifications, so no separate index, Q8).

**As built (F32, 2026-11-28)** (`packages/db/src/notifications.ts`; founder decisions 3–5):
- **`type`:** `storyboard_ready`, `storyboard_failed`, `video_ready`, `video_failed`, `post_published`, `post_failed`, `approval_invalidated`, `instagram_reconnect` (`NOTIFICATION_TYPES`). `storyboard_failed` / `video_failed` replace the planned `needs_input` / `generate_failed`, which were never written. No field changes (`schemaVersion` 1).
- **Written by** (always inside the event's own transaction): the plan job's success / failure (`completePlanJob`, `failPlanJob`), the video job's success / failure / "storyboard must change" (`completeGenerateJob`, `endGenerateJob`), a failed storyboard change (`failReviseJob`, type `storyboard_failed`) and a failed caption fix (`endCaptionJob`, type `video_failed`): only when the project was still waiting for that job; a cancel never notifies. F30/F31 post notifications unchanged. `instagram_reconnect` (`projectId: null`) once per expiry (`markConnectionExpired`); reconnecting marks the unread ones read.
- **Read by** B5 (one `find` on `{ ownerId[, readAt: null] }` sorted `{ createdAt: -1, _id: -1 }`, + `countDocuments` for the unread count, + one owner-scoped `posts` read for the permalinks of `post_published` items) and B1 (`countDocuments { ownerId, readAt: null }`). **B6** `updateMany { ownerId, readAt: null[, _id: { $in }] }` → `readAt` = now.
- **TTL index `createdAt_ttl`** (`{ createdAt: 1 }`, `expireAfterSeconds: 2592000` = 30 days, feature **F32**): the founder applies it with `npm run db -- indexes --feature F32 --apply`. Until then nothing is deleted (harmless). The bell's footer says "Notifications are kept for 30 days."

### Compliance (phase A6)

#### 4.25 `deletionRequests`
**Purpose:** tracks two kinds of deletion: a creator **deleting their ByteReel account** (B3, F33) and **Meta's data-deletion callback** when someone removes ByteReel from their Instagram settings (J2, F37). Meta requires a public status page with a confirmation code, which is read from here.

```js
{
  _id: ObjectId("673312aa9f1e4b2a7c0d9c02"),
  kind: "meta_data",
  confirmationCode: "DEL-7K3M9Q2X",
  status: "completed",
  requestedAt: ISODate("2026-11-12T08:00:00.000Z"),
  completedAt: ISODate("2026-11-12T08:00:04.000Z")
}
```
(While it is still `pending`, it also holds `igUserId: "17841400000000001"`, so the background job knows whose data to delete.)

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | ObjectId | Request id (B3 returns it as `deletionRequestId`) | Auto |
| `kind` | `account` \| `meta_data` | `account` = the creator deleted their account (B3); `meta_data` = Meta's callback (J2) | Yes |
| `status` | `pending` \| `completed` \| `failed` \| `cancelled` | Progress; `cancelled` = the account was restored within the 30 days (the admin page, I6, F34, or `npm run db -- restore-account`) | Yes |
| `eraseAfter` | date | `account` requests: when the 30-day grace period ends and the erase starts (`requestedAt` + 30 days) | `account` only |
| `requestedAt`, `completedAt` | date | Timestamps | Auto / No |
| `confirmationCode` | string `DEL-` + 8 characters | Meta requests only; shown on the public status page | Meta only |
| `ownerId` | ObjectId? | `account` requests: whose account. **Removed when completed** | While pending |
| `igUserId` | string? | `meta_data` requests: which Instagram account. **Removed when completed** | While pending |
| `error` | `{ code, message }`? | Why it failed (no personal data) | No |

**Rules:** the public status page (J3) returns no personal data. `meta_data` records: when the request completes, `igUserId` is removed, so the record keeps only `{ kind, status, requestedAt, completedAt, confirmationCode }` (needed for Meta's status page). `account` records live only while the deletion is in progress; the erase step deletes them after writing the `deletionLog` entry (6.7).

**As built (F33, 2026-11-29):** `account` records are written by B3 (`requestAccountDeletion`, packages/db/src/account.ts) as `{ kind: "account", status: "pending", ownerId, requestedAt, eraseAfter }`. Two more fields: `logId` (the `deletionLog` id, set once by the erase just before the entry is written, so a repeated erase never writes a second entry) and `cancelledAt` (a restore, `npm run db -- restore-account`, sets `status: "cancelled"` + `cancelledAt`; the account is active again). A cancelled record keeps `ownerId` while the account lives; if the account is deleted again and erased, the erase deletes every `account` record of that owner. No new index: the daily job's lookups (`kind`, `status`, `eraseAfter`) run on a tiny collection.

**Indexes:** **partial** unique `confirmationCode`, created with `partialFilterExpression: { confirmationCode: { $type: "string" } }`, for the status page lookup. Why partial: account-deletion records have no code, and a plain unique index treats every missing field as `null`, so the second record without a code would be refused as a "duplicate".


#### 4.26 `deletionLog`
**Purpose:** the **permanent, anonymous** record of each deleted account (founder decision, 2026-11-13). It lets you see how long people stayed, how much they used ByteReel and what a user costs, **without keeping the person**. Written once, by the erase step after the 30-day grace period (6.7), and never changed.

```js
{
  _id: "acct_7f3k9q2m",             // random code, NOT an ObjectId and not linked to anything
  signedUpMonth: "2026-12",
  deletionRequestedMonth: "2027-02",
  erasedMonth: "2027-03",
  reason: "user_request",
  projectsCount: 14,
  videosCount: 9,
  postsPublishedCount: 6,
  languagesUsed: ["en", "hi"],
  aiCostRange: "₹100-200",
  schemaVersion: 1
}
```

| Field | Type | Meaning | Req |
|---|---|---|---|
| `_id` | string `acct_` + 8 random characters | A random code. We keep **no table** that maps it back to the user | Yes |
| `signedUpMonth`, `deletionRequestedMonth`, `erasedMonth` | string `YYYY-MM` | **Month only**, never the exact date | Yes |
| `reason` | `user_request` | Why the account was deleted (only creator requests in V1) | Yes |
| `projectsCount`, `videosCount`, `postsPublishedCount` | int | How much they used ByteReel | Yes |
| `languagesUsed` | array of `en` \| `hi` \| `hinglish` | Which languages they made videos in | Yes |
| `aiCostRange` | string range, e.g. `₹0-100`, `₹100-200`, `₹200-500`, `₹500+` | Total AI cost, **in a range**, never exact | Yes |
| `schemaVersion` | int | Shape version | Yes |

**Rules (why it stays anonymous):**
- **Why the rounding?** With only a few beta users, an exact date plus an exact cost could be enough to guess who it was, which would make it personal data again under the DPDP Act. Months and ranges prevent that.
- **Why not an ObjectId?** An ObjectId contains the exact moment it was created, which would undo the month rounding.
- **Never stored here:** name, email, phone, the creator's own words (topics, notes, scripts), Instagram username or ids, IP addresses, file keys.
- Topics are not stored: V1 projects have no topic category field, only the creator's own text, which is personal. If a category field is added later, categories (not text) may be added here.
- Not owner-scoped, so the minimal validator (Q9) doesn't require `ownerId`; it requires `schemaVersion`.

**As built (F33):** written by the erase step (`eraseAccount`) exactly as above; months are India time; `projectsCount` counts all projects (archived too), `videosCount` the `renders`, `postsPublishedCount` the `published` posts, `languagesUsed` the languages of projects that got a video, `aiCostRange` the sum of `providerUsage.estCostInr` (`₹0-100`, `₹100-200`, `₹200-500`, `₹500+`). The id is `acct_` + 8 random characters (letters and digits without look-alikes).

**Indexes:** none (only `_id`). It's small and read rarely.
---

## 5. How the collections connect

```
 allowlist ···(signedUpUserId)···► user
                                     │
     ┌─────────────┬─────────────┬───┴──────────┬───────────────┬─────────────────┐
     ▼ many        ▼ one         ▼ many         ▼ many          ▼ many            ▼ at most one
  session       account     verification   notifications   speechArtifacts   instagramConnections
                                                                 ▲                  ▲
                                                                 │ used by          │ published to
                                                                 │                  │
 user ──► many projects                                          │                  │
            ├──► many planVersions ──► 0 or 1 storyboardApprovals│                  │
            ├──► many revisions                                  │                  │
            ├──► many jobs                                       │                  │
            ├──► many captionOverrides                           │                  │
            ├──► many renders ───────────────────────────────────┘                  │
            └──► many posts ────────────────────────────────────────────────────────┘
                   └──► many publishAttempts

 Side records (no screen of their own):
   providerUsage · auditLogs · usageCounters · idempotencyKeys · rateLimits · deletionRequests
   settings (one global document, belongs to nobody)
```

**Which field holds each link**

| Document | Field | Points to |
|---|---|---|
| `session`, `account` | `userId` | `user` |
| `verification` | `value` | `user` (as a string id) |
| `allowlist` | `signedUpUserId` | `user` |
| Every user-owned document | `ownerId` | `user` |
| `projects` | `currentPlanVersionId`, `approvedPlanVersionId` | `planVersions` |
| `projects` | `currentRenderId` | `renders` |
| `projects` | `activeJobId` | `jobs` |
| `planVersions` | `projectId`; `parentVersionId` | `projects`; the previous `planVersions` |
| `storyboardApprovals` | `planVersionId` | `planVersions` |
| `revisions` | `basePlanVersionId`, `resultPlanVersionId`; `jobId` | `planVersions`; `jobs` |
| `jobs` | `inputRef.planVersionId` / `revisionId` / `postId` | `planVersions` / `revisions` / `posts` |
| `captionOverrides` | `basePlanVersionId` | `planVersions` |
| `renders` | `planVersionId`; `captionOverrideSetId`; `speech[].speechArtifactId` | `planVersions`; `captionOverrides`; `speechArtifacts` |
| `posts` | `renderId`; `connectionId`; `jobId` | `renders`; `instagramConnections`; `jobs` |
| `publishAttempts` | `postId` | `posts` |
| `providerUsage` | `projectId`, `jobId` | `projects`, `jobs` |
| `auditLogs` | `actorId`; `subject.id` | `user`; any document |
| `notifications` | `projectId`, `postId` | `projects`, `posts` |

`speechArtifacts` belong to the **user**, not to one project, so a narration clip can be reused by any of that user's projects (never by another user).

**References are like foreign keys, but not enforced.** A reference is just the other document's `_id` stored in a field (e.g. `posts.renderId`). Unlike MySQL foreign keys, **MongoDB does not check them**: it wouldn't stop us saving a post that points to a render that doesn't exist, and it won't cascade-delete. **Our code enforces them**: the repositories in `packages/db` always load the referenced document with the same `ownerId`, and account deletion removes every related document itself (§6.7).

**Embedded vs referenced.** Some data lives *inside* its parent instead of in its own collection: the whole storyboard (`planVersions.plan`), job stages (`jobs.stages`), and the publish approval (`posts.approval`). We embed when the data is only ever read together with its parent and must never change separately. The storyboard approval (#1) is a separate collection because `planVersions` are **insert-only**: a version can't be edited after it is saved, so the approval can't be written into it later. A separate document (unique per version) records it instead.

---

## 6. Safety and privacy rules

### 6.1 Passwords
- Hashed by Better Auth with **scrypt** (a slow, one-way scramble) and stored in `account.password`. You'll see a long random-looking string in Atlas; that's the expected result (F08 checks it).
- Nobody can read a password back, including admins. A forgotten password is replaced via a one-time reset link (`verification`, 4.4): "Forgot your password?" emails one (F35), or an admin creates one as a backup.
- Passwords are never logged or returned by any endpoint. Rules: 8–128 characters.

### 6.2 Instagram tokens (encrypted)
- Encrypted with **AES-256-GCM** before saving (ARCHITECTURE §21.4). The database stores `{ ciphertext, iv, tag, keyVersion }`, never the plain token.
- The **key is not in the database**. It lives in environment variables: `TOKEN_ENCRYPTION_KEYS` (a JSON map `{ version: base64Key }`) and `TOKEN_ENCRYPTION_ACTIVE_VERSION`, in `.env` locally and in Vercel settings in production. Never in git.
- So someone who gets a copy of the database alone can't use the tokens.
- A **new random IV** (the "starting value" for AES-GCM) is made for **every** encryption, including each time a refreshed token is saved. Re-using an IV with the same key would break the encryption's safety.
- `keyVersion` allows changing the key later (decrypt with the old key, re-encrypt with the new one).
- If the key is lost, the stored tokens can't be decrypted and creators must reconnect Instagram. Videos and projects are unaffected.

### 6.3 Owner check on every query
- Every repository method takes the signed-in user's `ownerId` and adds it to **every** filter: `projects.get(ownerId, projectId)`. There is no "find by id" without an owner (ARCHITECTURE §10.3).
- Another user's item is answered with **`404 NOT_FOUND`**, never `403`, so nobody can even learn that an id exists.
- Background jobs receive `{ ownerId, projectId, jobId }` and re-check ownership before acting.
- R2 links (presigned URLs) are created only after this check, and expire after 15 minutes. One exception: the link Instagram uses to **fetch the video** for publishing lasts **2 hours** (ARCHITECTURE §9, decision D5) and is used only for that one upload.
- Admin endpoints are the only exception, and admins see metadata only (no plan text, captions, videos or tokens).
- Enforced by the typed repository API, a code-review/lint rule (no raw collection access outside `packages/db`), and tests that user A can't read or change user B's data.

### 6.4 Server-owned fields (users can't set them)
- **User fields** `role`, `status`, `failedLoginCount`, `lockedUntil`, `lastLoginAt`, `timezone`, `defaultLanguage`, `defaultVoiceGender` are declared `input: false` in Better Auth. A sign-up body containing any of them is rejected. Only 6 Better Auth endpoints are open; everything else (update-user, delete-user, …) is blocked.
- **Never accepted from the browser:** `ownerId`, `state`, `stateVersion`, approvals, `captionHash`, `publishKey`, file keys, `schemaVersion`. The server sets them.
- **Never accepted from the AI:** ownership, approvals, storage paths, credentials. The planner's output is stripped of those and the code assigns them.
- Request bodies are strict: an unknown field → `400 INVALID_INPUT`.

### 6.5 What we never store
- Plain-text passwords, or Instagram tokens in plain text.
- API keys and other secrets (environment variables only).
- Video, audio or image files (R2 holds them; MongoDB holds only keys).
- Brainstorm ideas and AI caption suggestions that the creator didn't pick.
- Payment details (no billing in V1).
- Instagram tokens or passwords inside logs, audit logs or `publishAttempts` (those are redacted).

### 6.6 Archive is not delete
- **Archiving** a project (C5, the "delete" on a project card) is a **soft delete**: `state = archived`, `archivedAt = now`, `stateBeforeArchive` kept. The project disappears from My videos.
- **Nothing is deleted**: not in MongoDB, **not in R2**. A running job is asked to stop, and a `scheduled` or `publish_failed` post is `cancelled` (so it can never be published or retried).
- Archiving is refused while a post is being published right now (`publishing`) **or** its outcome is still being checked (`outcome_unknown`).
- **As built (F21):** one conditional update on the project (owner, `stateVersion`, no running job). It is **refused while a job runs** (409 `JOB_ALREADY_RUNNING`) instead of asking the job to stop, because no job honours a cancel yet (E3). No posts exist yet; **F30 MUST** make it one transaction that also cancels a `scheduled` / `publish_failed` post (§7.2 #12). An archived project still opens by direct link for its owner, read-only, on the step it was on (`stateBeforeArchive`).
- Real deletion of data happens only through account deletion (6.7).

### 6.7 Account deletion (India DPDP Act): final rule
> **Founder decision, 2026-11-13 (Q10).** Deleting an account is a **30-day soft delete**, then a real erase of personal data, with one **anonymous** entry kept forever in `deletionLog` (4.26). Before the public launch, the privacy policy (F37) must say this in plain words, and it should be checked once by someone who knows Indian privacy law (F37).

The creator deletes their account in Settings (B3, F33) with their password and by typing `DELETE`.

1. **Right away, in one transaction (§7):** user `status = deleting` (they can't log in; nothing of theirs is visible to anyone), **all sessions deleted** (logged out everywhere), `scheduled` and `publish_failed` posts `cancelled`, running jobs asked to stop, and a `deletionRequests` record with `eraseAfter = requestedAt + 30 days`.
2. **Right away, in the background:** the **Instagram token and connection are deleted** (Meta's rule: Meta data goes as soon as the user leaves). If they come back within 30 days they connect Instagram again.
3. **For 30 days (grace period):** everything else is kept. If the creator writes to us ("I deleted by mistake"), an admin can **restore** the account (F34): `status` back to `active`, the `deletionRequests` record becomes `cancelled`. Cancelled posts stay cancelled (the creator approves again).
4. **After 30 days** (the `delete-account` job, started at `eraseAfter`):
   - **first writes one anonymous `deletionLog` entry** (4.26): rounded facts only, no name, email, words or Instagram data;
   - deletes the R2 folder `users/{ownerId}/` (all videos, audio, thumbnails);
   - deletes every document with that `ownerId`: `projects`, `planVersions`, `revisions`, `storyboardApprovals`, `jobs`, `speechArtifacts`, `renders`, `captionOverrides`, `posts`, `publishAttempts`, `notifications`, `idempotencyKeys`, `usageCounters`;
   - deletes the person's **`allowlist` entry** (their email), so coming back needs a new invite;
   - `rateLimits`: the counters hold only a **hash** of the IP, email or user id and delete themselves within their short window (TTL); counters for the user's id and email are deleted anyway by re-computing the hash;
   - **anonymizes** `providerUsage` (not deleted): `ownerId`, `projectId` and `jobId` are removed; provider, units, cost and date stay, so the spend ceilings and monthly totals stay correct;
   - **anonymizes** `auditLogs` (the entries stay, but no longer point to the person);
   - **finally** removes the Better Auth rows (`user`, `account`, `session`, `verification`) and the `deletionRequests` record itself (its job is done; the permanent record is the `deletionLog` entry).
5. The background job can be repeated safely if it is interrupted (it just deletes whatever is left; the `deletionLog` entry is written once, keyed by the request).

**What is never kept after the 30 days:** name, email, phone, password hash, the creator's topics, notes and scripts, video/audio files, Instagram username or ids, IP addresses.

**As built (F33, 2026-11-29; packages/db/src/account.ts, apps/web/lib/account/, the daily Inngest job):**
- Step 1 is `requestAccountDeletion` (B3), refused while a post is `publishing` / `outcome_unknown`. Besides the rule above it also moves projects that were on their publish step (`scheduled` / `publish_failed`) back to `video_ready` (as H5 does), cancels the waiting publish jobs of the cancelled scheduled posts, and writes the audit `account.deletion_requested`. Login is refused with `ACCOUNT_CLOSED`.
- Step 2 runs right after the commit (`deleteInstagramForDeletion`: the connection DOCUMENT is deleted, not only the token) and again in every daily run for any pending deletion (in case the first try failed).
- Step 3 (restore) is the **Restore** button on `/admin` → Users (I6, F34; audit `account.restored` with `via: admin` and the admin as `actorId`; the panel shows "N days left to restore") or the ops command `npm run db -- restore-account <email> [--apply]` (`via: ops_cli`): the same function (`restoreAccount`), only while `pending` AND before `eraseAfter` (after it: refused, `409 erase_due` on the page); one transaction (request `cancelled` + `cancelledAt`, user `active`, audit). Cancelled posts stay cancelled; Instagram must be connected again. For the founder's own test only: `npm run db -- erase-account-now <email> [--apply]` sets a pending request's `eraseAfter` to now (audit `account.erase_now`).
- Step 4 is not a separate `delete-account` function: the ONE daily Inngest function (`refresh-instagram-tokens`, shown as **"Daily maintenance"**, 10:30 AM IST, or the event `daily.maintenance.requested`) finds pending requests whose `eraseAfter` has passed (at most 50 per run; with the at most 900 token renewals the run stays under Inngest's 1,000 steps) and erases each in its own step (`eraseAccount`), in this order: the `deletionLog` entry (its id saved on the request first); the R2 folder `users/<ownerId>/` (the store's `deleteUserFolder`: the owner id must be exactly 24 lowercase hex characters, the prefix exactly `users/<24 hex>/`, every listed key must start with it, files deleted one by one; if R2 isn't set up or fails, the step fails BEFORE any MongoDB record goes and the next run tries again); the 13 owner-scoped collections above plus `instagramConnections`; the `allowlist` entry (by email or `signedUpUserId`); the `rateLimits` counters whose id holds the hash of the user id or the email; `providerUsage` (`ownerId`, `projectId`, `jobId` removed, `anonymized: true`); `auditLogs` (entries with `actorId` or `subject.id` = the user: `actorId: null`, `subject.id` and `data` removed, `anonymized: true`); `verification` rows for the user; `session`, `account`, `user`; finally every `account` deletion record of that owner. Only a user still `deleting` is erased (a restored one is skipped). **Code review (2026-11-29):** a failed erase never stops the others: it is recorded on the request (`error: { code, message }`, no personal data) with an audit `account.erase_failed`, and tried again the next day; the R2 folder's own zero-byte marker key (`users/<id>/`) is deleted with the folder; G3 never saves a connection for a user who isn't `active`; the team can delete an account for a user who emailed in with `npm run db -- delete-account <email> [--apply]` (B3's transaction, audit `via: ops_cli`; B3's audit keeps `data.ownerId`, anonymized at the erase).

### 6.8 Meta data-deletion request
When someone removes ByteReel in their Instagram settings, Meta calls us (J2, F37). We create a `deletionRequests` record (`kind: meta_data`), then delete the Instagram connection document (token, username, picture), remove Instagram-derived fields on that user's posts (`igContainerId`, `igMediaId`, `permalink`; `approval.igUserId` is replaced by a hash), delete the `publishAttempts` request/response payloads, and invalidate `scheduled` and `publish_failed` posts. The ByteReel account and videos stay (they aren't Meta's data).

---

## 7. Transactions (all-or-nothing changes)

### 7.1 Why
Many actions change several documents at once. If the server crashed halfway, we could end up with, for example, an **approval without a job** (you clicked, nothing happens), a **counted video without a job** (you lose one of your 3), or worst, a **change saved while a scheduled post still holds its old approval** (it would publish something you didn't approve). A transaction makes each action happen completely or not at all. Atlas clusters, including the free M0, run as a *replica set* (three copies of the data), which is what MongoDB needs for transactions.

The checks (is this still the current version? is the job slot free? quota left?) are done **inside** the same transaction, so nothing can change between "check" and "write".

**How the code does it (beginner note).** We use the driver's `session.withTransaction(async () => { … })`. If MongoDB reports a temporary conflict, `withTransaction` **runs the whole callback again**. So the callback must only contain database reads and writes. **Never send an Inngest event or call an outside service (Gemini, ElevenLabs, Meta, R2) inside it**: a re-run would send it twice, and a rolled-back transaction would have sent something for changes that never happened. Events are sent **after** the commit; if that send fails, the sweeper re-sends it (Q11). Calls to outside services happen before the transaction (e.g. the Instagram token exchange in G3) or in a background step.

### 7.2 The operations that use a transaction

| # | Action | Endpoint · feature | Changes together | What would go wrong without it |
|---|---|---|---|---|
| 1 | Create project | C2 · F12/F15 | `usageCounters` projects +1 (within 5) + insert `projects` (`planning`, `planRequestCount: 0`, `activeJobId`) + insert the queued `plan` job + the answer saved on the `idempotencyKeys` record (as built since F15; the Inngest event is sent after the commit) | A project stuck in "planning" with no job, or a used quota with no project |
| 2 | Edit idea after a failed storyboard | C4 · F15 | `projects` idea text, title, `stateVersion` (one document: atomic anyway) | — |
| 3 | Edit narration / switch voice | D3, D4 · F17, F19 | insert `planVersions` + project pointers (`currentPlanVersionId`, `approvedPlanVersionId = null`, state, `stateVersion`) + `scheduled`/`publish_failed` post → `approval_invalidated` + notification | A new storyboard while an old publish approval stays live |
| 4 | Revision request | D5 · F18, F26 | insert `revisions` + insert `revise` job + `activeJobId` + `planRequestCount` +1 (only if below the limit) + `scheduled`/`publish_failed` post → `approval_invalidated` + notification | Same as 3; or a revision with no job, or a counted change with no revision |
| 5 | Undo / restore a version | D7 · F17 | project pointers + `scheduled`/`publish_failed` post → `approval_invalidated` + notification (ARCHITECTURE §17.5) | Same as 3 |
| 6 | **Approve storyboard** (approval #1) | D8 · F20 | insert `storyboardApprovals` + insert `generate` job + project `generating`, `approvedPlanVersionId`, `activeJobId` + `usageCounters` videos +1. Re-approving a version that already has a video instead points the project back to that render (no job, no quota) | Approval with no job, or a counted video with no job |
| 7 | Caption fix | F4 · F25 | insert `captionOverrides` + insert `caption` job + project `generating`, `activeJobId` + `scheduled`/`publish_failed` post → `approval_invalidated` + notification (**no** quota counter). **As built (F25):** without the post part (no posts before F30; F4 is only allowed in `video_ready` until then) | A caption change while the old approval stays live |
| 8 | Retry a job | E2 (and admin I9) · F15, F23 | job `queued`, `attempt` +1 + project back to `planning`/`generating`, `activeJobId`, `lastError` cleared (refused at 20 `planRequestCount`; the count itself is added by the job's first Gemini request, F15) + the answer saved on the `idempotencyKeys` record | A queued job the project doesn't know about, or a counted retry that never runs |
| 9 | **Publish now / schedule** (approval #2) | H2 · F30, F31 | insert `posts` (approval snapshot with a new approval id, `publishKey`) + insert `publish` job + project `publishing`/`scheduled` + audit `post.approved` | A post without a job (never published), or a job without its approval record |
| 10 | Cancel a scheduled post | H5 · F31 | post → `cancelled` + job cancelled + project → `video_ready` | A cancelled post whose job still wakes up, or a project stuck in "scheduled" |
| 11 | Retry a failed publish | H6 (and admin I9) · F30 | post → `publishing`, `attempts` +1 + publish job re-queued (after the full re-check, §4.22) | A post marked "publishing" with no job behind it |
| 12 | Archive project | C5 · F21 | running job `cancelRequestedAt` + `scheduled`/`publish_failed` post `cancelled` + project `archived` | An archived project whose post still publishes or can be retried. **As built (F21):** no posts yet and a running job refuses the archive, so it is one conditional update; F30 makes it this transaction |
| 13 | Connect Instagram | G3 · F28 | upsert `instagramConnections` (encrypted token) + if it is a *different* account: `scheduled`/`publish_failed` posts → `approval_invalidated` + notifications + audit `instagram.connected` (the calls to Meta happen first, outside) | A new account connected while posts approved for the old one stay live |
| 14 | Disconnect Instagram | G4 · F28 | connection token removed, `status = revoked`, `revokedAt` + all `scheduled`/`publish_failed` posts → `approval_invalidated` + notifications + audit | Scheduled posts aimed at an account that is gone |
| 15 | Meta deauthorize callback | J1 · F37 | connection `revoked`, token removed + `scheduled`/`publish_failed` posts → `approval_invalidated` + notification `instagram_reconnect` + audit | Same as 14 |
| 16 | Suspend a user (admin) | I6 · F34 | user `suspended` + all sessions deleted + jobs asked to stop + `scheduled`/`publish_failed` posts → `approval_invalidated`. **As built (F34):** refused while a post is `publishing`/`outcome_unknown` (checked inside); the status write is conditional (`active` → `suspended`) so it conflicts with H2's write on the user; the waiting publish jobs → `cancelled` (+ `job.cancelled` after the commit); `invalidatedReason: account_suspended` + notification; audit `user.suspended` with the reason. Reactivate (`active`, lock cleared, audit) and make-admin (role + audit) are one transaction each | A suspended user still logged in, or their post still publishing |
| 17 | **Delete account** | B3 · F33 | user `deleting` + all sessions deleted (+ F35: open reset links deleted) + `scheduled`/`publish_failed` posts `cancelled` + jobs asked to stop + insert `deletionRequests` (with `eraseAfter` = +30 days). **As built (F33):** refused while a post is `publishing`/`outcome_unknown` (checked inside); also the waiting publish jobs → `cancelled`, projects on their publish step → `video_ready`, audit, and the Idempotency-Key answer saved inside | A half-deleted account that can still log in or post |
| 18a | **Set a new password with a reset link** | A6 · F35 | reset row deleted (one-time) + the account checked (`active`/`suspended`) + `account.password` set + **every** session of the user deleted + `failedLoginCount = 0`, `lockedUntil = null` + audit `user.password_reset { via }` | A used link that works again, a new password while old sessions stay logged in, or a reset that leaves the account locked |
| 18b | **Create a reset link** | A7, I7 · F35 | the guarded user write (`active`/`suspended`, `updatedAt`) + the new row inserted; I7 also deletes the older rows + audit `user.password_reset_link_created` in the same transaction; A7 deletes the older rows only after the email was sent (review NICE 3) | A link for an account being deleted, or two live links for one user |
| 18c | **Save the settings** | I12 · F35 | the conditional write on `settings.version` (+1; the first save inserts version 1) + audit `settings.updated { from, to }` | Two admins overwriting each other, or a change without its audit entry |
| 18 | **A job finishes** (the last step of every background job, and the stuck-job sweeper) | Inngest functions · F15 onwards | job final state (`succeeded`/`failed`/`needs_input`/`cancelled`) + project state + clear `activeJobId` + project pointers (e.g. `currentPlanVersionId`, `currentRenderId`) + notification. A short transaction: only these few writes | A finished job while the project still shows "working" forever, or a new video the project doesn't point to |

### 7.3 Other safety tools (no transaction needed)
- **One-document changes are always atomic.** Updating several fields of one project at once is all-or-nothing by itself.
- **Conditional updates:** "update only if the document is still in the state I expect", e.g. move a post to `publishing` only if it is still `scheduled`. If someone changed it meanwhile, nothing happens.
- **`stateVersion` (optimistic concurrency):** every project change sends the version it saw. If another tab changed the project first, the request fails with "This project changed in another tab, refresh."
- **Unique indexes as the last guard:** even if two requests race, the database refuses a second approval for the same version, a second live post for a project, or a second job with the same key.

### 7.4 What is deliberately NOT one transaction
Long work runs in background steps (Inngest), each saved as it finishes: making the storyboard, recording narration, rendering, publishing, the account-deletion clean-up, Meta data deletion. A transaction can't last minutes, so instead every step is **safe to repeat** (keyed by job + stage + scene) and a retry continues from the last finished step. The background event is sent **after** the transaction commits (see Q11).

---

## 8. Indexes summary

"Source" = where the index is defined (Q = decided in §12.3). **Required (BA)** = Better Auth index that **we create ourselves** with the setup script (F08), because Better Auth's MongoDB adapter creates none for these collections (verified in F08 with Better Auth 1.7.14). All of them are needed for **phase A2**.

| Collection | Index | Unique? | Why (plain words) | Source |
|---|---|---|---|---|
| `user` | `email` | Yes | One account per email | Required (BA) |
| `session` | `token` | Yes | Find your session on each request | Required (BA) |
| `session` | `userId` | No | Log a user out everywhere | Required (BA) |
| `session` | `expiresAt` TTL (`expireAfterSeconds: 0`) | No | Expired sessions delete themselves | Required (BA) |
| `account` | `{ userId: 1, providerId: 1 }` | No | Find a user's password on login | Required (BA) |
| `verification` | `identifier` | No | Find a reset link | Required (BA) |
| `verification` | `expiresAt` TTL (`expireAfterSeconds: 0`) | No | Expired reset links delete themselves | Required (BA) |
| `allowlist` | `email` | Yes | An email is invited once | ARCH §8.2 |
| `rateLimits` | `expiresAt` TTL (`expireAfterSeconds: 0`); lookups use `_id` | No | Old counters delete themselves | API §3.7 + Q2/Q13 |
| `projects` | `{ ownerId, state }` | No | The tabs | ARCH §8.3 |
| `projects` | `{ ownerId, updatedAt: -1, _id: -1 }` | No | My videos pages, newest first, with the tie-breaker. **Replaces** F12's `{ ownerId, updatedAt: -1 }` (`ownerId_updatedAt`), which starts with the same keys. The setup script only creates indexes, so drop the old one by hand once F21's is in place: Atlas → Data Explorer → `bytereel` → `projects` → Indexes → `ownerId_updatedAt` → Drop (optional: it does no harm, it only costs a little space and write time) | API C1 (F21) |
| `planVersions` | `{ projectId, versionNumber: -1 }` | Yes | No duplicate version numbers; history order | ARCH §8.4 |
| `planVersions` | `{ ownerId, projectId }` | No | Owner-scoped lookups | ARCH §8.4 |
| `revisions` | `{ projectId, createdAt: -1 }` | No | Revision chat history | ARCH §8.5 |
| `storyboardApprovals` | `planVersionId` | Yes | A version is approved at most once | ARCH §8.6 |
| `jobs` | `idempotencyKey` | Yes | No duplicate jobs from double-clicks | ARCH §8.9 |
| `jobs` | `{ projectId, createdAt: -1 }` | No | A project's jobs | ARCH §8.9 |
| `jobs` | `{ state, updatedAt }` | No | Find stuck jobs | ARCH §8.9 |
| `idempotencyKeys` | `{ ownerId, key }` | Yes | A click is processed once | API §6 + Q2 |
| `idempotencyKeys` | `createdAt` TTL (`expireAfterSeconds: 86400`) | No | Forget clicks after a day | API §6 + Q2 |
| `usageCounters` | `{ ownerId, kind, period }` | Yes | One counter per user, kind and day/month | Q2/Q7 |
| `usageCounters` | `expiresAt` TTL (`expireAfterSeconds: 0`) | No | Old counters delete themselves | Q2 |
| `speechArtifacts` | `{ ownerId, cacheKey }` | Yes | One recording per exact setup per owner; enables reuse. **F23: the speech lock relies on it** (`ownerId_cacheKey_unique`) | ARCH §8.7 |
| `renders` | `{ projectId, renderNumber }` | Yes | No duplicate video numbers (`projectId_renderNumber_unique`, F23) | ARCH §8.8 |
| `renders` | `{ ownerId, projectId }` | No | Owner-scoped list (`ownerId_projectId`, F23) | ARCH §8.8 |
| `renders` | `{ ownerId, renderInputHash }` | No | Reuse an identical earlier render. Not created yet (no reuse by hash in F23) | ARCH §8.8 |
| `instagramConnections` | `ownerId` | Yes | One connection per user | ARCH §8.11 |
| `instagramConnections` | `igUserId` where `status = active` (partial) | Yes | One ByteReel user per Instagram account | ARCH §8.11 |
| `instagramConnections` | `{ status, tokenExpiresAt }` | No | Daily token refresh | ARCH §8.11 |
| `posts` | `publishKey` | Yes | One post document per approval (never-twice itself: post state, publish claim, unconfirmed rule) | ARCH §8.12 |
| `posts` | `{ ownerId, createdAt: -1 }` | No | A user's posts | ARCH §8.12 |
| `posts` | `{ state, scheduledAt }` | No | Find posts that are due | ARCH §8.12 |
| `posts` | `projectId` where `state` ∈ {`scheduled`, `publishing`, `outcome_unknown`} (partial) | Yes | One live post per project | ARCH §8.12 + API A-14 (Q5) |
| `providerUsage` | `{ at: -1 }`, `{ ownerId, at: -1 }`, `{ provider, at: -1 }` | No | Spend totals by time, user, service | ARCH §8.14 |
| `publishAttempts` | `postId` | No | A post's attempts; Meta data deletion | Q8 |
| `notifications` | `{ ownerId, createdAt: -1 }` | No | The bell list (also unread only) | Q8 |
| `notifications` | `createdAt` TTL (`expireAfterSeconds: 2592000`, 30 days; feature F32) | No | Old notifications delete themselves (read or not) | F32 (founder 2026-11-28) |
| `deletionRequests` | `confirmationCode`, **partial**: only where it is a string (`$type: "string"`) | Yes | Meta status page lookup; account-deletion records have no code (missing = `null` would clash) | Decided (Q8) |
| `captionOverrides`, `auditLogs`, `settings` | none in V1 | | Reached by `_id`, or not searched yet | Q8 |

A partial index with a list of states (`$in`) needs MongoDB 6.0 or newer; Atlas runs a current version.

---

## 9. How big will it get?

**The free limit is 512 MB.** Because videos and audio live in R2, MongoDB holds only text. Rough sizes (uncompressed; the real number is likely smaller):

| Per project (typical: 3 storyboard versions, 2 revisions, 1–2 videos, 1 post) | Size |
|---|---|
| `projects` (1) | ~1.5 KB |
| `planVersions` (3 × ~10 KB; the storyboard JSON is the big part) | ~30 KB |
| `jobs` (~5 × ~3 KB, with stages) | ~15 KB |
| `revisions`, `storyboardApprovals`, `captionOverrides` | ~3 KB |
| `speechArtifacts` (~7 scenes × ~0.6 KB) | ~4 KB |
| `renders` (2 × ~2 KB) | ~4 KB |
| `posts` + `publishAttempts` (~5) | ~9 KB |
| `providerUsage` (~15 calls), `auditLogs`, `notifications` | ~9 KB |
| **Total, plus room for indexes** | **≈ 100 KB** |
| Worst case: 20 changes (≈ 21 storyboard versions) | ≈ 300 KB |

Per user, the account records (`user`, `account`, `session`s, `allowlist`, `instagramConnections`) add only ~3 KB.

**What that means**
- 512 MB ≈ **5,000 typical projects** (≈ 1,700 if every project used all 20 changes).
- At the full beta pace in ARCHITECTURE §25.2 (~22 videos a day), that's ~65 MB a month, so we'd reach ARCHITECTURE's **upgrade trigger of 300 MB** after roughly 4–5 months. Early beta use will be much lower.
- We'll replace these guesses with real numbers after F15 and F23 (Atlas shows each collection's size).

**Other free-tier limits besides size** (read on 2026-11-13 from MongoDB's page "Atlas Free Cluster Limits", https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/; they can change, so re-check before launch):

| Limit | Free cluster |
|---|---|
| Storage (documents + indexes) | 0.5 GB |
| Open connections | 500 |
| Operations per second | 100 |
| Data transfer | 10 GB in + 10 GB out per rolling 7 days |
| Databases / collections | 100 databases, 500 collections in total |
| Free clusters per Atlas project | 1 (production uses a second project, Q1) |
| Inactivity | **Paused after 30 days with zero connections** (can be resumed); idle free clusters may be deactivated under the Terms of Service |

Our 26 collections are far below 500. Checked in F05: the cluster runs **MongoDB 8.0** as a **replica set**, so transactions (§7) and partial indexes with `$in` work. What we do about the limits:
- **Cache the MongoDB client globally.** On Vercel each server function can start many times; if every start opened a new connection, we would run out of connections. `packages/db` keeps one client in a global variable and reuses it (the usual Next.js pattern).
- **Polling is the main load.** While a job runs, the browser asks for the status **every 2 seconds** (C6, decision D2): about 30 small reads per minute per open tab. That, not storage, is what pushes against the operations limit. Keep each status read to one or two small indexed queries, and stop polling when nothing is running (`pollAfterMs: null`).

**What happens when it's full:** Atlas stops accepting new writes on the free cluster, while reads keep working. ByteReel would fail to save new projects or progress. To avoid it: watch the size in Atlas, and at 300 MB either clean up (e.g. `providerUsage` older than 12 months, old finished jobs) or upgrade to a paid tier. **Upgrading costs money, so it's your decision when we get there.**

---

## 10. Backups

- **Correction (2026-11-13, F05):** free clusters **can** have backups now. MongoDB's page says: "You can enable backups on Free clusters", and then "Atlas takes a daily snapshot and retains up to four snapshots" (https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/). It costs nothing, so we **recommend switching it on** (Atlas → the cluster → *Backup*). It gives a copy of the last ~4 days, which is enough to recover from a mistake. ARCHITECTURE §20.5 (decision D6, "no backup system in V1") was written when this didn't exist; switching on the free snapshot isn't building a backup system, so D6 still holds for anything that costs money or needs code.
- R2 files aren't backed up either. If the database were lost, the videos would still be in R2, but the accounts and projects that point to them would be gone.

**Simple, free safety net (proposed, no cost):** before any risky change (a data migration, a bulk delete, a cluster change), take a manual copy:
- **Compass:** open a collection → *Export Collection* → JSON. Good for one or two collections.
- **`mongodump`** (part of MongoDB's free Database Tools): one command copies the whole `bytereel` database to a folder; `mongorestore` puts it back.
- Keep the copy **private and out of git** (it contains people's emails and content), and delete it when it's no longer needed (DPDP).
- We never run destructive commands (dropping a collection, deleting data) without your explicit OK.

---

## 11. What gets created when

A collection appears in Atlas the first time something is written to it (or when the setup script creates its indexes). To keep "what you see = what we built", **each feature creates only its own collections and indexes**, not all 26 on day one.

| Feature | You'll see in Atlas (Browse Collections) |
|---|---|
| **F05** Atlas setup | Your free cluster and the `bytereel` database, empty. (Atlas shows a database only once it has a collection; we decide in F05 whether to create it now or let F06 create it) |
| **F06** Connect the app | `healthchecks` with **exactly one test record**. At the end of F06, after you have seen it, the record is deleted and the collection dropped |
| **F07** Allow-list | `allowlist` with your email |
| **F08** Sign up | `user` (you), `account` (your password hash, scrambled), `session` (your login); `rateLimits` counters. Our setup script also creates the **required Better Auth indexes** (§8), visible under each collection's *Indexes* tab |
| **F09** Log in / out | More/fewer `session` documents as you log in and out; `rateLimits` counters that vanish after 15 min; `failedLoginCount` on your `user` |
| **F10, F11** | Nothing new (F11 only reads) |
| ✅ **End of A2** | `user`, `session`, `account`, `allowlist`, `rateLimits` (and the Better Auth indexes, including those for `verification`) |
| F12 | `projects`, `idempotencyKeys`, `usageCounters` (projects counted **and** limited to 5/day; the other limits in F27). Projects are saved in state `draft` with no job until F15 |
| F14 | `providerUsage` (brainstorm calls) |
| F15 | `jobs`, `planVersions` (and `providerUsage` rows with `operation: "plan"`). Indexes: `npm run db -- indexes --feature F15 --apply` |
| F17, F19 | More `planVersions` (`user_edit`) |
| F18 | `revisions`; `jobs` of type `revise`; `providerUsage` rows with `operation: "revise"`. Indexes: `npm run db -- indexes --feature F18 --apply` |
| F20 | `storyboardApprovals`, `auditLogs` (no generate job and no videos counter yet: F23). Indexes: `npm run db -- indexes --feature F20 --apply` |
| F21 | Archived projects (`state: "archived"`, `archivedAt`, `stateBeforeArchive`; no new collection). Index: `npm run db -- indexes --feature F21 --apply` |
| F22 | Nothing in MongoDB: your R2 bucket `reel-app-dev` (one test file in `healthcheck/`) |
| F23 | `speechArtifacts` (with the paid `audio` bytes until uploaded), `providerUsage` rows with `provider: "elevenlabs"`, `renders` (files in R2: `users/{ownerId}/speech/…`, `users/{ownerId}/projects/{projectId}/renders/{renderId}/…`); `jobs` of type `generate`; `usageCounters` kinds `videos`, `voiceChars` and the one app-wide `appVoiceChars` counter. Indexes: `npm run db -- indexes --feature F23 --apply` (before making the first video: the speech lock needs the unique one) |
| F25 | `captionOverrides` |
| F27 | `settings`; the remaining limits in `usageCounters` (videos, voice characters) start being enforced (projects/day is enforced since F12, `projects.planRequestCount` since F15) |
| F28 | `instagramConnections`; `auditLogs` entries `instagram.connected` / `instagram.disconnected`. Indexes: `npm run db -- indexes --feature F28 --apply` (before the first connect) |
| F29 | `projects.captionDraft` (new optional field, no new collection, **no new index**); `providerUsage` rows with `operation: "caption"` |
| F30, F31 | `posts`, `publishAttempts` |
| F32 | `notifications` read by the bell (B5/B6) and new kinds written by the job endings; `instagramConnections` renewed daily (`accessToken`, `tokenExpiresAt`, `lastRefreshedAt`; `status: "expired"` when the token dies); `auditLogs` `instagram.token_refreshed` / `instagram.token_expired`. Index: `npm run db -- indexes --feature F32 --apply` (the 30-day TTL on `notifications.createdAt`) |
| F33 | `deletionRequests` (account deletion), `deletionLog` (anonymous record written after the 30 days) |
| F35 | `verification` (reset links) |
| F36 | `settings` edits from the admin page: `maintenance`, `limits`, `ceilings` (as built, §4.17); `auditLogs` `admin.job_retried`; no new index (the daily app limits count `providerUsage` with `provider_at` / `at`, the Jobs list uses `jobs` `state_updatedAt`) |
| F37 | `deletionRequests` (Meta requests) |

---

## 12. Glossary, differences from PRD §15, open questions

### 12.1 Glossary

| Term | Meaning |
|---|---|
| **Atlas** | MongoDB's cloud service that runs the database for us |
| **Cluster / M0** | The database server Atlas runs; M0 is the free size (512 MB) |
| **Collection** | Like a MySQL table |
| **Document** | Like a row: one JSON-like record |
| **Field** | Like a column |
| **ObjectId** | MongoDB's 24-character id; contains its creation time |
| **Reference** | One document storing another's `_id`; like a foreign key, but not checked by the database |
| **Embedded** | Data stored inside its parent document (e.g. the storyboard inside a plan version) |
| **Index** | A sorted lookup list that makes searches fast |
| **Unique / compound / partial / sparse / TTL index** | No duplicates / on several fields / only for documents matching a filter / skips documents where the field is **missing** (careful: a field set to `null` is still indexed, so `activeJobId: null` would be in a sparse index; a partial index is the precise tool) / deletes documents after a time (§1.5) |
| **Validator** | A rule MongoDB checks on every write to a collection |
| **Transaction** | Several writes that all happen or none happen |
| **Replica set** | Several copies of the database kept in sync; required for transactions; Atlas always uses one |
| **Conditional update** | "Change this only if it still looks like X" |
| **Optimistic concurrency / `stateVersion`** | A counter that detects "someone else changed this first" |
| **Insert-only / immutable** | Never edited after saving; changes create a new document |
| **Owner-scoped** | Every query is limited to the signed-in user's own data (`ownerId`) |
| **Soft delete** | Marked as archived, not actually deleted |
| **Hash / SHA-256** | A fingerprint of data: any change gives a different value. Used to prove "this is exactly what was approved" |
| **scrypt** | The slow one-way scramble used for passwords |
| **AES-256-GCM** | The encryption used for Instagram tokens |
| **Idempotency key** | A random id per button click so a repeated request does nothing twice |
| **R2 / presigned URL** | Cloudflare's file storage / a link to one private file that works for a short time |
| **Better Auth** | The login library; it owns `user`, `session`, `account`, `verification` |
| **Inngest** | The service that runs our background jobs step by step |
| **Atlas Data Explorer / Compass** | Ways to look at the data: in the browser / in a free desktop app |
| **`mongodump` / `mongorestore`** | Free MongoDB tools to copy a database to files and back |
| **DPDP Act** | India's Digital Personal Data Protection Act (privacy law) |

### 12.2 Differences from PRD §15
PRD §15 is an older short list. ARCHITECTURE §8 and API.md are the later, approved design, and this document follows them. To fix in the PRD later (the PRD is not edited here; API.md G-1 asks the same):

| # | PRD §15 says | This design (ARCHITECTURE / API) |
|---|---|---|
| 1 | `users` collection with an `allowListed` flag | Better Auth `user` (singular) plus `session`, `account`, `verification`; the invite list is a separate `allowlist` collection |
| 2 | `projects.inputType`, `inputText`, `status`, `currentStoryboardVersion`, `currentRenderVersion` | `input { type, text, brainstormChoice }`, `state`, `currentPlanVersionId`, `currentRenderId`; plus `approvedPlanVersionId`, `activeJobId`, `stateVersion`, `lastError`, `archivedAt`, `stateBeforeArchive` |
| 3 | `storyboards` (`version`, `source` `ai`/`revision`/`user_edit`, `approvedAt`) | `planVersions` (`versionNumber`, `source` `ai_plan`/`ai_revision`/`user_edit`/`caption_edit`, `planHash`, `validation`, `stats`, `parentVersionId`); approvals moved to their own `storyboardApprovals` collection |
| 4 | `revisions.resultVersion` | `basePlanVersionId` + `resultPlanVersionId`, `diff`, `assistantReply`, `jobId`; status adds `rejected` |
| 5 | `narrations` (per project, reused by `textHash`, `timestamps` stored inline) | `speechArtifacts`: reused per **owner** by `cacheKey`; timings are R2 files (`alignmentKey`) |
| 6 | `renders.version`, `storyboardVersion`, `startedAt`/`finishedAt` | `renderNumber`, `planVersionId` + `planHash`, `renderInputHash`, `mp4Sha256`, `speech[]`, `qa`, `metrics`, `captionOverrideSetId`, `readyAt` |
| 7 | `captionEdits` (`renderVersion`, `phraseIndex`, `text`) | `captionOverrides`: sets of `{ sceneId, phraseIndex, text }` tied to `basePlanVersionId` |
| 8 | `instagramConnections.userId`, `expiresAt` | `ownerId`, `tokenExpiresAt`, encrypted `accessToken {ciphertext, iv, tag, keyVersion}`, `accountType`, `scopes`, `lastRefreshedAt`; unique per user **and** per active Instagram account |
| 9 | `posts.renderVersion`, `status`, `approval { renderVersion, connectionId, approvedAt }`, `error` | `renderId`, `state`, `approval { id, renderId, mp4Sha256, connectionId, igUserId, captionHash, approvedBy, approvedAt }`, `publishKey`, `mode`, `lastError` |
| 10 | `providerUsage.userId`, `estCost`, `createdAt` | `ownerId`, `estCostInr`, `at`, plus `jobId` |
| 11 | `auditLogs.userId`, `createdAt` | `actorId`, `at` |
| 12 | (not listed) | `jobs`, `storyboardApprovals`, `publishAttempts`, `settings`, `notifications`, `deletionRequests`, `idempotencyKeys`, `rateLimits`, `usageCounters` |

### 12.3 Open questions (all decided 2026-11-13)
These were the gaps and contradictions in the source documents. **Decided 2026-11-13** (engineering decisions after the code review, following "keep it as simple as possible and protect money"), except **Q10, which waits for you**.

| # | Question | Decision |
|---|---|---|
| Q1 | Database name and dev/prod split (Atlas allows one free M0 per Atlas project) | **Decided 2026-11-13.** Development uses database **`bytereel`** on the one free M0 (also when running the app on your computer, §2.3). At **F38**, production gets a **second Atlas project with its own free M0** (no cost), so test data and real users' data never mix |
| Q2 | Collections named only in API.md had no field list | **Decided 2026-11-13.** Shapes defined in this document: `rateLimits` (4.6), `idempotencyKeys` (4.13), `usageCounters` (4.14), `notifications` (4.24), `deletionRequests` (4.25) |
| Q3 | Fields used by API.md but missing from ARCHITECTURE §8 | **Decided 2026-11-13.** Copied into ARCHITECTURE §8, so ARCHITECTURE, API.md and this document match |
| Q4 | `planVersions.stats` names | **Decided 2026-11-13.** The code's names: `sceneCount`, `wordCount`, `estimatedSeconds` (`PlanStats`, `packages/pipeline/src/planning/semantic-validation.ts`). ARCHITECTURE §8.4 fixed |
| Q5 | One-live-post index | **Decided 2026-11-13.** Covers `scheduled`, `publishing` **and `outcome_unknown`** (API A-14). ARCHITECTURE §8.12 fixed |
| Q6 | Job `idempotencyKey` formats | **Decided 2026-11-13.** `plan:{projectId}:{inputHash}`, `rev:{revisionId}`, `gen:{planVersionId}`, `cap:{captionOverrideSetId}`, `pubjob:{postId}`. The key is **required** on every job (4.9) |
| Q7 | Where the per-project and per-user limits are counted | **Decided 2026-11-13.** The 20 plan + revision requests: `projects.planRequestCount`, increased in the same transaction and only if below the limit. Per-user daily/monthly counts (projects, videos, voice characters): `usageCounters`. **Counting starts in F12. Enforcement: projects/day since F12 (F12 review, protects the paid storyboard calls), `planRequestCount` (20 per project) since F15; the other limits in F27** |
| Q8 | Indexes not defined in the docs | **Decided 2026-11-13.** The list in §8: required Better Auth indexes, partial unique `deletionRequests.confirmationCode`, `notifications { ownerId: 1, createdAt: -1 }`, `publishAttempts { postId: 1 }`, plus the `rateLimits`/`idempotencyKeys`/`usageCounters` indexes. **No** extra indexes on `captionOverrides` or `auditLogs`; the sparse `activeJobId` index is dropped |
| Q9 | Database validators | **Decided 2026-11-13.** A **minimal** validator: on owner-scoped collections, only `ownerId` (ObjectId) and `schemaVersion` are required (`idempotencyKeys`, `usageCounters`: `ownerId` only). Zod in our code is the real check (§1.4) |
| Q10 | **Account deletion details** | **Decided by the founder, 2026-11-13.** 30-day soft delete (account hidden and restorable by an admin), Instagram data deleted right away, then personal data erased and one anonymous `deletionLog` entry kept forever (rounded months and cost range, random id). `providerUsage` and `auditLogs` anonymized, `allowlist` entry deleted. See 6.7 and 4.26 |
| Q11 | An event lost after commit leaves a job `queued` forever | **Decided 2026-11-13.** The stuck-job sweeper also **re-sends the event for `queued` jobs older than ~2 minutes**. The event id is the job's key, so Inngest drops a duplicate if the first send did arrive. ARCHITECTURE §13.1/§20.3 updated |
| Q12 | Are G3 (connect Instagram) and J1 (Meta deauthorize) transactions? | **Decided 2026-11-13.** Yes, both (§7.2 rows 13 and 15) |
| Q13 | `rateLimits` name and method | **Decided 2026-11-13.** Our own `rateLimits` collection with **fixed windows** for **all** limits, including login and sign-up. Better Auth's built-in limiter is **off** (it counts in server memory, useless on serverless). ARCHITECTURE §21.2 ("token bucket") fixed |
| Q14 | `allowlist.invitedBy` for your own email in F07 | **Decided 2026-11-13.** `invitedBy: null`, `note: "added by setup command"` |
| Q15 | Reset tokens in `verification.identifier` | **Decided 2026-11-13, changed in F35 (2026-12-02).** Since F35 anyone can trigger a reset link by email (A7), so the token is no longer stored: `identifier` holds only its **SHA-256** (base64url), and lookups hash the incoming token. Links are one-time and last 1 hour; the TTL index deletes expired ones. (Session tokens, 4.2, are still plain text: database read access must be protected.) |
| Q16 | `healthchecks` after F06 | **Decided 2026-11-13.** Dropped at the end of F06 (after you've seen the test record in Atlas). Later health checks use `db.command({ ping: 1 })`, which writes nothing |
| Q17 | Better Auth housekeeping fields | **Decided 2026-11-13.** Filled in from Better Auth's documented core schema (4.1–4.4). **Confirmed in F08 (2026-11-13, Better Auth 1.7.14):** the fields match 4.1–4.3 (only difference: `user.image` is missing rather than `null`); `userId` is an **ObjectId** in `session` and `account`; `accountId` is a string; the adapter creates no indexes, ours are the only ones |

**Q10 — decided (2026-11-13).** The founder wants to keep records of deleted accounts. Final rule (6.7): a 30-day soft delete, then personal data is erased and an anonymous `deletionLog` entry (4.26) is kept forever. Keeping the personal data itself was ruled out because the DPDP Act requires erasure on request and Meta requires deleting Instagram data.

**Open items for later features (not questions for now)**
- ~~**F30/F31:** check the Inngest free plan's maximum sleep for posts scheduled up to 75 days ahead; fallback: a small cron that uses the `posts { state, scheduledAt }` index (4.22).~~ **Settled (F31, founder 2026-11-26):** scheduling is limited to 7 days (the free plan's longest sleep); no cron.
- **F05:** read the current M0 limits (connections, operations per second, data transfer) on Atlas (§9), and choose the Atlas region together with the Vercel function region (§2.1).
