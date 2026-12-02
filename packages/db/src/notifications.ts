import { type ClientSession, type Db, ObjectId } from "mongodb";

// In-app notifications (DATABASE.md §4.24; API.md B5/B6). Every notification is SAVED inside the same
// transaction as the event it reports (§7). F30/F31 save the post ones: a post that went live
// (`post_published`), a post that failed or missed its time (`post_failed`) and a post whose approval was
// cancelled by a change (`approval_invalidated`). F32 adds the job endings (`storyboard_ready`,
// `storyboard_failed`, `video_ready`, `video_failed`), `instagram_reconnect` (the token stopped working),
// the bell's list (B5) and "mark read" (B6). They delete themselves after 30 days (TTL index on
// `createdAt`, feature F32). No imports from other modules here, so any module can use it without an
// import cycle (the `posts` collection is named as text below for the same reason).

export const NOTIFICATIONS_COLLECTION = "notifications";
export const NOTIFICATION_SCHEMA_VERSION = 1;
/** How long a notification is kept (the TTL index; the bell's footer says it). */
export const NOTIFICATION_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/**
 * F32 (founder 2026-11-28): `storyboard_failed` and `video_failed` replace the never-written
 * `needs_input` / `generate_failed` of the first design (a "the storyboard must change" ending of a
 * video job is a `video_failed` with its own words).
 */
