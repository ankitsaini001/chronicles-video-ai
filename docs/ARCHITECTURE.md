# ByteReel — System Design Document (V1 Application)

| | |
|---|---|
| **Version** | 1.1 · 2026-11-12 |
| **Scope** | The full V1 web application (dashboard + backend) around the proven pipeline |
| **Inputs** | [`PRD.md`](../PRD.md) v1.0 FINAL · [`PIPELINE_DESIGN.md`](PIPELINE_DESIGN.md) v1.0 · prototype code in `src/` (P0–P2b) |
| **Status** | ✅ **Approved by the founder.** All design decisions D1–D9 are confirmed (§27.1). Items marked **📏 MEASURE** still need prototype measurements (P3/P4). |

---

## Table of Contents
1. Overview and goals
2. Constraints and principles
3. High-level architecture
4. Components and responsibilities
5. Technology stack
6. Repository structure and migration from the prototype
7. Domain model and state machines
8. Data model (MongoDB collections, fields, indexes)
9. Object storage (Cloudflare R2)
10. Authentication, access control and user isolation
11. Application routes (UI)
12. API design (server actions and route handlers)
13. Background workflows (Inngest)
14. Generation pipeline in the application
15. Rendering subsystem (Remotion on Vercel Sandbox)
16. AI provider integration (Gemini, ElevenLabs)
17. Instagram integration (Meta)
18. Approval enforcement
19. Progress, notifications and real-time status
20. Reliability, idempotency and error handling
21. Security
22. Privacy and compliance
23. Abuse controls, quotas and spend ceilings
24. Observability and administration
25. Performance, capacity and cost
26. Environments, configuration, deployment and testing
27. Assumptions, open decisions and risks
28. Implementation plan

---

## 1. Overview and Goals

ByteReel is a web application where an educational creator turns a topic or notes into a **60–90 s vertical explainer video** (motion graphics + AI narration + synchronized captions), reviews it, and **downloads it or publishes/schedules it to Instagram Reels**.

**The four-step creator flow:** `① Idea → ② Review storyboard → ③ Generate and review video → ④ Publish`

**System goals**
| # | Goal | How the design meets it |
|---|---|---|
| G1 | Dead-simple UX, one primary action per screen | Thin UI over server-side state machines; the server decides what's possible next |
| G2 | Reliable long-running generation | Durable Inngest workflows; every stage is checkpointed in MongoDB + R2; resume without repeating paid calls |
| G3 | Never publish without approval | Immutable versioned plans and renders; hash-bound approvals re-checked at publish time (§18) |
| G4 | Strict per-user privacy | Every record and object is owner-scoped; repository layer requires `ownerId` (§10) |
| G5 | Free / low cost for V1 | Free tiers, internal spend ceilings, speech/render reuse, an allow-listed beta (§23, §25) |
| G6 | Reuse the proven pipeline | Prototype contracts, validation, compiler, providers and Remotion components move into a shared package (§6) |
| G7 | Languages: English, Hindi, Hinglish | Language and voice preset are plan fields; fonts and validation already support Devanagari |

