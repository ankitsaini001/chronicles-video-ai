import type { CreateIndexesOptions, Db, IndexSpecification } from "mongodb";
import { IndexConflictError } from "./errors";

// Index setup (docs/DATABASE.md §8). Every index ByteReel needs is listed here once, tagged with
// the feature that first needs it. Each feature creates ONLY its own indexes (DATABASE.md §11), so
// what you see in Atlas always matches what has been built.
//
// Better Auth's MongoDB adapter may not create indexes itself (to be checked in F08), so we create
// the ones it relies on.

export interface IndexDefinition {
  collection: string;
  /** Index name, fixed so re-running the setup recognises it. */
  name: string;
  keys: IndexSpecification;
  options: Omit<CreateIndexesOptions, "name">;
  /** Feature that creates it (docs/features). */
  feature: "F07" | "F08" | "F12" | "F14" | "F15" | "F18" | "F20" | "F21" | "F23" | "F28" | "F30" | "F32";
  /** Why it exists, in plain words (shown by `npm run db -- indexes`). */
  why: string;
}

export const INDEXES: readonly IndexDefinition[] = [
  { collection: "allowlist", name: "email_unique", keys: { email: 1 }, options: { unique: true }, feature: "F07", why: "An email is invited once" },
  { collection: "user", name: "email_unique", keys: { email: 1 }, options: { unique: true }, feature: "F08", why: "One account per email" },
  { collection: "session", name: "token_unique", keys: { token: 1 }, options: { unique: true }, feature: "F08", why: "Find your session on each request" },
  { collection: "session", name: "userId", keys: { userId: 1 }, options: {}, feature: "F08", why: "Log a user out everywhere" },
  { collection: "session", name: "expiresAt_ttl", keys: { expiresAt: 1 }, options: { expireAfterSeconds: 0 }, feature: "F08", why: "Expired sessions delete themselves" },
  { collection: "account", name: "userId_providerId", keys: { userId: 1, providerId: 1 }, options: {}, feature: "F08", why: "Find a user's password on login" },
  { collection: "verification", name: "identifier", keys: { identifier: 1 }, options: {}, feature: "F08", why: "Find a reset link" },
  { collection: "verification", name: "expiresAt_ttl", keys: { expiresAt: 1 }, options: { expireAfterSeconds: 0 }, feature: "F08", why: "Expired reset links delete themselves" },
  { collection: "rateLimits", name: "expiresAt_ttl", keys: { expiresAt: 1 }, options: { expireAfterSeconds: 0 }, feature: "F08", why: "Old sign-up/login counters delete themselves" },
  // F12's { ownerId: 1, updatedAt: -1 } was removed in the F21 review: ownerId_updatedAt_id (F21)
  // starts with the same keys and serves the same queries. An Atlas that already has it can drop it
  // by hand (DATABASE.md §8); keeping it does no harm.
  { collection: "projects", name: "ownerId_state", keys: { ownerId: 1, state: 1 }, options: {}, feature: "F12", why: "The My videos tabs" },
  { collection: "idempotencyKeys", name: "ownerId_key_unique", keys: { ownerId: 1, key: 1 }, options: { unique: true }, feature: "F12", why: "A click is processed once" },
  { collection: "idempotencyKeys", name: "createdAt_ttl", keys: { createdAt: 1 }, options: { expireAfterSeconds: 86400 }, feature: "F12", why: "Forget clicks after a day" },
  { collection: "usageCounters", name: "ownerId_kind_period_unique", keys: { ownerId: 1, kind: 1, period: 1 }, options: { unique: true }, feature: "F12", why: "One counter per user, kind and day/month" },
  { collection: "usageCounters", name: "expiresAt_ttl", keys: { expiresAt: 1 }, options: { expireAfterSeconds: 0 }, feature: "F12", why: "Old counters delete themselves" },
  { collection: "providerUsage", name: "at", keys: { at: -1 }, options: {}, feature: "F14", why: "AI spend totals by time" },
  { collection: "providerUsage", name: "ownerId_at", keys: { ownerId: 1, at: -1 }, options: {}, feature: "F14", why: "One user's AI usage" },
  { collection: "providerUsage", name: "provider_at", keys: { provider: 1, at: -1 }, options: {}, feature: "F14", why: "AI spend per service" },
  { collection: "jobs", name: "idempotencyKey_unique", keys: { idempotencyKey: 1 }, options: { unique: true }, feature: "F15", why: "No duplicate jobs from double-clicks" },
  { collection: "jobs", name: "projectId_createdAt", keys: { projectId: 1, createdAt: -1 }, options: {}, feature: "F15", why: "A project's jobs, newest first" },
  { collection: "jobs", name: "state_updatedAt", keys: { state: 1, updatedAt: 1 }, options: {}, feature: "F15", why: "Find stuck jobs" },
  { collection: "planVersions", name: "projectId_versionNumber_unique", keys: { projectId: 1, versionNumber: -1 }, options: { unique: true }, feature: "F15", why: "No duplicate version numbers; history order" },
  { collection: "planVersions", name: "ownerId_projectId", keys: { ownerId: 1, projectId: 1 }, options: {}, feature: "F15", why: "Owner-scoped lookups" },
  { collection: "revisions", name: "projectId_createdAt", keys: { projectId: 1, createdAt: -1 }, options: {}, feature: "F18", why: "Revision chat history, newest first" },
  { collection: "storyboardApprovals", name: "planVersionId_unique", keys: { planVersionId: 1 }, options: { unique: true }, feature: "F20", why: "A storyboard version is approved at most once" },
  // C1 sorts by updatedAt AND _id (the tie-breaker, API.md §5): this index serves the whole sort, so
  // a page never needs an in-memory sort. Tabs filter on state on the way (a user has few projects).
  { collection: "projects", name: "ownerId_updatedAt_id", keys: { ownerId: 1, updatedAt: -1, _id: -1 }, options: {}, feature: "F21", why: "My videos pages, newest first (with the tie-breaker)" },
  // F23. The speech lock: the conditional insert that stops paying ElevenLabs twice relies on this
  // unique index (speech-artifacts.ts). Apply it before making the first video.
  { collection: "speechArtifacts", name: "ownerId_cacheKey_unique", keys: { ownerId: 1, cacheKey: 1 }, options: { unique: true }, feature: "F23", why: "One recording per exact setup per owner (the speech lock; enables reuse)" },
  { collection: "renders", name: "projectId_renderNumber_unique", keys: { projectId: 1, renderNumber: 1 }, options: { unique: true }, feature: "F23", why: "No duplicate video numbers in a project" },
  { collection: "renders", name: "ownerId_projectId", keys: { ownerId: 1, projectId: 1 }, options: {}, feature: "F23", why: "Owner-scoped list of a project's videos" },
  // F28. Both unique indexes are part of the rule "one Instagram account per user, both ways"
  // (PRD #24d): apply them before the first real connect.
  { collection: "instagramConnections", name: "ownerId_unique", keys: { ownerId: 1 }, options: { unique: true }, feature: "F28", why: "One Instagram connection per user" },
  {
    collection: "instagramConnections",
    name: "igUserId_active_unique",
    keys: { igUserId: 1 },
    options: { unique: true, partialFilterExpression: { status: "active" } },
    feature: "F28",
    why: "An Instagram account is actively connected to one user only (also catches two users finishing at once)",
  },
  { collection: "instagramConnections", name: "status_tokenExpiresAt", keys: { status: 1, tokenExpiresAt: 1 }, options: {}, feature: "F28", why: "Find tokens about to expire (daily refresh, F32)" },
  // F30. The two unique ones are part of "never posts twice": apply them before the first real post.
  { collection: "posts", name: "publishKey_unique", keys: { publishKey: 1 }, options: { unique: true }, feature: "F30", why: "One post document per approval (never-twice itself: post state, publish claim, unconfirmed rule)" },
  {
    collection: "posts",
    name: "projectId_live_unique",
    keys: { projectId: 1 },
    options: { unique: true, partialFilterExpression: { state: { $in: ["scheduled", "publishing", "outcome_unknown"] } } },
    feature: "F30",
    why: "One live post per project (also stops a second approval at the same moment)",
  },
  { collection: "posts", name: "ownerId_createdAt", keys: { ownerId: 1, createdAt: -1 }, options: {}, feature: "F30", why: "A user's posts, newest first (also a project's newest post)" },
  { collection: "posts", name: "state_scheduledAt", keys: { state: 1, scheduledAt: 1 }, options: {}, feature: "F30", why: "Find scheduled posts that are due (F31)" },
  { collection: "publishAttempts", name: "postId", keys: { postId: 1 }, options: {}, feature: "F30", why: "A post's calls to Instagram; Meta data deletion" },
  { collection: "notifications", name: "ownerId_createdAt", keys: { ownerId: 1, createdAt: -1 }, options: {}, feature: "F30", why: "The notifications list, newest first (the bell comes in F32)" },
  // F32. The founder applies it (`npm run db -- indexes --feature F32 --apply`): 30 days = 2,592,000 s
  // (NOTIFICATION_RETENTION_SECONDS; a test keeps them equal). Unread ones are deleted too.
  { collection: "notifications", name: "createdAt_ttl", keys: { createdAt: 1 }, options: { expireAfterSeconds: 2_592_000 }, feature: "F32", why: "Notifications delete themselves after 30 days" },
];