export const NOTIFICATION_TYPES = [
  "storyboard_ready",
  "storyboard_failed",
  "video_ready",
  "video_failed",
  "post_published",
  "post_failed",
  "approval_invalidated",
  "instagram_reconnect",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface NotificationDocument {
  _id?: ObjectId;
  ownerId: ObjectId;
  schemaVersion: number;
  type: NotificationType;
  projectId: ObjectId | null;
  postId: ObjectId | null;
  title: string;
  message: string;
  readAt: Date | null;
  createdAt: Date;
}

/** The plain words of each post notification (shown as is by the bell). */
export const POST_NOTIFICATIONS = {
  approval_invalidated: (title: string) => ({
    title: "Please approve your post again",
    message: `"${title}" changed after you approved it, so it won't be posted. Check it and approve it again.`,
  }),
  post_published: (title: string, username: string) => ({ title: "Your reel is live", message: `"${title}" was posted to @${username}.` }),
  post_failed: (title: string) => ({ title: "Your post didn't go out", message: `"${title}" couldn't be posted to Instagram. Open it to see why and try again.` }),
  /** F31: a scheduled post that couldn't go out within an hour of its time (type `post_failed`). `due`: "Fri 28 Nov, 7:00 PM IST". */
  post_missed: (title: string, due: string) => ({
    title: "Your scheduled post missed its time",
    message: `"${title}" was due at ${due} but couldn't go out at that time, so it wasn't posted. Open it to publish now or pick a new time.`,
  }),
} as const;

/**
 * F32: the job endings (written in the job's own ending transaction). Decision: plan and video jobs
 * notify on success AND failure (the creator may have left the page); a storyboard change (revise) and
 * a caption fix (re-render) notify only when they FAIL (their success shows on the page the creator
 * asked from, and a ready storyboard/video after them is not news). A cancelled job never notifies.
 */
export const JOB_NOTIFICATIONS = {
  storyboard_ready: (title: string) => ({ title: "Your storyboard is ready", message: `"${title}" is ready to review.` }),
  storyboard_failed: (title: string) => ({ title: "Your storyboard couldn't be made", message: `"${title}" ran into a problem. Open it to try again.` }),
  revision_failed: (title: string) => ({ title: "Your storyboard change didn't go through", message: `"${title}" is unchanged. Open it to try again.` }),
  video_ready: (title: string) => ({ title: "Your video is ready", message: `"${title}" is ready to review.` }),
  video_failed: (title: string) => ({ title: "Your video couldn't be made", message: `"${title}" ran into a problem. Open it to try again.` }),
  video_needs_change: (title: string) => ({
    title: "Your storyboard needs a small change",
    message: `"${title}" needs a change to its storyboard before the video can be made. Open it to see what.`,
  }),
  captions_failed: (title: string) => ({ title: "Your caption fixes didn't go through", message: `"${title}" keeps its earlier captions. Open it to try again.` }),
} as const;

/** F32: the Instagram token stopped working (refused by Instagram, or past its end). */
export const INSTAGRAM_RECONNECT_NOTIFICATION = (username: string) => ({
  title: "Instagram needs reconnecting",
  message: `Your connection to @${username} stopped working. Your scheduled posts are paused, nothing is lost. Reconnect Instagram to continue.`,
});

export function newNotification(input: { ownerId: ObjectId; type: NotificationType; projectId: ObjectId | null; postId: ObjectId | null; title: string; message: string; now: Date }): NotificationDocument {
  return {
    ownerId: input.ownerId,
    schemaVersion: NOTIFICATION_SCHEMA_VERSION,
    type: input.type,
    projectId: input.projectId,
    postId: input.postId,
    title: input.title,
    message: input.message,
    readAt: null,
    createdAt: input.now,
  };
}

/** Save notifications inside the caller's transaction (nothing when the list is empty). */
export async function insertNotifications(db: Db, session: ClientSession, docs: readonly NotificationDocument[]): Promise<void> {
  if (docs.length === 0) return;
  await db.collection<NotificationDocument>(NOTIFICATIONS_COLLECTION).insertMany([...docs], { session });
}

/** Inside the caller's transaction: one notification about a project (title "Your video" when unknown). */
export async function notifyProject(
  db: Db,
  session: ClientSession,
  input: { ownerId: ObjectId; projectId: ObjectId; type: NotificationType; words: (title: string) => { title: string; message: string }; title?: string | null; now: Date },
): Promise<void> {
  await insertNotifications(db, session, [
    newNotification({ ownerId: input.ownerId, type: input.type, projectId: input.projectId, postId: null, ...input.words(input.title?.trim() || "Your video"), now: input.now }),
  ]);
}

// ---------- the bell (B5, B6) ----------

/** What the bell shows next to a notification (the icon chip of the design). */
export type NotificationIcon = "posted" | "video" | "storyboard" | "approval" | "failed" | "missed" | "reconnect";

/** API.md §11.3 `Notification` (+ F32, additive: `icon`, and `link`: where clicking it goes). */
export type NotificationResource = {
  id: string;
  type: NotificationType;
  projectId: string | null;
  postId: string | null;
  title: string;
  message: string;
  readAt: string | null;
  createdAt: string;
  icon: NotificationIcon;
  /** `/projects/<id>` (the page sends you to the right step), the reel on Instagram (https), or null (reconnect: the banner's button). */
  link: string | null;
};

const MISSED_TITLE = POST_NOTIFICATIONS.post_missed("", "").title;
const FAILED_TYPES: readonly string[] = ["storyboard_failed", "video_failed"];

export function notificationIcon(doc: Pick<NotificationDocument, "type" | "title">): NotificationIcon {
  if (doc.type === "post_published") return "posted";
  if (doc.type === "post_failed") return doc.title === MISSED_TITLE ? "missed" : "failed";
  if (doc.type === "approval_invalidated") return "approval";
  if (doc.type === "instagram_reconnect") return "reconnect";
  if (FAILED_TYPES.includes(doc.type)) return "failed";
  return doc.type === "video_ready" ? "video" : "storyboard";
}

export function toNotificationResource(doc: NotificationDocument & { _id: ObjectId }, permalink: string | null = null): NotificationResource {
  const projectLink = doc.projectId ? `/projects/${doc.projectId.toHexString()}` : null;
  return {
    id: doc._id.toHexString(),
    type: doc.type,
    projectId: doc.projectId?.toHexString() ?? null,
    postId: doc.postId?.toHexString() ?? null,
    title: doc.title,
    message: doc.message,
    readAt: doc.readAt?.toISOString() ?? null,
    createdAt: doc.createdAt.toISOString(),
    icon: notificationIcon(doc),
    link: doc.type === "post_published" && permalink?.startsWith("https://") ? permalink : projectLink,
  };
}

/** A tampered or foreign list cursor (B5 → 400 INVALID_INPUT). */
export class InvalidNotificationCursorError extends Error {
  override name = "InvalidNotificationCursorError";
  constructor() {
    super("The list cursor is invalid. Reload the list.");
  }
}

const HEX = /^[0-9a-f]{24}$/;
const notifications = (db: Db) => db.collection<NotificationDocument & { _id: ObjectId }>(NOTIFICATIONS_COLLECTION);

function encodeCursor(value: { c: string; i: string; u: 0 | 1 }): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(cursor: string, unreadOnly: boolean): { createdAt: Date; id: ObjectId } {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) throw new InvalidNotificationCursorError();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidNotificationCursorError();
  }
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!record || Object.keys(record).sort().join() !== "c,i,u") throw new InvalidNotificationCursorError();
  const { c, i, u } = record;
  const at = typeof c === "string" ? new Date(c) : null;
  if (!at || Number.isNaN(at.getTime()) || at.toISOString() !== c || typeof i !== "string" || !HEX.test(i) || u !== (unreadOnly ? 1 : 0)) throw new InvalidNotificationCursorError();
  return { createdAt: at, id: new ObjectId(i) };
}