**Out of scope for V1** (per the PRD): billing, branding, teams, series/autopilot, uploads, other platforms, analytics, music choices (only the built-in code-generated music bed, PRD decision #28).

---

## 2. Constraints and Principles

**Constraints**
- **Solo developer.** Use managed services, one codebase and one language (TypeScript); avoid infrastructure to run by hand.
- **Free tiers first.** Gemini free tier, ElevenLabs free tier (≈10k characters/month, premade voices only via the API), Vercel Hobby, MongoDB Atlas free cluster, Inngest free tier, R2 free tier. Paid upgrades are listed in §25.
- **Private beta.** Allow-listed users only; target **20–50 beta users**.
- **India first.** Default timezone `Asia/Kolkata`; INR later.

**Design principles**
1. **The server owns state.** The UI renders what the server says the project's state allows.
2. **Immutable versions.** Plans, speech artifacts and renders are never edited in place. Changes create new versions.
3. **Derived data is recomputable.** Timelines and captions are derived from the plan and audio, and can be regenerated deterministically.
4. **Pay once.** Never repeat a paid provider call whose inputs haven't changed (content-addressed reuse).
5. **Fail clearly, recover cheaply.** Every failure has a plain-language message, and retry resumes from the last good checkpoint.
6. **Ownership is enforced in code, never trusted from the client or the model.**
7. **Rendering is deterministic.** No AI calls or randomness during render.

---

## 3. High-Level Architecture

```
                         ┌──────────────────────────────────────────────────────────────┐
  Creator's browser      │                    Vercel (Next.js app)                      │
 ┌──────────────────┐    │  ┌───────────────────────┐   ┌────────────────────────────┐  │
 │ Next.js React UI │◄──►│  │ App Router pages (RSC)│   │ REST API route handlers    │  │
 │ (4-step flow)    │    │  │                       │   │ /api/v1 (auth'd)           │  │
 └──────────────────┘    │  └───────────┬───────────┘   └─────────────┬──────────────┘  │
          │              │              │      Domain services (packages/core)          │
          │ signed URLs  │              └──────────────┬────────────────┘               │
          │ (video/audio)│                             │ send events                    │
          ▼              │  ┌──────────────────────────▼────────────────────────────┐   │
 ┌──────────────────┐    │  │ /api/inngest  (Inngest functions run as Vercel fns)    │   │
 │ Cloudflare R2    │◄───┼──┤ plan · revise · generate · render · publish · refresh  │   │
 │ (private bucket) │    │  └───┬───────────────┬───────────────┬───────────────┬────┘   │
 └──────────────────┘    └──────┼───────────────┼───────────────┼───────────────┼────────┘
          ▲                     │               │               │               │
          │ upload MP4          ▼               ▼               ▼               ▼
 ┌──────────────────┐   ┌──────────────┐ ┌──────────────┐ ┌──────────────┐ ┌──────────────┐
 │ Vercel Sandbox   │◄──┤ Inngest Cloud│ │ Google Gemini│ │ ElevenLabs   │ │ Meta         │
 │ Remotion render  │   │ (orchestr.)  │ │ (planning)   │ │ (speech+time)│ │ Instagram API│
 └──────────────────┘   └──────────────┘ └──────────────┘ └──────────────┘ └──────────────┘
                                 │
                         ┌───────▼────────┐
                         │ MongoDB Atlas  │  users/sessions (Better Auth), projects, plan versions,
                         │                │  approvals, jobs, speech, renders, connections, posts …
                         └────────────────┘
```

**Request path (interactive):** browser → Next.js server action / route handler → domain service → MongoDB (and an Inngest event for anything slow) → returns immediately with the new state.

**Work path (slow):** Inngest event → Inngest function (durable steps, each a short Vercel function invocation) → provider calls / Vercel Sandbox render → R2 + MongoDB checkpoints → the project state is updated → the UI picks it up by polling (§19).

---

## 4. Components and Responsibilities

| Component | Responsibility | Never does |
|---|---|---|
| **Web UI** (Next.js React) | Four-step screens, project library, Instagram connect, polling status | Holds business rules; calls providers |
| **Server actions / route handlers** | AuthN/AuthZ, input validation (Zod), calling domain services, emitting Inngest events | Long-running work (> a few seconds) |
| **Domain services** (`packages/core`) | Project lifecycle, versioning, approvals, state transitions, quotas | Know about HTTP or React |
| **Pipeline library** (`packages/pipeline`, from the prototype) | Plan contracts, validation, hashing, planner, speech, alignment mapping, timeline/caption compiler | Know about users or HTTP |
| **Video package** (`packages/video`) | Remotion composition (video style v4, §15.6): 8 pattern layouts, the hero object library, captions, fonts | Call any network service |
| **Inngest functions** | Durable orchestration, retries, concurrency limits, scheduling | Hold state outside MongoDB/R2 |
| **Render worker** (Vercel Sandbox) | Bundle + render the deterministic timeline to MP4, upload to R2 | Call AI providers |
| **Repositories** (`packages/db`) | Typed MongoDB access, **every query owner-scoped** | Return another owner's data |
| **Storage service** (`packages/storage`) | R2 keys, uploads, presigned URLs | Accept client-provided paths |
| **Instagram service** | OAuth, token encryption/refresh, publishing, reconciliation | Publish without a valid approval |

---

## 5. Technology Stack

| Layer | Choice | Notes |
|---|---|---|
| Language | TypeScript (strict), Node.js 24 LTS | Same as the prototype |
| Web framework | **Next.js** (App Router, React Server Components, REST route handlers under `/api/v1`) | Pinned at setup |
| UI | **Tailwind CSS + shadcn/ui** | Simple, accessible components; mobile-first |
| Client data | **TanStack Query** | Polling and status refresh |
| Validation | **Zod** | Shared with the pipeline contracts |
| Auth | **Better Auth** + MongoDB adapter | Email + password sign-up/login form (§10) |
| Database | **MongoDB Atlas** (official Node driver) | Free cluster for beta |
| Object storage | **Cloudflare R2** (S3-compatible API via AWS SDK v3) | Private bucket, presigned URLs |
| Orchestration | **Inngest** (TypeScript SDK) | Durable steps, retries, cron, concurrency keys |
| Hosting | **Vercel** | Web app + Inngest endpoint |
| Rendering | **Remotion** in **Vercel Sandbox** | 📏 benchmark in P3/P4; fallback in §15.5 |
| Planner | **Google Gemini** via `@google/genai` | Model from config; currently `gemini-3.6-flash` |
| Speech | **ElevenLabs** REST, `eleven_multilingual_v2`, with timestamps | Premade voices on the free plan |
| Instagram | **Meta Instagram API with Instagram Login** | Professional accounts; no Facebook Page needed |
| Error tracking | **Sentry** (free tier) | Frontend + server + Inngest |
| Testing | **Vitest**, mongodb-memory-server, **Playwright** | Unit, integration, E2E |
| CI | **GitHub Actions** | typecheck, lint, test on every push |

---

## 6. Repository Structure and Migration from the Prototype

A single repo using **npm workspaces**; no extra monorepo tooling.

```
/
├─ apps/
│  └─ web/                      # Next.js app (UI, server actions, route handlers, /api/inngest)
│     ├─ app/                   # routes (§11)
│     ├─ components/            # UI components (shadcn/ui)
│     ├─ server/                # server actions, auth helpers, request → service glue
│     └─ inngest/               # Inngest client + function registrations
├─ packages/
│  ├─ pipeline/                 # ← moved from prototype src/: contracts, planning, timing, providers, validation
│  ├─ video/                    # Remotion composition (style v4): scenes/ layouts, heroes/ object library, captions, fonts
│  ├─ core/                     # domain services: projects, versions, approvals, quotas, state machines
│  ├─ db/                       # MongoDB client, repositories (owner-scoped), index definitions, migrations
│  ├─ storage/                  # R2 ArtifactStore implementation, key builder, presigned URLs
│  └─ instagram/                # Meta OAuth, token crypto, publishing client, reconciliation
├─ render-worker/               # entry script run inside Vercel Sandbox (bundle + render + upload)
├─ tools/                       # the prototype CLI (kept for dev: fixtures, preflight, local render)
├─ docs/                        # PRD, PIPELINE_DESIGN, ARCHITECTURE (this file)
└─ fixtures/, examples/, tests/
```

**Migration rules**
1. Move the prototype code into `packages/pipeline` and `packages/video` **without behavior changes**; all 185 tests keep passing.
2. Files go to R2 through `R2ArtifactStore` (`packages/storage`, F22): a simple store (`put`/`get`/`head`/`presignedGet` with keys from `StorageKeys`) that F23 calls directly. It does **not** implement the pipeline's run-based `ArtifactStore` (decided in the F22 code review: the R2 layout is per render and per speech clip, not per run). `LocalArtifactStore` stays for the CLI and tests.
3. Replace the local `manifest.json` run state with MongoDB `jobs` records (§8.9). The manifest states map 1:1.
4. Stage functions keep their signatures; they receive an **owner-scoped job reference** instead of a filesystem run path (as required by PIPELINE_DESIGN §4).

---

## 7. Domain Model and State Machines

### 7.1 Core entities

```
User 1───* Project 1───* PlanVersion 1───0..1 StoryboardApproval
                 │              │
                 │              └──* Revision (request that produced a version)
                 │
                 ├──* Job (plan / revise / generate / publish …)
                 ├──* Render (1 per generated version) ──* SpeechArtifact (per scene, reusable)
                 ├──* CaptionOverride (per render lineage)
                 └──* Post (Instagram) ──* PublishAttempt
User 1───0..1 InstagramConnection
```

**V1 cardinalities** (PRD): one owner per project, **one video per project** (the latest approved render is "the video"), one Instagram connection per user.

### 7.2 Project state machine

```
           create
  ┌──────► draft ──(submit idea)──► planning ──ok──► storyboard_ready ◄──┐
  │                                    │  fail                │          │ revision ok
  │                                    ▼                      │ revise ──┘
  │                                 plan_failed ─(retry)──► planning
  │                                                           │ approve storyboard (plan hash)
  │                                                           ▼
  │                                                       generating ──fail──► generate_failed ─(retry/resume)─► generating
  │                                                           │ ok              (needs_input → back to storyboard)
  │                                                           ▼
  │                       ┌──────────────── video_ready ◄─────┘
  │                       │  revise video / caption edit → new version → storyboard_ready or generating
  │                       │  publish now / schedule (publish approval)
  │                       ▼
  │                 publishing / scheduled ──► published
  │                       └──► publish_failed (retry)
  └─ archived (soft delete) ◄── any state except publishing
```

`needs_input` (from the pipeline) means "return for plan adjustment" (e.g. the duration is outside 60–90 s or the alignment is uncertain). The UI shows it as a clear message on the storyboard step.

### 7.3 Job state machine (maps to the prototype manifest)
`queued → running → (succeeded | failed | needs_input | cancelled)`, with per-stage status: `pending | running | succeeded | skipped | failed`.

### 7.4 Post state machine
```
draft ──approve+schedule──► scheduled ──time──► publishing ──► published
  │                            │  edit/re-render/disconnect → approval_invalidated (needs re-approval)
  └──approve+publish now──────►│                 │ container ERROR / expired → publish_failed (retry)
                               │ cancel ──► cancelled          │ timeout → outcome_unknown → reconcile → published | publish_failed
```

---

## 8. Data Model (MongoDB)

Conventions: `_id` is an ObjectId unless stated; all timestamps are UTC `Date`; every owner-scoped document has `ownerId`; documents carry `schemaVersion`. **Versioned documents are insert-only.** The full field lists, examples, indexes and transactions are in **[DATABASE.md](DATABASE.md)** (kept in sync with this section).

### 8.1 Better Auth collections
`user`, `session`, `account` (holds the password hash for the email/password credential), `verification` (used for admin-issued password-reset tokens): managed by Better Auth (MongoDB adapter). Extra fields on `user`: `name`, `timezone` (default `Asia/Kolkata`), `defaultLanguage`, `defaultVoiceGender`, `role` (`creator` | `admin`), `status` (`active` | `suspended` | `deleting`), `failedLoginCount`, `lockedUntil?`, `lastLoginAt?`. Core Better Auth fields (e.g. `session.token`, `session.ipAddress`/`userAgent`, `account.accountId`/`providerId`/`password`, `verification.identifier`/`value`/`expiresAt`) follow Better Auth's core schema (DATABASE.md §4.1–4.4, confirmed in F08). **Indexes (created by our setup script, the adapter may not create them):** unique `user.email`, unique `session.token`, `session.userId`, `account { userId, providerId }`, `verification.identifier`, and TTL (`expireAfterSeconds: 0`) on `session.expiresAt` and `verification.expiresAt`.

### 8.2 `allowlist`
| Field | Type | Notes |
|---|---|---|
| `email` | string (lowercased) | **unique** |
| `invitedBy` | ObjectId? | Admin who added it; `null` when added by the setup command (F07) |
| `createdAt`, `note` | | |
| `signedUpUserId?` | ObjectId | Set when the person signs up |
Sign-up is rejected unless the email is here (§10.2).

### 8.3 `projects`
| Field | Type | Notes |
|---|---|---|
| `_id`, `ownerId` | ObjectId | |
| `title` | string | From the plan title; editable |
| `language` | `en` \| `hi` \| `hinglish` | Chosen on the Idea step |
| `voiceGender` | `female` \| `male` | Maps to a voice preset |
| `input` | `{ type: topic\|notes\|brainstorm, text, brainstormChoice? }` | Notes ≤ 5,000 chars |
| `state` | enum (§7.2) | |
| `currentPlanVersionId` | ObjectId? | Latest plan version |
| `approvedPlanVersionId` | ObjectId? | Version with a valid storyboard approval |
| `currentRenderId` | ObjectId? | Latest successful render |
| `activeJobId` | ObjectId? | At most one active pipeline job per project |
| `stateVersion` | int | Optimistic concurrency (§20.4) |
| `planRequestCount` | int | Plan + revision requests used (limit 20, §23); +1 in the same transaction only if below the limit |
| `lastError` | `{ code, message, at }`? | User-facing |
| `createdAt`, `updatedAt`, `archivedAt?` | | |
| `stateBeforeArchive?` | enum | State before archiving (API C5) |

**Indexes:** `{ ownerId: 1, updatedAt: -1 }` (library), `{ ownerId: 1, state: 1 }`. (No `activeJobId` index: a job stores its `projectId`.)

### 8.4 `planVersions` (immutable)
| Field | Type | Notes |
|---|---|---|
| `_id`, `ownerId`, `projectId` | | |
| `versionNumber` | int | 1, 2, 3… per project |
| `parentVersionId` | ObjectId? | Lineage |
| `source` | `ai_plan` \| `ai_revision` \| `user_edit` \| `caption_edit` | |
| `plan` | object | Full plan contract (PIPELINE_DESIGN §5) |
| `planHash` | string | Canonical hash (`sha256:…`) |
| `validation` | `{ valid, issues[], warnings[] }` | |
| `stats` | `{ sceneCount, wordCount, estimatedSeconds }` | Code names (`PlanStats`) |
| `plannerUsage` | `{ model, promptTokens, outputTokens, thinkingTokens, attempts }` | |
| `createdAt` | | |

**Indexes:** `{ projectId: 1, versionNumber: -1 }` **unique** on `(projectId, versionNumber)`, `{ ownerId: 1, projectId: 1 }`.

### 8.5 `revisions`
| Field | Notes |
|---|---|
| `ownerId`, `projectId`, `stage` (`storyboard` \| `video`), `scope` (`project` \| `scene`), `sceneId?` | |
| `message` | ≤ 500 chars |
| `basePlanVersionId`, `resultPlanVersionId?` | |
| `status` | `pending` \| `succeeded` \| `failed` \| `rejected` (unsafe/unclear) |
| `diff` | `{ changedSceneIds[], addedSceneIds[], removedSceneIds[], narrationChanged: bool }` |
| `assistantReply?`, `jobId`, `createdAt`, `updatedAt` | |
**Index:** `{ projectId: 1, createdAt: -1 }`.

### 8.6 `storyboardApprovals` (immutable)
| Field | Notes |
|---|---|
| `ownerId`, `projectId`, `planVersionId`, `planHash` | Hash binds the approval to the exact plan |
| `approvedBy` (userId), `approvedAt` | |
**Index:** unique `(planVersionId)`.

### 8.7 `speechArtifacts` (content-addressed, owner-scoped)
| Field | Notes |
|---|---|
| `ownerId` | **Reuse never crosses owners** |
| `cacheKey` | sha256(narration input + pronunciation mapping + voiceId + model + settings + format + seed) |
| `sceneId`, `firstProjectId` | Provenance |
| `voiceId`, `model`, `settings` | |
| `audioKey`, `alignmentKey`, `normalizedAlignmentKey` | R2 keys |
| `durationMs`, `characters` | |
| `status` | `pending` \| `ready` \| `failed` |
| `createdAt` | |
**Index:** unique `(ownerId, cacheKey)`.

### 8.8 `renders`
| Field | Notes |
|---|---|
| `ownerId`, `projectId`, `planVersionId`, `planHash` | |
| `renderNumber` | Per project |
| `speech` | `[{ sceneId, speechArtifactId }]` |
| `captionOverrideSetId?` | |
| `timelineKey`, `captionsKey`, `mp4Key`, `thumbnailKey`, `previewFrameKeys[]` | R2 keys |
| `renderInputHash` | Hash of timeline + assets + composition version: identical input → reuse the render |
| `qa` | Machine checks (resolution, fps, duration, audio track, frames) |
| `status` | `pending` \| `rendering` \| `validating` \| `ready` \| `failed` |
| `metrics` | `{ renderMs, sandboxMs, bytes, durationMs, frames }` |
| `mp4Sha256` | Fingerprint of the finished MP4 (bound to the publish approval) |
| `error?`, `createdAt`, `readyAt?` | |
**Indexes:** unique `(projectId, renderNumber)`; `{ ownerId: 1, projectId: 1 }`; `{ ownerId: 1, renderInputHash: 1 }`.

### 8.9 `jobs` (replaces the prototype `manifest.json`)
| Field | Notes |
|---|---|
| `ownerId`, `projectId`, `type` (`plan` \| `revise` \| `generate` \| `caption` \| `publish`) | |
| `inputRef` | `{ planVersionId?, revisionId?, postId? }` |
| `state` | §7.3 |
| `stages` | `[{ name, status, startedAt, endedAt, attempts, error? }]` |
| `progress` | `{ stage, percent, message }` (shown in the UI) |
| `idempotencyKey` | **required**, unique; prevents duplicate jobs from double-clicks: `plan:{projectId}:{inputHash}`, `rev:{revisionId}`, `gen:{planVersionId}`, `cap:{captionOverrideSetId}`, `pubjob:{postId}` |
| `attempt`, `error?`, `needsInput?`, `result?` | Retry count; failure; creator input needed; what the job produced (API.md §8.2) |
| `inngestRunId` | For tracing |
| `cancelRequestedAt?` | |
| `createdAt`, `updatedAt`, `startedAt?`, `finishedAt?` | |
**Indexes:** unique `idempotencyKey`; `{ projectId: 1, createdAt: -1 }`; `{ state: 1, updatedAt: 1 }` (stuck-job sweeper).

### 8.10 `captionOverrides`
`ownerId`, `projectId`, `basePlanVersionId`, `overrides: [{ sceneId, phraseIndex, text }]`, `createdAt`. Preserved across visual-only revisions (PIPELINE_DESIGN §5).

### 8.11 `instagramConnections`
| Field | Notes |
|---|---|
| `ownerId` | **unique** (one per user in V1) |
| `igUserId`, `username`, `accountType`, `profilePictureUrl?` | |
| `accessToken` | **Encrypted** `{ ciphertext, iv, tag, keyVersion }` (§21.4) |
| `tokenExpiresAt`, `lastRefreshedAt` | |
| `connectedAt`, `revokedAt?` | |
| `scopes[]` | |
| `status` | `active` \| `expired` \| `revoked` \| `error` |
**Indexes:** unique `ownerId` (one connection per user); **unique partial index on `igUserId` where `status = "active"`** (one ByteReel user per Instagram account, PRD decision #24d; the OAuth callback rejects an account already actively connected to a different user with `INSTAGRAM_ACCOUNT_IN_USE`); `{ status: 1, tokenExpiresAt: 1 }` (refresh job).

### 8.12 `posts`
| Field | Notes |
|---|---|
| `ownerId`, `projectId`, `renderId`, `connectionId` | |
| `caption` | Instagram caption + hashtags (≤ 2,200 chars) |
| `mode` | `now` \| `scheduled` |
| `scheduledAt?` | UTC; displayed in the user's timezone |
| `approval` | `{ id, renderId, mp4Sha256, connectionId, igUserId, captionHash, approvedBy, approvedAt }` (`id` = approval id, new for every approval) |
| `state` | §7.4 |
| `igContainerId?`, `igMediaId?`, `permalink?` | |
| `jobId?`, `attempts`, `nextAttemptAt?`, `lastError?` | |
| `publishedAt?`, `createdAt`, `updatedAt` | |
| `publishKey` | unique idempotency key for the publish operation: `pub:{projectId}:{renderId}:{connectionId}:{approvalId}` |
**Indexes:** unique `publishKey`; `{ ownerId: 1, createdAt: -1 }`; `{ state: 1, scheduledAt: 1 }`; partial unique on `(projectId)` where `state ∈ {scheduled, publishing, outcome_unknown}` (one live post per project; `outcome_unknown` included so reconciliation can't race a new post).

### 8.13 `publishAttempts`
`postId`, `ownerId`, `step` (`create_container` \| `poll` \| `publish` \| `reconcile`), `request` (redacted), `response` (redacted), `outcome`, `at`. Audit trail for every publish attempt (PRD §7). **Index:** `{ postId: 1 }`.

### 8.14 `providerUsage`
`ownerId`, `projectId`, `jobId`, `provider` (`gemini` \| `elevenlabs` \| `vercel-sandbox` \| `meta`), `operation`, `model`, `units` (`{ promptTokens, outputTokens, characters, renderSeconds }`), `estCostInr`, `status` (`reserved` | `final` | `failed`), `at`.
**Indexes:** `{ at: -1 }`, `{ ownerId: 1, at: -1 }`, `{ provider: 1, at: -1 }`. Feeds quotas and spend ceilings (§23).

### 8.15 `auditLogs`
`actorId`, `action` (e.g. `storyboard.approved`, `post.published`, `instagram.connected`, `account.deleted`), `subject` `{ type, id }`, `data` (redacted), `at`. TTL: none in V1.

### 8.16 `settings` (singleton, admin)
One document with `_id: "global"`: `version`, `maintenance { active, message }`, `limits { videosPerUserPerDay, projectsPerUserPerDay, planRequestsPerProject, voiceCharactersPerUserPerMonth }`, `ceilings { elevenLabsCharactersPerMonth, geminiRequestsPerDay, sandboxRenderMinutesPerDay, spendInrPerDay }`, `models { planner, speech }`, `voices { enabledPresets[] }`, `updatedAt`, `updatedBy`. Cached for 60 s in memory.
**As built (F35, founder 2026-12-02):** the document exists with its first section only, `emails { resetPerAddressPerDay (1–10, default 3), resetPerDayApp (0–100, default 50; 0 = reset by email off) }`, edited in Admin → Settings (I11/I12, admins only; a version check + audit `settings.updated` in one transaction). Missing → defaults; a read error → defaults + a log line. **Not cached yet:** A7 (the only reader) is rare, so it reads directly and a save applies at once; F36 adds the other sections and may add the 60 s cache for hot paths.

### 8.17 Helper collections (named in API.md; shapes in DATABASE.md)
| Collection | Fields | Indexes |
|---|---|---|
| `rateLimits` | `_id = "<rule>:<sha256(ip, email or userId)>:<windowStart>"`, `count`, `expiresAt` (no raw IP/email) | TTL `expiresAt` |
| `idempotencyKeys` | `ownerId`, `key`, `fingerprint`, `status` (`in_progress` \| `done`), `lockedUntil?` (~60 s; after it the marker counts as abandoned), `responseStatus`, `responseBody`, `createdAt` | unique `{ ownerId, key }`; TTL 24 h on `createdAt` |
| `usageCounters` | `ownerId`, `kind` (`videos` \| `projects` \| `voiceChars`), `period` (`YYYY-MM-DD` or `YYYY-MM` in the user's timezone), `count`, `expiresAt` | unique `{ ownerId, kind, period }`; TTL `expiresAt` |
| `notifications` | `ownerId`, `schemaVersion`, `type`, `projectId?`, `postId?`, `title`, `message`, `readAt?`, `createdAt` | `{ ownerId: 1, createdAt: -1 }` |
| `deletionRequests` | `kind` (`account` \| `meta_data`), `status` (`pending`\|`completed`\|`failed`\|`cancelled`), `requestedAt`, `eraseAfter?` (account: +30 days), `completedAt?`, `confirmationCode?` (Meta), `ownerId?`/`igUserId?` (removed when completed), `error?` | partial unique `confirmationCode` where it is a string |
| `deletionLog` | random string `_id` (`acct_…`), `signedUpMonth`, `deletionRequestedMonth`, `erasedMonth`, `reason`, counts, `languagesUsed`, `aiCostRange`, `schemaVersion`: anonymous, kept forever (DATABASE.md 4.26) | none |

---

## 9. Object Storage (Cloudflare R2)

- **One private bucket** per environment: **`reel-app-dev`**, **`reel-app-prod`** (F22; brand-neutral names because the product name may change, BRAND.md §10: do not rename a bucket). No public bucket access, no `r2.dev` address. The API token has **Object Read & Write on that one bucket only**.
- **Code:** `packages/storage` (F22): `readR2Config` (checks `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, naming what is missing, never printing values), `StorageKeys` (the key builder), `R2ArtifactStore` (`checkBucket`, `put` with an optional create-only mode, `get`, `head`, `presignedGet`; the content type comes from the key's extension; every failure is a `StorageError` with a plain message, the operation and the HTTP status, and a redacted cause). AWS SDK v3 S3 client, region `auto`, endpoint `https://<account>.r2.cloudflarestorage.com`, path-style, connection timeout 5 s, request timeout 120 s, 3 attempts. `get` returns "missing" only for R2's `NoSuchKey`; workers call `checkBucket()` at start so a wrong bucket fails loudly. Check: `npm run storage -- check`.
- **Key layout** (built only by `StorageKeys` from validated ObjectIds (24 lowercase hex) and hashes, never from client or model input; anything else, `..`, slashes in ids and empty values are refused):
```
users/{ownerId}/speech/{cacheKey}/audio.mp3
users/{ownerId}/speech/{cacheKey}/alignment.json
users/{ownerId}/speech/{cacheKey}/alignment.normalized.json
users/{ownerId}/projects/{projectId}/renders/{renderId}/timeline.json
users/{ownerId}/projects/{projectId}/renders/{renderId}/captions.json
users/{ownerId}/projects/{projectId}/renders/{renderId}/output.mp4
users/{ownerId}/projects/{projectId}/renders/{renderId}/thumbnail.jpg
users/{ownerId}/projects/{projectId}/renders/{renderId}/frames/{n}.png
users/{ownerId}/projects/{projectId}/renders/{renderId}/qa.json
healthcheck/{UTC timestamp}-hello.txt     ← only `npm run storage -- check` (F22); the app never writes outside users/
```
  - `{cacheKey}` in a key is the 64 hex characters of the speech `cacheKey` (stored in MongoDB as `sha256:<hex>`), without the `sha256:` prefix.
  - `{n}` in `frames/{n}.png` is a whole number 0–9999.
  - **Decision (F22): no storyboard copy in R2.** The former `plans/{planVersionId}/plan.json` and `review.html` keys are dropped for now: MongoDB `planVersions` holds every version, and the render step reads the plan from there. Add them back only if a step really needs a file.
  - Content types are limited to JSON, MP4, MP3, PNG, JPEG and plain text (no HTML is ever served from the bucket).
- **Writers and locks (MUST for F23, from the F22 code review).** R2 has no lock objects; MongoDB provides them:
  1. **Speech:** the unique `{ownerId, cacheKey}` `speechArtifacts` document is the lock. Claim it as `pending` with a conditional insert **before** calling ElevenLabs; whoever loses waits for `ready` or reuses it. No double payment, no audio and alignment from two different requests.
  2. **Renders:** a **new `renderId` for every attempt**, so two attempts never write into the same folder.
  - *As built (F23):* 1–3 as described (`packages/db/src/speech-artifacts.ts`, `apps/web/lib/video/run-generate-job.ts`); the provider's answer AND the paid audio bytes are saved on the `speechArtifacts` document in one write BEFORE any upload (bytes removed once ready), so a failed upload, a crash, a retry, a Try again or another job of the owner uploads them and never pays again; a fresh claim without a saved answer is never taken over (not even by its own job) until it is 10 minutes old; waiting for a claim uses `step.sleep`; a job that ends releases its claims; every ElevenLabs request is counted before it is sent and logged in `providerUsage` (code review, 2026-11-16); `already_exists` is accepted only when the stored file has the same SHA-256. 4 is for F30.
  3. **Finished artifacts are uploaded create-only** (`put(key, data, { createOnly: true })`, `If-None-Match: *`): an existing file is never overwritten (`StorageError` `already_exists`).
  4. **Publishing:** the publish job verifies the R2 object's SHA-256 against `renders.mp4Sha256` before sending it to Instagram.
- **Access:** the browser plays and downloads via **presigned GET URLs** (TTL 15 min = `presignedGet` default 900 s; the code refuses more than 7200 s), issued only after an ownership check. Downloads use `Content-Disposition: attachment; filename="<title>.mp4"` (safe ASCII) plus `filename*=UTF-8''…` (RFC 5987) when the title isn't plain ASCII, e.g. Hindi.
- **Instagram fetch:** Meta needs a **public URL** for `video_url`. We issue a presigned GET with a TTL of **2 hours** (enough for container processing), used only for that container (decision D5). Verify during integration that Meta accepts presigned R2 URLs with query strings; if it doesn't, use a short-lived Next.js proxy route `/api/media/{token}` that streams from R2.
- **Integrity:** `put` computes the SHA-256 before upload, sends it as the upload checksum (R2 refuses the upload if the bytes differ), saves it on the object (`x-amz-meta-sha256`, returned by `head`) and returns it; the caller stores it in MongoDB, and the render worker verifies inputs before rendering.
- **Lifecycle:** keep everything in V1. Later: delete preview frames after 30 days, and delete unreferenced speech after 90 days.
- **Account deletion:** delete the `users/{ownerId}/` prefix (§22).

---

## 10. Authentication, Access Control and User Isolation

### 10.1 Sign-up and login (email + password form)
- **Better Auth email/password** with the MongoDB adapter, httpOnly secure session cookies (SameSite=Lax), 30-day sessions with rolling refresh.
- **Sign-up form:** name, email, password, confirm password. **Login form:** email, password.
- **Password rules:** minimum 8 characters (max 128); hashed by Better Auth (scrypt); never logged or returned.
- **No email in V1 except password-reset emails** (decision D3, changed by the founder on 2026-12-02 for F35), which means:
  - **no email verification:** the private-beta allow-list (§10.2) controls who can sign up instead;
  - **self-service "forgot password" by email (F35):** the login page always shows *"Forgot your password?"* → `/forgot-password` → an email (sent with **Resend**, a plain HTTPS call, `RESEND_API_KEY` + `EMAIL_FROM`) with a **one-time reset link** (valid 1 hour) → `/reset-password` → new password, every session logged out, the login lock cleared. The answer is the same whether or not the email has an account (the lookup and sending happen after the answer); limits: per email address 3 per India day and per IP 10 per hour, 50 sent emails per IST day for the whole app (the per-address and daily limits are editable in Admin → Settings, F35; a daily limit of 0 switches reset by email off). Without a Resend key the page says reset by email isn't switched on yet, with the contact address;
  - **as a backup, an admin creates a one-time reset link** (valid 1 hour, admins only) in the admin page and shares it with the user directly (§24.3). A new link (email or admin) cancels the older one.
- **Brute-force protection:** login and sign-up are rate-limited per IP and per email (e.g. 5 attempts per 15 min). After 10 failed logins, the account is locked for 15 min.
- **No account enumeration:** login failures always show *"Email or password is incorrect"*. Conscious private-beta exception: sign-up tells the person whether their email is not invited or already has an account (clear messages for invited people), protected by the sign-up rate limit (5 per 15 min per IP). Revisit when sign-up opens to the public.
- **Logout** on every page (user menu). Changing the password revokes the user's other sessions.
- **Better Auth lockdown:** only the 7 auth endpoints documented in API.md §3.2 are exposed (sign-up, sign-in, sign-out, get-session, change-password, reset-password with a reset link's token, request-password-reset). **F35:** reset-password (A6) and request-password-reset (A7) are answered by our `/api/auth/[...all]` route handler itself, never by Better Auth. Every other Better Auth default endpoint (update-user, delete-user, list/revoke sessions, change-email, Better Auth's own request/forget/reset password, email verification, account linking, …) is disabled with `disabledPaths` and also blocked by the route handler, which allows only that list and answers 404 otherwise. Our own `/api/v1` endpoints cover profile changes, account deletion and the admin's reset links.
- **Server-owned user fields:** every additional user field is declared with `input: false` (`role`, `status`, `failedLoginCount`, `lockedUntil`, `lastLoginAt`, and the defaults `timezone`, `defaultLanguage`, `defaultVoiceGender`, which change only through `PATCH /api/v1/me`). A user can never set them through sign-up or any auth endpoint.

### 10.2 Private beta allow-list
- Better Auth `databaseHooks.user.create.before` rejects sign-up unless the email is in `allowlist`.
- A rejected email sees a friendly *"ByteReel is in private beta — request access"* message on the sign-up form.
- Admins add emails through the admin page (§24.3).

### 10.3 Authorization
- **Roles:** `creator` (default) and `admin`.
- **Ownership rule:** every repository method takes `ownerId` as a required parameter and includes it in every filter. There is **no** "find by id" without the owner. Enforced by:
  1. a typed repository API (`projects.get(ownerId, projectId)`),
  2. a lint rule / code-review checklist item forbidding raw collection access outside `packages/db`,
  3. integration tests asserting user A can't read or modify user B's data (every route).
- **Another user's resource is answered with `404 NOT_FOUND`, never `403`**, so a caller can't even learn that the id exists (`403 FORBIDDEN` is only for "not an admin" and the Origin check). The repository's owner-scoped lookups make this automatic: a foreign id simply isn't found.
- **REST route handlers under `/api/v1`** (PRD decision #22; API.md) call `requireUser()` first; IDs from the client are treated as untrusted and always re-checked with the owner.
- **Inngest functions** receive `{ ownerId, projectId, jobId }` in the event, and re-load and verify ownership before acting.
- **Presigned URLs** are generated only after an ownership check, and expire quickly.

### 10.4 Model boundaries
The planner model **cannot** set ownership, approve plans, choose storage paths or affect credentials. Those fields are stripped and assigned by code (already implemented in `planner-output.ts`).

---

## 11. Application Routes (UI)

| Route | Screen | Primary action |
|---|---|---|
| `/` | Landing (beta) | **Sign up** / **Log in** |
| `/signup` | Sign-up form: name, email, password, confirm password | **Create account** |
| `/login` | Login form: email, password; "Forgot your password?" → `/forgot-password` (F35) | **Log in** |
| `/forgot-password` | F35: email → "Check your inbox" (or "reset by email isn't switched on yet") | **Send reset link** |
| `/reset-password?token=…` | Opened from the reset email or an admin-issued link: new password + confirm; invalid / used link → "Send a new link"; done → "Password updated" | **Set new password** |
| `/access-pending` | Email not on the allow-list | Request access (mailto/form) |
| `/dashboard` | Project library: cards with thumbnail, title, state badge, updated time; tabs *Drafts / Ready / Scheduled / Published* | **+ New video** |
| `/projects/new` | **① Idea:** topic or notes box, *Brainstorm with AI*, language chip, voice chip (Female/Male with ▶ preview) | **Create storyboard** |
| `/projects/[id]/storyboard` | **② Review storyboard:** scene cards (narration editable, visual plan, pattern badge, warnings), estimated duration, revision chat, version history + undo | **Approve & generate video** |
| `/projects/[id]/video` | **③ Generate & review:** progress steps → player, caption correction, revision chat | **Continue to publish** (+ Download) |
| `/projects/[id]/publish` | **④ Publish:** exact video + destination account, editable caption/hashtags, *Publish now* / *Schedule* | **Publish now** / **Schedule** |
| `/settings` | Instagram connection (connect/disconnect), defaults (language, voice, timezone), change password, delete account | **Connect Instagram** |
| `/admin` | Staff: invite list, users, API costs (F34); admins only: **Settings** (F35: password-reset email limits; F36: jobs, failures, spend, the rest of the settings) (§24.3) | — |

**UI rules (PRD §3):** a 4-step stepper on every project page; one primary button; the server state decides which step is active and what's enabled; every failure shows a plain message + **Retry**; mobile-first layouts; storyboard narration editing is inline (creates a `user_edit` plan version on save).

**Voice preview:** static, pre-generated MP3 samples per preset in `public/voices/` (generated once, so no per-click ElevenLabs cost).

---

## 12. API Design

**Superseded by decision #22 (REST API).** The API is a versioned REST API under `/api/v1`, plus Better Auth at `/api/auth/*` (locked down to the six documented endpoints). Every endpoint, with its auth, owner check, input, errors and examples, is specified in **[docs/API.md](API.md)** and **[docs/openapi.yaml](openapi.yaml)**. Those two files are the source of truth. This section used to list Server Actions and `/api/instagram/*` routes; that design is no longer used.

Every endpoint still follows the same order: auth → input validation (Zod) → owner check (another user's item answers 404, see §10.3) → service call → typed result.

---

## 13. Background Workflows (Inngest)

### 13.1 Functions

| Function | Trigger | Concurrency / limits | Steps (each checkpointed) |
|---|---|---|---|
| `plan-video` | `plan.requested` | key `ownerId`, limit 2; global limit 5 | load project → quota check → Gemini plan (+1 repair) → validate → insert `planVersion` → project `storyboard_ready`. **As built (F15):** steps `start` → `ask-1` (one Gemini request) → `ask-2` (the repair, only if needed) → `save` or `fail-…`; each request is counted on the job before it is sent and its answer saved as soon as it arrives (DATABASE.md §4.9 `planner`); 2 retries per step; Inngest timeouts start 15 min, finish 20 min; code `apps/web/inngest/functions/plan-video.ts`, `apps/web/lib/plan/run-plan-job.ts` |
| `revise-plan` | `revision.requested` | key `projectId`, limit 1 | load base version → Gemini revise → validate → diff → insert version → state. **As built (F18):** the same durable steps as `plan-video` (`runPlanJob` with a `prepare` hook: `start` → `ask-1` → `ask-2` repair → `save`/`fail-…`; count before sending, save each answer, 2 retries per step), the revision prompt in `packages/pipeline/src/planning/revision.ts` (current storyboard + change request as delimited data); ONE concurrency limit shared with `plan-video` (`PLANNER_CONCURRENCY` in `apps/web/inngest/client.ts`, `scope: env`: 2 per creator and 5 in total across both functions; one per project anyway); code `apps/web/inngest/functions/revise-plan.ts`, `packages/db/src/revisions.ts` |
| `generate-video` | `video.generate.requested` | key `ownerId` limit 1; global limit **📏 2** | verify approval → spend check → **speech per scene** (`step.run` per scene, cache-aware) → validate audio + alignment → compile timeline/captions → upload → **render** (invoke `render-video`) → validate MP4 → project `video_ready`. **As built (F23):** ONE limit, `scope: env`, fixed key, **limit 1 for the whole app** (`VIDEO_CONCURRENCY` in `apps/web/inngest/client.ts`; Inngest counts steps, so a render, one step, never overlaps another; other videos wait, "Waiting to start…"); retries 3 per step; timeouts start 2 h, finish 2 h. Steps: `start` (job running; language and approval re-checked; `checkBucket()`: R2 refusing ends the job at once; inside the job's error handling, so it is never left running) → `reserve-voice` (all narration still to record, creator 3,000 + app 9,000 a month, BEFORE any ElevenLabs call) → `speech-1…N` (speech lock; every request counted right before it is sent and logged in `providerUsage`; answer + paid bytes saved before the create-only upload; a lock held by another run → `step.sleep` 60 s and look again) → `render` (new `renderId`; narration downloaded and SHA-256 checked; the render child process does timing, captions v2, the v4 render with the music bed, a JPEG thumbnail, the MP4 checks; files uploaded create-only; render saved and project `video_ready` in one transaction; work folder removed). No `render-video` function and no Sandbox: rendering runs on this computer (§15, decision F23). Code `apps/web/inngest/functions/generate-video.ts`, `apps/web/lib/video/run-generate-job.ts` |
| `render-video` | invoked | global limit **📏 1–2** (Sandbox cost) | create Sandbox → run render-worker → wait for completion (poll with `step.sleep`) → verify the R2 outputs → teardown. **Not built (F23):** the render runs inside `generate-video` on this computer; the online render setup is decided at go-live (F38) |
| `recaption-video` | `video.recaption.requested` | key `projectId`, limit 1 | apply overrides → recompile captions → render → validate. **As built (F25): id `fix-captions`**, the SAME one-at-a-time limit as `generate-video` (`VIDEO_CONCURRENCY`: a caption render never overlaps a video render); retries 3 per step; timeouts start 2 h, finish 2 h. Steps: `start` (job running; R2 bucket checked) → `render` (new `renderId`; the video's EXISTING recordings downloaded and checked by SHA-256 and cache key, **no voice dependency at all**: missing narration fails the job, it never records; the render child compiles timeline + captions, applies the fixes per phrase, renders v4 with music, thumbnail, MP4 checks; files create-only; the new render saved as the project's video). Code `apps/web/inngest/functions/fix-captions.ts`, `apps/web/lib/video/run-caption-job.ts` |
| `publish-post` | `post.publish.requested` (optional `ts` for scheduling) | key `connectionId` limit 1 | `step.sleepUntil(scheduledAt)` → **re-check approval** (§18) → check the publishing limit → create container → poll status (`step.sleep` 15 s, up to 10 min) → publish → save permalink. **As built (F30/F31):** key `postId` limit 1 (tidiness); no `ts`: the event is sent at once and a scheduled post's run does `schedule` → `step.sleepUntil(scheduledAt)` (at most 7 days) → `wake` (only while the post is still `scheduled`, else it ends quietly; > 1 h late → missed, never posted) → the F30 steps; `finish: "8d"`; `cancelOn: job.cancelled` (H5); F32: a `renew-token` step after `start` renews the approved connection's token when it has < 10 days left (§17.6); code `apps/web/inngest/functions/publish-post.ts`, `apps/web/lib/publish/run-publish-job.ts`, `packages/db/src/scheduled-posts.ts` |
| `reconcile-publish` | `post.publish.unknown` | key `postId` | list recent media → match by container/caption/time → `published` or safe retry |
| `refresh-instagram-tokens` | cron daily 03:00 IST | — | refresh tokens expiring in < 10 days (and older than 24 h). **As built (F32):** cron `TZ=Asia/Kolkata 30 10 * * *` (10:30 AM IST, when the founder's computer is usually on) **and** the event `instagram.tokens.refresh.requested` (tests, or "Send event" in the Inngest Dev Server); concurrency 1; steps `find-due` → `renew-<connectionId>` per connection; code `apps/web/inngest/functions/refresh-instagram-tokens.ts`, `apps/web/lib/instagram/token-renewal.ts` (§17.6). **F33:** the same ONE daily function, now shown as **"Daily maintenance"** (id unchanged), also does the account deletion work: `deletion-cleanup` (deletes any Instagram connection left for a pending deletion) → `find-erase-due` → `erase-<requestId>` per account whose 30 days are over (at most 50; DATABASE.md §6.7 step 4; `apps/web/lib/account/erase-server.ts`); extra event `daily.maintenance.requested` |
| `sweep-stuck-jobs` | cron every 15 min (F18: the on-read rule, `packages/db/src/stuck-jobs.ts`, covers `plan` and `revise` jobs) | — | jobs `running` with no update for > 30 min → mark failed with a retry option (one short transaction that also clears `activeJobId`); jobs still `queued` after ~2 min → **re-send their event** (event id = the job key, so Inngest drops a duplicate). **F15: not a cron yet.** The same rule runs whenever an active plan job's status is read (C6, E1, the project page): running with no update for 10 min → failed (retryable); unsent event → re-sent after 15 s, sent but not started → re-sent every 2 min; queued 15 min → failed (API.md §8.5). The cron comes with the longer jobs (F23). **F23:** still no cron (kept simple); the on-read rule now covers `generate` jobs too (also on the My videos cards): a video job is failed (`INTERNAL`, retryable) only when nothing in the whole video queue moved for 15 min (its own progress or queue time, and every other video job's progress/start/finish), so a video waiting for its turn is never failed for waiting; a render writes progress every 2 s |
| `spend-rollup` | cron hourly | — | aggregate `providerUsage` → ceilings cache |

### 13.2 Rules
- **Every step is idempotent** (keyed by job + stage + scene). Inngest's retries replay completed steps from memo.
- **Retries:** transient provider errors use a ≤2 retry policy honoring `Retry-After` (as in the prototype). Inngest function-level retries are 3 for infrastructure errors. Non-retriable errors use Inngest's `NonRetriableError`.
- **Cancellation:** `cancelOn` matches `job.cancelled` with the same `jobId`; steps also check `cancelRequestedAt`. **As built (F23):** no `cancelOn`; every video step checks `cancelRequestedAt` itself (so the job always ends in a known state), and during a render the worker checks it every 2 s and stops the renderer with Remotion's cancel signal.
- **Vercel function duration:** each step must finish within the plan's function limit. Long waits use `step.sleep` / `step.waitForEvent`, never in-process waiting. Rendering happens **in the Sandbox**, not in the function.
- **Events carry IDs only** (no plan bodies, no secrets).
- **Dev vs cloud mode (F15):** `apps/web/inngest/client.ts` never guesses: dev mode only when `INNGEST_DEV` asks for it (`npm run dev` sets `INNGEST_DEV=1`; the local Inngest Dev Server, `npm run inngest`, http://localhost:8288; or a local Dev Server address such as the e2e test's http://localhost:8299). Otherwise cloud mode on any host, with `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` required. `INNGEST_DEV` is refused on Vercel, and `INNGEST_DEV=1` is refused in a production build (dev mode turns signature checks off). App id: the fixed, brand-neutral `reel-app` (BRAND.md §10: never change it). `/api/inngest` has `maxDuration` 300 s (one Gemini request may take 180 s).

---

## 14. Generation Pipeline in the Application

The stages are exactly those of PIPELINE_DESIGN §8; the application adds persistence and ownership.

```
approveStoryboard ─► generate-video
   1. verify approval: storyboardApprovals.planHash == planVersions.planHash (current)
   2. spend + quota check (§23)
   3. for each scene (sequential, to respect provider limits):
        cacheKey = hash(narration, mapping, voiceId, model, settings, format, seed)
        speechArtifacts.find(ownerId, cacheKey) → reuse, or
        ElevenLabs TTS with timestamps → R2 (audio + both alignments) → speechArtifacts(ready)
        validate audio duration and alignment arrays; map normalization (numbers/acronyms)
        uncertain mapping → job needs_input ("check scene N wording")
   4. compile timeline + captions (deterministic) → R2; frames must be 1,800–2,700
        else needs_input "return for plan adjustment"
   5. renderInputHash → existing ready render for this owner? reuse : invoke render-video
   6. validate MP4 (1080×1920, 30 fps, H.264, AAC track, duration ±1 frame, decoded frame count)
   7. renders.status=ready → project.currentRenderId, state video_ready
```

**Revision effects** follow PIPELINE_DESIGN §9 (visual-only → no speech; one scene's narration → that scene's speech only; voice switch → all scenes; caption edit → captions + render only).

**Brainstorm and Instagram caption** are short Gemini calls made synchronously from server actions (with a timeout of 30 s). If they're slow or busy, the UI shows "busy, try again"; they never block the main flow.

---

## 15. Rendering Subsystem (Remotion on Vercel Sandbox)

> **Decision (F23, founder 2026-11-15): render on this computer for now.** The video is rendered inside the `generate-video` worker, in its own Node process (`packages/pipeline/src/pipeline/render-child.ts`, run with tsx; IPC for progress, the result and Cancel), with the existing Remotion path. Its temp folder is the job's work folder inside the project (`runs/.tmp/generate/<renderId>/tmp`), removed after success or failure. It gets only the environment rendering needs (PATH, HOME, NODE_ENV, the locale, TZ, `REMOTION_SHARED_MEMORY_BACKEND`, its TMPDIR: no secrets, no other `REMOTION_*` name) and runs detached in its own process group: Cancel or the 20-minute limit sends "cancel" first, then kills the whole group (Chrome, ffmpeg) after 20 s. Vercel Sandbox (below) is NOT used now; where videos are rendered online is decided at go-live (F38).

### 15.1 Why separate
Rendering 60–90 s of 1080×1920 video takes minutes of CPU (≈4–5 min locally in the prototype). It can't run inside a normal serverless function, so it runs in an isolated, short-lived **Vercel Sandbox** microVM.

### 15.2 Lifecycle
1. `render-video` creates a Sandbox (Node 24 runtime, timeout ≈ 15 min, vCPUs **📏** chosen from the benchmark).
2. Provisioning: a pre-built **render-worker bundle** (Remotion bundle + fonts + composition, built in CI and stored in R2 or a snapshot) is downloaded. No `npm install` at render time if avoidable. **📏** measure cold-start time.
3. The worker receives a **render job token** (short-lived, scoped to the inputs) plus presigned GET URLs for `timeline.json`, `captions.json` and scene audio, and presigned PUT URLs for the outputs. **No long-lived credentials go into the Sandbox.**
4. The worker verifies input hashes → renders the MP4 + thumbnail + preview frames → uploads via the presigned PUTs → writes a completion record (stdout JSON).
5. The function reads the result, verifies the R2 objects (size, hash) and **tears down the Sandbox** in a `finally` step.

### 15.3 Determinism and validation
The composition version (git SHA of `packages/video`) is part of `renderInputHash`. MP4 validation runs after upload (in a Sandbox or a lightweight probe) using the prototype's `validation/mp4.ts`.

### 15.4 Failure handling
Sandbox creation failure / timeout → retry once → `generate_failed` with **Retry**. Speech artifacts are kept, so the retry costs only render time.

### 15.5 Benchmark and fallback (📏 P3/P4)
Measure cold start, render time and cost per 60/90 s video at 2/4/8 vCPUs. If too slow or costly: **fallback A** is Remotion Lambda (AWS); **fallback B** is a small always-on VPS render worker pulling jobs (cheapest at low volume). The `Renderer` interface keeps this swappable.

### 15.6 The video engine: style v4 "hero visuals" (F22b, 2026-11-15)
- **Inputs:** only `timeline.json` and `captions.json` (schema version 2) plus the scene audio. The compiler (`packages/pipeline/src/timing`) writes everything the screen needs: per scene a **hero track** (`heroes`: which object is on screen from which frame; `timing/heroes.ts`) and per caption its **words** with frames and a key-term flag. The renderer has no randomness and no AI.
- **Hero choice:** the planner picks `hero` per narration block from the hero catalog (`planning/hero-catalog.ts`, 46 names with keywords, shared with the prompt and the storyboard screen); its "none" is stored as `hero: null` and shows the scene icon in a medallion (no keyword guess). Without a pick the compiler uses a free, deterministic keyword fallback (events on content objects, then spoken words, with hold/look-ahead/no-flicker rules; generic words such as "time" or "monthly" are label-only and never spoken cues; a spoken word switches to a hero of another group only after 3 s), else an object label, else the scene icon in a medallion. Old plans without `hero` render unchanged (the field is optional and omitted, so their hash is unchanged).
- **Temporary files:** every render and tool keeps its temporary files inside the project (`runs/.tmp` via `TMPDIR`, set by the npm scripts, `tools/project-tmp.ts` and `apps/web/scripts/dev.mjs`), because Remotion and Chrome use the process temp folder, not `RenderJob.workDir`. Never `/tmp` (shared on the dev machine).
- **Composition** (`packages/video/src/Explainer.tsx`): backdrop → one layout per pattern (`scenes/`) with the hero layer (`heroes/HeroLayer.tsx`) and a camera → light-wipe transitions → phrase captions → progress bar → narration + music bed. Hero artwork: `heroes/*.tsx` (no SVG/CSS filters: glows are gradient shapes, for render speed).
- **Music bed:** generated in Node at render time (`pipeline/music.ts`, about 1.5 s), written into the render's public folder; one switch `BACKGROUND_MUSIC`. Silent fixture renders never get music.
- **Encoding:** JPEG frames, H.264 CRF 26 (`RENDER_SETTINGS` in `pipeline/render.ts`). Measured locally on 2026-11-15 (8 threads, Remotion's default concurrency 4), 68 s water-cycle video: old engine 78 s / 2.9 MB, v4 sample 241 s / 17.9 MB, **v4 engine about 105 s idle, up to 140 s busy / 6.6 MB** depending on other load on the machine (details in F22b). Concurrency 6 was about 10% faster on this machine; the Sandbox benchmark (§15.5) picks the value for production.
- **Review tools:** `tools/video/rerender-run.ts` (free re-render of a recorded run), `tools/video/hero-gallery.ts` (the hero library as stills), `tools/video/contact_sheet.py` (frames of an MP4 in a grid). Temporary files stay inside the run folder or the given work folder.

---

## 16. AI Provider Integration

### 16.1 Gemini (planner)
- Adapter from the prototype (`@google/genai`, streaming, structured JSON output).
- **Model config:** one model, `GEMINI_MODEL` (currently `gemini-3.6-flash`). **No automatic model fallback** (decision D4). When Gemini stays busy after the allowed retries, the job fails with `PROVIDER_BUSY` and the creator sees: *"Our AI is very busy right now. Your idea is saved; please try again in a few minutes."* with a **Try again** button. Changing the model is an admin config change, recorded on each plan version (`plannerUsage.model`).
- Schema compatibility: no `minItems`/`maxItems` in the response schema (verified incompatibility); limits are enforced by our validation + one repair.
- **Brainstorm (C7, F14):** its own model, `GEMINI_BRAINSTORM_MODEL` (optional, default `gemini-3.1-flash-lite`; PRD decision #26), sent with `thinkingConfig { thinkingLevel: "low" }` (gemini-3.6-flash took 55–57 s on the free tier); same adapter, no retries of its own; `packages/pipeline/src/brainstorm/` runs it with a **30 s limit for the whole brainstorm**, at most 2 quick retries for busy errors (never past the 30 s), 1 repair of an invalid answer, then `PROVIDER_BUSY` with the brainstorm wording *"Our AI is very busy right now. Please try again in a few minutes."* (no project exists). Each request is logged in `providerUsage`.
- **Instagram caption (H1, F29):** the storyboard model `GEMINI_MODEL` (optional override `GEMINI_CAPTION_MODEL`), `thinkingLevel: "low"`, the same 30 s runner pattern as brainstorm (`packages/pipeline/src/post-caption/`: at most 2 quick retries, 1 repair), input = the approved storyboard (title + each scene's narration) as delimited data; counts 1 of the project's 20 AI requests; the answer is saved as `projects.captionDraft`. Each request is logged in `providerUsage` (`operation: "caption"`, `errorCode` on failures).
- Timeouts: 180 s per request (**240 s since F26**, `PLAN_REQUEST_TIMEOUT_MS`: on 2026-11-17 a slow Gemini ran every change request past 180 s; 240 s still fits one step under Vercel's 300 s); at most 3 requests per plan job (initial + up to 2 transient retries) plus 1 repair. **As built (F15):** at most **4 requests per job attempt** in any mix (the first answer with up to 2 retries for busy/network errors, the repair with retries while the 4 last), counted on the job before each request; waits 2 s then 5 s, or the Retry-After (up to 60 s; longer → `PROVIDER_BUSY` at once). **Since after F26 (2026-11-18): waits 20 s then 60 s** (`PLAN_RETRY_BACKOFF_MS`; on 2026-11-17 Gemini answered 503 "high demand" three times within seconds, so every retry landed in the same spike); a Retry-After longer than our wait is honoured up to 60 s, a shorter one doesn't shorten it. The wait is an Inngest retry: no server is busy and nothing is paid while waiting. A Try again (E2) starts a new attempt with a new budget; an attempt counts 1 toward the project's 20 when it sends its first Gemini request.
- **Data use:** on the free tier, Google may use content to improve its products. **Before real beta users, switch to the paid tier** (§22).

### 16.2 ElevenLabs (speech)
- Adapter from the prototype (REST, `eleven_multilingual_v2`, with timestamps, `previous_text`/`next_text`, fixed seed, `mp3_44100_128`).
- **Voices are a backend detail:** creators only ever see "Female voice" / "Male voice". Voice names, voice IDs and provider names are never sent to the frontend or shown in the UI (the creator API returns only `preset`, `gender`, a generic `label` and a pre-recorded sample).
- **Voices:** 4 configured presets (English F/M, Hindi F/M; Hinglish uses Hindi). On the free plan, only **premade** voices work via the API (currently Alice/Daniel for English). Indian-accent library voices need a paid plan (§25).
- **Budget:** a per-job character cap (1.5× narration) and per-user/global monthly ceilings (§23). Characters are counted **before** sending.
- Error policy: transient → ≤2 retries; `402`/quota/voice errors → non-retriable with a clear message; **no silent voice substitution**.

### 16.3 Prompt-injection posture
User notes and topics are passed as **data** inside clearly delimited sections (F15: `buildCreatorIdeaPrompt`, the idea text in `<<<CREATOR IDEA … CREATOR IDEA>>>` and a picked brainstorm choice in `<<<PICKED IDEA … PICKED IDEA>>>`; marker characters in creator text are removed so it can't close its block). The model's output is strictly schema-validated, and it has no tools and no side effects. The worst case is a bad plan, which the creator reviews before anything is generated.

---

## 17. Instagram Integration (Meta)

### 17.1 Setup
- **Meta developer app** with the **Instagram API with Instagram Login** product.
- Permissions: `instagram_business_basic`, `instagram_business_content_publish`.
- Redirect URI: `https://<domain>/api/v1/instagram/callback`; deauthorize and data-deletion callback URLs configured.
- **App Review** with a screencast of the connect + publish flow is needed before non-tester users can connect. Until then, testers are added in the app dashboard.

### 17.2 Connect flow
```
User → /api/v1/instagram/connect → (state = signed{sessionId, nonce, exp})
     → www.instagram.com/oauth/authorize?client_id&redirect_uri&scope&response_type=code&state
Meta → /api/v1/instagram/callback?code&state
     → verify state → POST api.instagram.com/oauth/access_token (short-lived token, user_id)
     → GET graph.instagram.com/access_token?grant_type=ig_exchange_token (long-lived, ~60 days)
     → GET graph.instagram.com/me?fields=user_id,username,account_type,profile_picture_url
     → account_type must be BUSINESS or MEDIA_CREATOR, else INSTAGRAM_ACCOUNT_INELIGIBLE
     → user_id must not have an active connection owned by another user, else INSTAGRAM_ACCOUNT_IN_USE
     → encrypt + store token → redirect to /settings or back to the publish step
```
*(Exact endpoints and versions are verified against Meta's current docs during implementation.)*

**As built (F28, checked against Meta's "Business Login for Instagram" and "Get started" pages on 2026-11-22):** the endpoints above are as documented; `/me` is called as `graph.instagram.com/v27.0/me` (the version Meta's page shows); the code exchange answer is read whether it is flat or inside `data[]` (its `user_id` is not used: `/me`'s, as text); `/me` gets the token as `access_token=` in the address, as Meta documents; `account_type` is `Business` / `Media_Creator` in Meta's docs and is compared in any case. The state also carries `returnTo` (API.md G2). The redirect URI is `INSTAGRAM_REDIRECT_URI`, or when empty `BETTER_AUTH_URL` + `/api/v1/instagram/callback` (`http://localhost:3000/api/v1/instagram/callback` locally); it must match the Meta app's setting exactly. Until Settings exists (F33) connecting happens on Step 4 and `returnTo=settings` lands on `/dashboard`. Code: `apps/web/lib/instagram/`. Tests use a stand-in Instagram (`E2E_FAKE_INSTAGRAM=1`, test database and test ports only).

### 17.3 Publishing flow (`publish-post`)
1. **Approval re-check** (§18): the post is still `scheduled` (or the expected state), the project is not archived, the owner is `active`, the project's current render and current/approved plan are still the approved ones, and the connection is the approved one, `active`, with an unexpired token and the same `igUserId`.
2. **Limit check:** `GET /{ig-user-id}/content_publishing_limit`. If exhausted → `PUBLISH_LIMIT_REACHED`, post delayed with a notice (never dropped).
3. **Create container:** `POST /{ig-user-id}/media` with `media_type=REELS`, `video_url=<presigned R2 URL>`, `caption`, `share_to_feed=true` → `igContainerId` (saved **before** moving on).
4. **Poll:** `GET /{container-id}?fields=status_code` every 15 s (via `step.sleep`) until `FINISHED` (max ~10 min). `ERROR`/`EXPIRED` → `publish_failed` with a reason.
5. **Publish:** `POST /{ig-user-id}/media_publish?creation_id=<container>` → `igMediaId`; then fetch `permalink`.
6. Record `publishAttempts` for every call; the project becomes `published`.

### 17.4 Unknown outcomes and duplicates
If `media_publish` times out or the network fails, the outcome is **unknown**: we must not blindly retry (that risks a double post). → `outcome_unknown` → `reconcile-publish` lists recent media (`/{ig-user-id}/media?fields=id,caption,timestamp`) and matches by time window + caption hash. Found → `published`; not found after 2 checks → safe to retry the publish with the same container (if it's not expired).

**As built (F30, 2026-11-25; checked against Meta's Instagram API with Instagram Login docs on 2026-11-24, read only: Content publishing, IG User media / media_publish, IG Container, IG Media, error codes, Graph API changelog):** the job is `apps/web/lib/publish/run-publish-job.ts` (Inngest function `publish-post`, one run per post at a time, 3 retries per step) with the Meta client `apps/web/lib/instagram/publish-client.ts` (`graph.instagram.com/v27.0`, token as `access_token`, every call with a time limit). Differences from the plan above:
- **No `content_publishing_limit` call before posting (step 2).** The daily limit is read from `media_publish`'s refusal (code 9 / subcode 2207042) → `publish_failed` `PUBLISH_LIMIT_REACHED` with a plain message and Try again; waiting it out automatically comes with F31.
- **Re-check (§18) at every step** that talks to Instagram: before the container, at each status check and RIGHT BEFORE `media_publish`.
- **Poll:** first check after ~10 s, then every ~20 s; Meta hiccups (5xx, 429, timeouts, 2207001, 2207003, "not ready" 9007/2207027) are retried until a deadline about 10 minutes after the attempt started, then `publish_failed` with Try again. `EXPIRED` → a new container; `ERROR` → `publish_failed`.
- **Never twice (§17.4):** `media_publish` is claimed in the database (`posts.publishAttemptedAt`, set only while null) before it is sent. No clear answer → `outcome_unknown` → reconcile (a step of the same run, not a separate function): reads the container's `status_code` and the account's recent media (`id,caption,timestamp,permalink`); a media with the same caption posted after the claim (−5 min slack) → published. The container still `FINISHED` and no such media twice in a row → the claim is released and the SAME container is published (Instagram publishes a container only once, so this cannot double post). After ~10 min without a clear answer → `publish_failed` ("We couldn't confirm…"); Try again (H6) starts with reconcile. A crash in the middle of `media_publish` marks the post `outcome_unknown` before Inngest's retry.
- **Video link:** a private R2 presigned GET link valid 1 hour, made right before the container; never logged or stored.
- **Stand-in Instagram for tests** (`apps/web/lib/instagram/fake-instagram.ts`, `E2E_FAKE_INSTAGRAM=1`, only with `bytereel_test` on a local test port): the caption picks the case (`[e2e:slow]`, `[e2e:busy]`, `[e2e:error]`, `[e2e:lost]`, `[e2e:limit]`, `[e2e:dropped]`) and an `outage:<igUserId>` document makes reading the account fail; ZERO calls to Meta.
- **Code review fixes (2026-11-26):** reconcile reads with any working token for `approval.igUserId` (not the full re-check); its window starts at the FIRST `media_publish` minus 60 s. **An unconfirmed attempt blocks every new approval**: H2 is refused while any post of the project may be live, whatever its state; H6 then runs **Check again** (`apps/web/lib/publish/check-again.ts`), which only reads Instagram and either saves the post as published or proves it wasn't posted (the flag is cleared and the creator may approve again). It never creates a container or calls `media_publish`. G3 to another account is refused while a post is in flight. Plain stage errors only.

### 17.5 Scheduling races
| Race | Handling |
|---|---|
| Video re-rendered or caption changed after scheduling | The approval snapshot no longer matches → `approval_invalidated`; the creator is notified to re-approve; the job won't publish |
| Revision, narration edit, voice switch, undo or caption fix requested while a post is `scheduled` or `publish_failed` | The request itself moves the post to `approval_invalidated` in the same transaction (before any job runs) and notifies the creator; the post never waits for the job's result |
| Instagram disconnected/reconnected to another account | `igUserId` mismatch → invalidated |
| User cancels while the job sleeps | `cancelOn` + state check → no publish. **As built (F31):** H5 moves the post to `cancelled` (and its waiting job) in one transaction and sends `job.cancelled`; the wake step changes nothing unless the post is still `scheduled`, so even a lost cancel event never posts |
| The job wakes late, or never (F31) | Up to 1 hour late it posts normally; later, or when the sleep was lost (e.g. the Inngest Dev Server restarted), the post is never posted: `publish_failed` `SCHEDULE_MISSED` + notification, found by the job or at read time (stuck-job rule); the creator publishes now or schedules again (a new approval) |
| A re-delivered event starts a second run of the same scheduled job (F31) | Every attempt-1 run of a scheduled post goes through the wake; the wake is a conditional transaction that saves the run id, so only one run moves the post to `publishing`; any other run ends quietly there, and `start` refuses any run but that one (code review MUST 1). No re-send of the start event after the time (Inngest drops a repeated id only for 24 h) |
| Double-click "Publish now" | The `Idempotency-Key` replays the first answer; a separate second approval is blocked by the one-live-post index; the unique `publishKey` keeps one post document per approval. *(As built, F30 code review: what stops a second reel is the post's state, the `media_publish` claim and the rule that an unconfirmed attempt blocks every new approval; see §17.4.)* |
| Token expires before the slot | Refresh cron; if it fails → post `publish_failed` (reason: reconnect) + banner. **As built (F31/F32):** the daily renewal and the publish job's `renew-token` step keep the token alive (§17.6); a dead token makes the connection `expired` (banner + one notification) but does NOT touch scheduled posts; at the time such a post → `publish_failed` `INSTAGRAM_TOKEN_EXPIRED`; reconnecting the same account keeps the approval and Try again posts |
| Two scheduled posts for the same project | Partial unique index (one live post per project) |

### 17.6 Token refresh
Long-lived tokens (~60 days) are refreshed by cron when < 10 days remain (and the token is > 24 h old) via `graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token`. If refresh fails, the connection becomes `expired` and the user sees a reconnect banner.

**As built (F32, 2026-11-28; founder decisions 1–2):**
- **One renewal function**, `renewConnection` (`apps/web/lib/instagram/token-renewal.ts`), used by the daily Inngest function `refresh-instagram-tokens` (§13.1) and by the publish job's `renew-token` step (right after `start`; covers days the computer was off). For one connection: not `active` / no token → nothing; its end has passed → `expired` without calling Instagram; < 10 days left and > 24 h old → `GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=…` (token in the address as Meta documents; 15 s time limit; `apps/web/lib/instagram/refresh-client.ts`); else nothing.
- **New token:** encrypted with the same AES-256-GCM scheme bound to `${ownerId}:${igUserId}`, saved with `tokenExpiresAt` = now + `expires_in` (1 day–1 year accepted, else treated as temporary) and `lastRefreshedAt`, audit `instagram.token_refreshed` (no token). The write is **conditional on the token it started from** (ciphertext + IV, status `active`), so when the cron and a publish job race, the loser changes nothing (it re-reads); a reconnect in between also wins. Code `packages/db/src/instagram-token-renewal.ts`.
- **Dead token** (Meta error code **190** (any subcode) or **102**; code review SHOULD 1: other `OAuthException` codes such as 100, 10, 200–299, 368 are NOT a dead token and change nothing) or **past its end** → connection `expired` + ONE `instagram_reconnect` notification + audit `instagram.token_expired`, in one transaction, only while still `active` with that token (so the daily job never repeats it). **Scheduled posts are not touched** ("paused, nothing lost"): at its time such a post fails `INSTAGRAM_TOKEN_EXPIRED` (the approval re-check), and reconnecting the same account keeps its approval (Try again posts). F31's H2 rule (token valid at `scheduledAt` + 1 h) stays; with renewal it rarely triggers.
- **Temporary problems** (5xx, 429, rate-limit codes 1/2/4/17/32/341/613, timeouts, network, an unreadable answer) and any other refusal → nothing changes; tried again the next day. The daily run takes at most 900 connections (soonest end first; Inngest allows 1,000 steps per run), the rest the next day (code review NICE 3). Token keys missing or a token that can't be decrypted → nothing changes (our setup, not the creator's connection; the server log says so). Tokens and Meta's text never reach a log or an error.
- **Reconnect** (G3, same account) sets the connection `active` again and marks the unread `instagram_reconnect` notifications read; the banner disappears. Disconnect (G4) marks them read too (code review NICE 4). **One status everywhere** (code review SHOULD 2): `effectiveConnectionStatus` reads an `active` connection whose end has passed as `expired` for B1, G1, the Step 4 card and the caption suggestions (H1), so the banner and the card never disagree and Publish/Schedule aren't offered.
- **Tests:** the stand-in (`FakeTokenRefresher`, `E2E_FAKE_INSTAGRAM=1`) answers ok / invalid (190) / unavailable (500) per account; `tests/notifications.test.ts`, `tools/e2e/f32-notifications.ts`.

---

## 18. Approval Enforcement

| Approval | Bound to | Created by | Checked at | Invalidated by |
|---|---|---|---|---|
| **Storyboard** | `planVersionId` + `planHash` | `approveStoryboard` (the creator only) | start of `generate-video` | Any new plan version (edit, revision, undo) |
| **Publish** | `renderId` + `mp4Sha256` + `connectionId` + `igUserId` + `captionHash` | `publishNow` / `schedulePost` (the creator only) | **immediately before** container creation **and** before `media_publish`, and on every publish retry (H6, admin I9). The re-check also requires: project not archived, owner `status = active`, and the project's current render and current/approved plan still the approved ones | Re-render, caption change, disconnect/reconnect, account change, suspension, archive, and **any change requested on the project** (revision, narration edit, voice switch, undo, caption fix): cancelled immediately when the change is requested, not when its job finishes (PRD §7). A `scheduled` **or `publish_failed`** post becomes `approval_invalidated` (archive and account deletion: `cancelled`) |

**Implementation guarantees**
- Approvals are separate immutable documents/snapshots; the model and background jobs can never create them.
- Publish state transitions use **conditional updates** (`updateOne({ _id, state: 'scheduled' }, …)`), so a concurrent edit can't slip through: every change moves the post out of `scheduled`/`publish_failed` in the same transaction, so the `state` filter is the real guard (the approval snapshot itself never changes).
- The UI shows exactly what will be published (video thumbnail, duration, caption, destination `@username`) next to the approve button.

---

## 19. Progress, Notifications and Real-Time Status

- **Progress model:** `jobs.progress = { stage, percent, message }`, updated by Inngest steps (e.g. "Recording narration · scene 3 of 5").
- **Delivery:** simple client polling via TanStack Query: every **2 s** while a job is active, then stop (decision D2). Push updates (Server-Sent Events / Inngest Realtime) are a later improvement. **As built (F15):** a plain `fetch` loop in `components/project/PlanJobPanel.tsx` (no extra library): C6 every 2 s, every 15 s while the tab is hidden (immediately again when it is shown), backing off up to 10 s after network errors, stopped when the job ends or the page is left.
- **Leaving the page:** jobs continue; the library shows the state badge; returning restores the step.
- **Storyboard screen (F16–F18):** `/projects/[id]/storyboard` reads the project and current version on the server; while a change request runs, `components/storyboard/ChangesPanel.tsx` polls C6 the same way (2 s / 15 s hidden / back-off) and reloads the page data when the job ends.
- **Notifications in V1:** in-app only: a banner and toast on the next visit ("Your video is ready", "Post published", "Instagram needs reconnecting"). **No email notifications** (decision D3).
- **As built (F32, 2026-11-28):** **no toasts in V1** (founder). The **bell** in the top bar: its dot is B1's `unreadNotifications`, read on every page load by the app layout; opening it loads B5 (and refreshes the count). **No polling.** Clicking a notification marks it read (B6 `ids`, sent with `keepalive`) and opens its project (`/projects/<id>`, which sends you to the right step) or the reel on Instagram (`post_published`, new tab); "Mark all as read" → B6 `all`. Notifications are written in the SAME transaction as their event: `storyboard_ready` / `storyboard_failed` (plan jobs), `video_ready` / `video_failed` (video jobs; a storyboard that must change is a `video_failed` with its own words), a failed storyboard change (revise) and a failed caption fix also notify (`storyboard_failed` / `video_failed`, failures only), a cancel never; `post_published`, `post_failed` (incl. missed), `approval_invalidated` (F30/F31), `instagram_reconnect` (§17.6). Kept 30 days (TTL index). The **reconnect banner** shows on every signed-in page while the connection is `expired`; "Reconnect Instagram" starts G2 with `returnTo=page:<this page>` and comes back to it. Code `components/app/NotificationsBell.tsx`, `components/app/ReconnectBanner.tsx`, `packages/db/src/notifications.ts`.

---

## 20. Reliability, Idempotency and Error Handling

### 20.1 Idempotency
| Operation | Key |
|---|---|
| Create plan job | `plan:{projectId}:{inputHash}` |
| Generate | `gen:{planVersionId}` |
| Speech per scene | `speechArtifacts (ownerId, cacheKey)` unique |
| Render | `renderInputHash` (reuse) + `render:{jobId}` |
| Publish | `posts.publishKey = pub:{projectId}:{renderId}:{connectionId}:{approvalId}` (a re-approval after a failure or suspend/reactivate gets a new key; one post document per approval. Never-twice itself comes from the post's state, the `media_publish` claim and the unconfirmed-attempt rule, §17.4) |
| Inngest events | event `id` = the idempotency key (Inngest dedupes) |

### 20.2 Retry matrix
| Failure | Retry | User sees |
|---|---|---|
| Gemini 503/504/timeout | ≤2 (Retry-After) then fail; **no model switch** | "Our AI is busy or taking too long right now. Your idea is saved; please try again in a few minutes." (since F26) + Try again |
| Gemini 400 / safety | none | Safety: "We can't make a video about this topic"; 400: internal alert |
| Invalid plan after repair | none | "Couldn't build a good storyboard, try rephrasing" |
| ElevenLabs transient | ≤2 | "Voice service busy" + Retry |
| ElevenLabs 401/402/quota/voice | none | "Voice service unavailable", admin alert |
| Alignment uncertain | none | needs_input: "Please adjust the wording in scene N" |
| Duration out of range | none | needs_input: "Make it shorter/longer" suggestion |
| Sandbox/render failure | 1 | "Rendering failed" + Retry (speech reused) |
| MP4 validation failure | 1 re-render | Same |
| Instagram container ERROR | none | Reason from Meta + Retry |
| Instagram unknown outcome | reconcile | "Checking whether your post went live…" |

### 20.3 Stuck jobs
**F31:** a scheduled post's `publish` job waits `queued` (sleeping) until its time and is never failed for waiting; more than 1 hour after the time it becomes "missed" (`SCHEDULE_MISSED`, never posted), checked on read (project pages, H4, My videos).
`sweep-stuck-jobs` marks jobs with no progress for 30 min as failed (retryable), and clears `projects.activeJobId`. It also re-sends the event for jobs still `queued` after ~2 min (the event is sent after the database commit, so a failed send would otherwise leave the job waiting forever; the event id is the job key, so a duplicate is dropped).

### 20.4 Concurrency
- One active pipeline job per project (`activeJobId`, set with a conditional update).
- Project updates use `stateVersion` optimistic concurrency. A stale tab gets `STALE_VERSION` → "This project changed in another tab, refresh".

### 20.5 Backups
**Not in V1** (decision D6; the PRD also excludes a backup system). This is accepted for the private beta, and backups are planned for a later version (e.g. the Atlas paid tier or a scheduled `mongodump` to R2).

**Update (2026-11-13, F05):** Atlas now offers a **free daily snapshot for free clusters** (up to 4 kept, no cost; DATABASE.md §10). Switching it on isn't building a backup system, so D6 still holds for anything that costs money or needs code.

---

## 21. Security

### 21.1 Threat model highlights
Cross-user data access, Instagram token theft, publishing without consent, provider-key leakage, quota abuse, prompt injection, XSS in user/model text.

### 21.2 Controls
| Area | Control |
|---|---|
| AuthN | Better Auth email/password; scrypt-hashed passwords; httpOnly + Secure + SameSite=Lax cookies; login rate limits + temporary lockout; generic login errors; admin-issued one-time reset links (1 h) |
| AuthZ | Owner-scoped repositories; `NOT_FOUND` for other owners' resources; tests per route |
| CSRF | SameSite=Lax session cookie + `Origin` check on every mutating request (API.md §3.6) + signed OAuth `state` |
| Input | Zod on every action and route; length limits (topic 300, notes 5,000, revision 500, caption 2,200) |
| Output/XSS | React escaping; **no `dangerouslySetInnerHTML`** for model/user text; the review HTML is generated server-side with escaping (already in the prototype) |
| Secrets | Vercel environment variables only; never sent to the client; redaction in logs (prototype masking reused) |
| Instagram tokens | AES-256-GCM encryption at rest (§21.4); never logged; scopes minimal |
| Sandbox | Only presigned, input-scoped URLs; no provider or DB credentials inside |
| Rate limiting | Per user + per IP on login, sign-up, brainstorm, create, revise, approve, publish: our own `rateLimits` collection with **fixed windows** (API.md §3.7, §10.3). Better Auth's built-in limiter is off (it counts in memory, which doesn't work on serverless) |
| Headers | CSP (self + R2 + Instagram CDN for avatars), HSTS, X-Frame-Options DENY, Referrer-Policy strict-origin |
| Dependencies | Pinned versions, `npm audit` in CI, Dependabot |
| Admin | `role=admin` checked server-side; admin actions audit-logged |

### 21.3 Webhook/callback verification
Meta deauthorize and data-deletion callbacks verify the `signed_request` HMAC with the app secret.

### 21.4 Token encryption
`TOKEN_ENCRYPTION_KEYS` (JSON map `{ version: base64Key }`) and `TOKEN_ENCRYPTION_ACTIVE_VERSION`. Each record stores `keyVersion`, which allows key rotation (decrypt with the old key, re-encrypt with the new one).

---

## 22. Privacy and Compliance

- **India DPDP Act:** privacy policy + terms before the beta; clear purpose (generating and publishing the user's videos); consent at sign-up; **account deletion** removes MongoDB records, the R2 prefix and Instagram tokens (and audit logs are anonymized).
- **Provider data use:** while on **Gemini's free tier**, only test content may be used. **Switch to Gemini's paid tier before real beta users' content** (so it isn't used for training). The ElevenLabs commercial plan is required before publishing real users' videos (the free plan is non-commercial/attribution).
- **Meta Platform Terms:** data-deletion callback, a deauthorize handler, only the needed scopes, Meta data never used for other purposes.
- **As built (F33):** Settings → Delete account (B3) with password + `DELETE`; the erase after 30 days runs in the daily Inngest job ("Daily maintenance"), the R2 delete is limited to exactly `users/<24 hex>/`; restore on `/admin` → Users → Restore (F34) or by the ops command `npm run db -- restore-account` (DATABASE.md §6.7 "As built").
- **Retention (V1):** keep user content until deletion. **Account deletion = 30-day soft delete** (hidden, restorable by an admin; Instagram data deleted right away), then personal data and files are erased and one anonymous `deletionLog` entry is kept forever (founder decision 2026-11-13, DATABASE.md §6.7). Provider usage rows are anonymized at erase (kept for spend totals).
- **Content safety:** Gemini safety settings + refusal handling; the creator approval step; a terms clause that the creator is responsible for published content.

---

## 23. Abuse Controls, Quotas and Spend Ceilings

No credits are shown to users in V1 (PRD). Internal limits are configured in `settings`:

| Limit | Default (confirmed: 3 videos/day; others tuned during the beta) |
|---|---|
| **Videos generated per user per day** | **3** (decision D8). Counts accepted `generate` jobs only; caption re-renders (caption fixes) and retries don't count (PRD decision #24a) |
| Projects created per user per day | 5 |
| Plan + revision requests per project | 20 |
| ElevenLabs characters per user per month | 3,000 |
| **Global ElevenLabs characters per month** | 90% of the plan quota |
| Global Gemini requests per day | Below the free-tier daily limit |
| Global Sandbox render minutes per day | 📏 from the benchmark |

When a limit is hit, the user sees a friendly message ("You've reached today's limit, try again tomorrow"), and global ceilings pause new generations (existing videos stay accessible). Every provider call writes `providerUsage` **before** the call (reserved) and is finalized after.

---

## 24. Observability and Administration

### 24.1 Logging
Structured JSON logs (`level, msg, ownerId (hashed), projectId, jobId, stage, durationMs, provider, outcome`), with secrets redacted. Vercel log drains are optional later.

### 24.2 Metrics (from MongoDB, shown in the admin view)
Time from idea to storyboard, storyboard→video time, render time, success/failure rate per stage, revisions per project, ElevenLabs characters per video, Gemini tokens per plan, estimated cost per video, publish success rate. These map to the PRD §4 beta measures.

### 24.3 Admin page (`/admin`)
Allow-list management; user list (projects, usage, suspend); **create a one-time password-reset link** for a user (admins only; the backup to the reset email; shown once, valid 1 h, shared with the user directly; audit-logged); job list with filters (failed, stuck) and **retry**; provider usage and spend vs ceilings; settings editor (limits, models, voices, maintenance mode).

**As built (F34, 2026-12-02):** `/admin` lives in its own route group `app/(admin)` with the normal app shell (top bar; an **Admin** link only for staff). **Roles** (founder 2026-12-02, `packages/db/src/roles.ts`): `creator` | `manager` | `admin`, one fixed set. **Staff** = manager or admin: they open `/admin` (heading "Admin" for both) and use the invite list, users (suspend / reactivate / restore **creator** accounts only; an admin or manager account: "Change their role to Creator first.") and the API costs. Only an **admin** changes roles (I16, the Role control in the user panel; never your own; promoting needs an active account; audit `user.role_changed`). Later admin features (F35, F36) are admin-only unless the founder decides otherwise. Each `/api/v1/admin/*` route declares `access: "staff"` or `access: "admin"` in the shared pipeline (checked right after the session, before the shared 120/min `admin` counter; a unit test checks every route file). The role is read from the database on every request (no cookie cache), so a change counts from the next click, without a logout. Anyone who isn't staff, signed out included, gets the normal "Page not found" (no "Admin" title either), and `/api/v1/admin/*` answers `403 admin_only` (API.md §14.9). The first admin is made with `npm run db -- make-admin <email> [--apply]` (also the emergency way back). Three tabs, the tab in the URL (`?tab=invites|users|costs`):
- **Invite list** (I1–I3): add an email with a note, email-prefix search, Signed up / Not yet, Remove (future sign-ups only).
- **Users** (I4–I6, I16): search by name or email, status filter, an Admin / Manager badge, the table scrolls sideways on small screens; a detail panel with today's usage, failed logins / lock, the last 10 jobs (metadata only), the **Role** control (admins only, with a confirm dialog) and **Suspend** (dialog with a reason; one transaction: logged out everywhere, jobs asked to stop, scheduled posts need approval again; refused while a post is publishing; never your own account), **Reactivate** (login lock cleared) or **Restore** for a deleting account ("N days left to restore"; the F33 restore, the login lock cleared too; refused after the 30 days). Each list drops an answer that is no longer the latest (search, period or service changed meanwhile).
- **API costs** (I13–I15, read only): per service (Gemini split by storyboard / changes / brainstorm / caption, ElevenLabs, Meta call count, video rendering ₹0), totals with videos made and the cost per video, cost per user, and the call log per service. Every amount twice: **paid now** (the stored estimate, ₹0 on free plans) and **on paid plans** (the stored units priced when read with `packages/db/src/price-list.ts`, the ONE price list: official Gemini paid prices per model, ElevenLabs Starter per character, a fixed ₹ per US$, checked 2026-12-02). A model without a price is "price unknown". India time everywhere.
Jobs, spend ceilings, limits and settings stay for F36. Every admin change is audit-logged (not page views).

**As built (F35, founder 2026-12-02): Settings tab** (`?tab=settings`, admins only; hidden for managers, who are redirected to the Invite list): "Password reset emails" with two number fields, "Reset emails per email address, per day (India time) (1–10)" and "Reset emails per day for the whole app (0–100; 0 switches reset by email off; 100 is Resend's free daily limit)", "Sent today: N of M" (India day), Save → "Saved."; another admin's save in between → "Settings were changed by someone else. Reload and try again." with Reload settings. F36 adds its sections to this tab.
**As built (F35, 2026-12-02):** in the Users panel, **Create reset link** (admins only; disabled on your own row, "use Settings → Change password", and for a deleting account): a confirm dialog, then the link **once** in a read-only box with **Copy** and "Expires at <time IST>" ("Share it only with this person. It's shown once."); closing the dialog forgets it. The panel's Login section shows "A reset link is open, expires …" (I5 `resetLink`, never the link). I7 refuses your own account (409 `self`) and deleting accounts (409 `deleting`); a new link (also one from the email) cancels the older one; audit `user.password_reset_link_created` (no token).

### 24.4 Alerts
Sentry for exceptions. Notify the admin (Sentry alert / email from Sentry) when the failure rate spikes, spend reaches 80% of a ceiling, a provider auth error occurs, or a publish fails.

### 24.5 Tracing
`jobId` and `inngestRunId` link UI → job → Inngest run → provider calls, and the Inngest dashboard shows step-level timing and retries.

---

## 25. Performance, Capacity and Cost

### 25.1 Targets (PRD)
Storyboard < 30 s (observed: 34–36 s with Gemini 3.6 Flash including thinking, so **tune the prompt and thinking** 📏); idea→video < 5 min (render-bound 📏); page loads < 2 s on 4G.

### 25.2 Beta capacity
50 users × ~3 videos/week ≈ 150 videos/week ≈ 22/day. With render concurrency 1–2 and ~4–6 min per render, ~25 renders/hour is possible, which is well above need.

### 25.3 Free-tier limits and upgrade triggers
| Service | Free tier reality | Upgrade when |
|---|---|---|
| Gemini | Rate-limited; content may be used for training; overload on newer models | **Before real users** → paid tier |
| ElevenLabs | ~10k chars/month (~10 videos); premade voices only via API; non-commercial | **Before real users** → Starter/Creator (Indian voices + commercial rights + more characters) |
| Vercel Hobby | Non-commercial; function and Sandbox limits | Commercial launch → Pro |
| MongoDB Atlas free | 512 MB, no backups | > 300 MB or production → paid tier |
| Inngest free | Run/step limits per month | Check usage monthly |
| Cloudflare R2 | 10 GB storage free, free egress | > 10 GB (~4,000 videos) |
| Meta API | Free | — |

### 25.4 Cost per video (to fill from P3/P4 measurements 📏)
Gemini tokens (~11–14k per plan) + ElevenLabs (~1,000 characters) + Sandbox render minutes + storage. The `providerUsage` collection produces the real number for the pricing decision (PRD §14, V2 billing).

---

## 26. Environments, Configuration, Deployment and Testing

### 26.1 Environments
| Env | Purpose | Data |
|---|---|---|
| **local** | Development; fixture mode works without keys | The **Atlas dev database** (`bytereel` on the free M0) through `MONGODB_URI`; no local MongoDB (a standalone `mongod` can't run transactions); the dev R2 bucket; Inngest Dev Server |
| **preview** | Vercel preview per branch | Dev Atlas DB, dev bucket, Inngest branch environment |
| **production** | Beta users | Prod Atlas DB (a second Atlas project with its own free M0, set up in F38), prod bucket, Inngest prod. Atlas region and Vercel function region chosen together (recommended: Mumbai `ap-south-1` + `bom1`) |

### 26.2 Environment variables
```
# App / auth
NEXT_PUBLIC_APP_URL, BETTER_AUTH_SECRET, BETTER_AUTH_URL
# Database / storage
MONGODB_URI, MONGODB_DB, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
# Orchestration / rendering
INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY, VERCEL_SANDBOX_* (token/team/project as required), RENDER_BUNDLE_URL
# AI providers (from the prototype)
GEMINI_API_KEY, GEMINI_MODEL, ELEVENLABS_API_KEY, ELEVENLABS_MODEL,
ELEVENLABS_VOICE_ID_INDIAN_MALE, ELEVENLABS_VOICE_ID_INDIAN_FEMALE,
ELEVENLABS_VOICE_ID_HINDI_MALE, ELEVENLABS_VOICE_ID_HINDI_FEMALE
# Instagram
INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET, INSTAGRAM_REDIRECT_URI (optional; F28 names),
TOKEN_ENCRYPTION_KEYS, TOKEN_ENCRYPTION_ACTIVE_VERSION
# Email: password reset only (F35; Resend). Both empty = reset by email "isn't switched on yet"
RESEND_API_KEY, EMAIL_FROM
# Local only (refused in production): write emails as files instead of sending them
EMAIL_OUTBOX_DIR
# Observability
SENTRY_DSN
```
Validated at startup with Zod (extending the prototype's config loader); missing values fail fast with a clear message.

### 26.3 Deployment
- GitHub → Vercel (preview on PRs, production on `main`).
- **DB indexes and migrations:** `packages/db/migrations` run by a deploy-time script (idempotent `createIndexes`, versioned data migrations).
- The **render bundle** is built in CI on changes to `packages/video` and uploaded to R2 with a versioned key; `RENDER_BUNDLE_URL` points at the current version.
- The Inngest app syncs automatically on deploy (`/api/inngest`).

### 26.4 Testing strategy
| Level | What | Tools |
|---|---|---|
| Unit | Pipeline (existing 185 tests), services, state machines, approval rules, crypto | Vitest |
| Integration | Repositories with owner isolation, server actions, Inngest functions with mocked providers | Vitest + mongodb-memory-server + Inngest test engine |
| Contract | Provider adapters against recorded responses (no live calls in CI) | Vitest fixtures |
| E2E | Sign in (test auth), idea → storyboard → approve → video (fixture renderer) → publish (mocked Meta) | Playwright |
| Manual QA | Real flows on preview, mobile widths, failure scenarios | `manual-qa` agent + checklist |
| Live smoke | One live plan + one scene of speech, before releases, within the character budget | CLI preflight `--network` + a probe |

**Security tests (required):** user A cannot read, modify, approve, publish or get media URLs for user B's project; an approval goes stale after any change; there's no double publish under concurrent requests.

---

## 27. Assumptions, Open Decisions and Risks

### 27.1 Confirmed design decisions (founder, 2026-11-12)
| # | Decision | Where |
|---|---|---|
| D1 | **Email + password sign-up/login form** (Better Auth); no social login | §10.1, §11 |
| D2 | **Simple polling** (every 2 s) for progress | §19 |
| D3 | **No email in V1 except password-reset emails (Resend)**: no email notifications, no email verification. Self-service password reset by email + admin-issued reset links as a backup (founder 2026-12-02, F35; before that: no email at all) | §10.1, §19, §24.3 |
| D4 | **No automatic Gemini model fallback**: show a clear "AI is busy, try again" message instead | §16.1, §20.2 |
| D5 | **Presigned R2 URLs** for Instagram `video_url` (a proxy route only if Meta rejects them) | §9 |
| D6 | **No database backups in V1**; planned for a later version | §20.5 |
| D7 | Voice previews use **pre-recorded sample clips** | §11 |
| D8 | **3 videos per user per day** (other limits tuned in the beta) | §23 |
| D9 | **One repository** with npm workspaces | §6 |

**Still to verify during implementation:** that Meta accepts presigned R2 URLs (D5), and the exact current Meta and Vercel Sandbox API details.

### 27.2 Pending measurements (📏 from prototype P3/P4)
Render time and cost on Vercel Sandbox; cold-start time; storyboard latency after prompt tuning; real characters per video; Hindi/Hinglish quality with the available voices.

### 27.3 Risks
| Risk | Mitigation |
|---|---|
| Gemini free-tier overload (seen: 3.8/3.7 Flash) | Retries + a clear "try again" message; admin can change the model; the paid tier before launch |
| Users forget passwords | F35: self-service reset by email (Resend, one-time link, 1 hour, same answer for every email, limits + a daily cap) with admin-issued one-time links as a backup |
| ElevenLabs free plan can't use Indian voices via the API | Premade voices for testing; **paid plan before launch** |
| Vercel Sandbox render too slow/costly | Benchmark; Lambda or VPS fallback behind the `Renderer` interface |
| Meta App Review delay | Start early; testers meanwhile; download always works |
| Vercel Hobby is non-commercial | Pro at commercial launch |
| Solo-developer bandwidth | Reuse the prototype; strict V1 scope; phased plan (§28) |

---

## 28. Implementation Plan

Each phase ends with something working end-to-end and goes through **code-reviewer** + **manual-qa** before the next one.

| Phase | Deliverable | Depends on |
|---|---|---|
| **A0. Finish prototype gate** | P3/P4 per PIPELINE_DESIGN: first voiced video, 3 topics, revision, voice switch, Hindi/Hinglish, recovery; render benchmark | Founder approval of the storyboard; ElevenLabs budget |
| **A1. Monorepo + foundation** | npm workspaces; move the prototype into `packages/pipeline` + `packages/video` (tests green); Next.js app shell; Tailwind/shadcn; env validation; Sentry | — |
| **A2. Auth + data layer** | Better Auth email/password sign-up + login forms, allow-list, rate limits/lockout, admin reset links; MongoDB repositories (owner-scoped) + indexes + migrations; R2 storage service; dashboard shell | A1 |
| **A3. Idea → storyboard** | Idea screen, brainstorm, `plan-video` Inngest function, storyboard screen, narration edit, revisions, versions/undo, storyboard approval | A2 |
| **A4. Generate & review video** | `generate-video`, speech cache in Mongo/R2, `render-video` on Vercel Sandbox, progress polling, player, download, caption correction, video revisions | A3 + A0 benchmark |
| **A5. Instagram** | Meta app, connect flow, token encryption + refresh, publish now, schedule, cancel, reconciliation, callbacks; submit App Review | A4 |
| **A6. Beta hardening** | Quotas + spend ceilings, admin page, rate limits, security headers, privacy/terms, account deletion, E2E tests, paid-tier switches, deploy to production, invite beta users | A5 |