/** Features that have indexes in the list (for checking command-line input). */
export const INDEX_FEATURES: readonly string[] = [...new Set(INDEXES.map((i) => i.feature))];

export function indexesForFeatures(features: readonly string[]): IndexDefinition[] {
  return INDEXES.filter((index) => features.includes(index.feature));
}

/**
 * Create the given indexes. Re-running is safe for indexes this script created (same name, keys
 * and options: MongoDB does nothing). If Atlas already has a DIFFERENT index in the way (same name
 * with other settings, or the same keys under another name, e.g. created by hand), it stops with a
 * plain message instead. Note: it also creates the collection if missing.
 */
export async function ensureIndexes(db: Db, indexes: readonly IndexDefinition[]): Promise<string[]> {
  const created: string[] = [];
  for (const index of indexes) {
    try {
      await db.collection(index.collection).createIndex(index.keys, { ...index.options, name: index.name });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === 85 || code === 86) {
        throw new IndexConflictError(
          `The "${index.collection}" collection already has an index that conflicts with "${index.name}" ${JSON.stringify(index.keys)}. ` +
            `Open Atlas → Data Explorer → ${db.databaseName} → ${index.collection} → Indexes, drop the old one, then run the command again. ` +
            `Indexes already in place: ${created.length ? created.join(", ") : "none"}.`,
        );
      }
      throw error;
    }
    created.push(`${index.collection}.${index.name}`);
  }
  return created;
}