/** How many unread notifications the user has (B1 `unreadNotifications`, the bell's dot). */
export async function countUnreadNotifications(db: Db, ownerId: string): Promise<number> {
  if (!HEX.test(ownerId)) return 0;
  return notifications(db).countDocuments({ ownerId: new ObjectId(ownerId), readAt: null });
}

export type NotificationPage = { items: NotificationResource[]; nextCursor: string | null; unreadCount: number };

/**
 * B5: the user's notifications, newest first (`createdAt` desc, `_id` desc as the tie-breaker), in cursor
 * pages (API.md §5; the cursor carries `unreadOnly`, so it can't be reused with the other filter). A
 * `post_published` item links to its reel (the post's permalink, one owner-scoped read for the page).
 * `unreadCount` (additive) lets the bell update its dot when it is opened.
 */
export async function listNotifications(db: Db, ownerId: string, page: { unreadOnly: boolean; limit: number; cursor: string | null }): Promise<NotificationPage> {
  if (!HEX.test(ownerId)) return { items: [], nextCursor: null, unreadCount: 0 };
  const owner = new ObjectId(ownerId);
  const filter: Record<string, unknown> = { ownerId: owner, ...(page.unreadOnly ? { readAt: null } : {}) };
  if (page.cursor) {
    const after = decodeCursor(page.cursor, page.unreadOnly);
    filter.$or = [{ createdAt: { $lt: after.createdAt } }, { createdAt: after.createdAt, _id: { $lt: after.id } }];
  }
  const [docs, unreadCount] = await Promise.all([
    notifications(db).find(filter).sort({ createdAt: -1, _id: -1 }).limit(page.limit + 1).toArray(),
    countUnreadNotifications(db, ownerId),
  ]);
  const items = docs.slice(0, page.limit);
  const postIds = items.filter((d) => d.type === "post_published" && d.postId).map((d) => d.postId!);
  const permalinks = new Map<string, string>();
  if (postIds.length) {
    const found = await db
      .collection<{ _id: ObjectId; permalink?: string | null }>("posts")
      .find({ _id: { $in: postIds }, ownerId: owner }, { projection: { permalink: 1 } })
      .toArray();
    for (const post of found) if (post.permalink) permalinks.set(post._id.toHexString(), post.permalink);
  }
  const last = items[items.length - 1];
  return {
    items: items.map((d) => toNotificationResource(d, d.postId ? (permalinks.get(d.postId.toHexString()) ?? null) : null)),
    nextCursor: docs.length > page.limit && last ? encodeCursor({ c: last.createdAt.toISOString(), i: last._id.toHexString(), u: page.unreadOnly ? 1 : 0 }) : null,
    unreadCount,
  };
}

/**
 * B6: mark the user's own notifications read: the given ids (1–100; unknown, foreign or already-read ids
 * are ignored and not counted) or all of them. Returns how many changed. `readAt` is set only once.
 */
export async function markNotificationsRead(db: Db, ownerId: string, input: { ids: readonly string[] } | { all: true }, now: Date = new Date()): Promise<number> {
  if (!HEX.test(ownerId)) return 0;
  const owner = new ObjectId(ownerId);
  const filter: Record<string, unknown> = { ownerId: owner, readAt: null };
  if ("ids" in input) {
    const ids = [...new Set(input.ids)].filter((id) => HEX.test(id)).map((id) => new ObjectId(id));
    if (ids.length === 0) return 0;
    filter._id = { $in: ids };
  }
  const result = await notifications(db).updateMany(filter, { $set: { readAt: now } });
  return result.modifiedCount;
}
