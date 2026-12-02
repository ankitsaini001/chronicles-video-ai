import { randomBytes } from "node:crypto";
import {
  decryptToken,
  effectiveConnectionStatus,
  encryptToken,
  endCaptionJob,
  endGenerateJob,
  failPlanJob,
  INSTAGRAM_RECONNECT_NOTIFICATION,
  isRenewalDue,
  JOB_NOTIFICATIONS,
  listNotifications,
  markConnectionExpired,
  markNotificationsRead,
  newGenerateJob,
  notificationIcon,
  POST_NOTIFICATIONS,
  saveRenewedToken,
  toNotificationResource,
  toInstagramConnectionResource,
  tokenAad,
  type InstagramConnectionDocument,
  type JobDocument,
  type NotificationDocument,
  type TokenKeys,
} from "@bytereel/db";
import { type Db, ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { parseReturnTo } from "../apps/web/lib/instagram/state";
import { returnPath } from "../apps/web/lib/instagram/connect";
import { meInstagram, needsReconnect } from "../apps/web/lib/instagram/connection";
import { InstagramRefreshError, MetaTokenRefresher, refusalKind } from "../apps/web/lib/instagram/refresh-client";
import { renewConnection, type RenewalDeps } from "../apps/web/lib/instagram/token-renewal";
import { MarkReadBodySchema, notificationsQuery } from "../apps/web/lib/notifications/api";
import { ApiProblem } from "../apps/web/lib/api/v1";
import { FAKE_DELAYS, runPublishJob, type PublishJobStore } from "../apps/web/lib/publish/run-publish-job";

// F32 "Instagram token refresh + notifications bell": the notification words and links, B5's list and
// cursor, B6 (own notifications only), the job endings that write a notification in their transaction,
// the ONE renewal function (renewed / not due / expired / transient / a lost race), the refresh call to
// Instagram (fake fetch: the token only in the address, never in an error), the conditional database
// writes, the publish job's renew-token step and the banner's way back (G2 `page:`). ZERO network calls;
// the real database, Inngest and the stand-in Instagram are covered by tools/e2e/f32-notifications.ts.

const NOW = new Date("2026-11-28T06:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const OWNER = new ObjectId();
const OTHER = new ObjectId();
const PROJECT = new ObjectId();

type Calls = { name: string; args: any[] }[];
function fakeDb(handlers: Record<string, (...args: any[]) => unknown>) {
  const calls: Calls = [];
  let transactions = 0;
  const collection = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => (...args: any[]) => {
          calls.push({ name: `${name}.${method}`, args });
          const handler = handlers[`${name}.${method}`];
          if (!handler) throw new Error(`unexpected ${name}.${method}`);
          return method === "find" ? handler(...args) : Promise.resolve(handler(...args));
        },
      },
    );
  const session = { withTransaction: async (fn: () => Promise<void>) => (transactions++, fn()), endSession: async () => undefined };
  return { db: { client: { startSession: () => session }, collection } as unknown as Db, calls, transactions: () => transactions };
}
const cursorOf = (docs: unknown[]) => ({ sort: () => ({ limit: () => ({ toArray: async () => docs }) }), toArray: async () => docs });

const note = (over: Partial<NotificationDocument> = {}): NotificationDocument & { _id: ObjectId } => ({
  _id: new ObjectId(),
  ownerId: OWNER,
  schemaVersion: 1,
  type: "video_ready",
  projectId: PROJECT,
  postId: null,
  title: "Your video is ready",
  message: '"Rain" is ready to review.',
  readAt: null,
  createdAt: NOW,
  ...over,
});

describe("notification words, icons and links", () => {
  it("each type has plain words and the right icon chip", () => {
    expect(JOB_NOTIFICATIONS.storyboard_ready("Rain")).toEqual({ title: "Your storyboard is ready", message: '"Rain" is ready to review.' });
    expect(JOB_NOTIFICATIONS.video_ready("Rain").title).toBe("Your video is ready");
    expect(INSTAGRAM_RECONNECT_NOTIFICATION("e2e_tester").message).toContain("@e2e_tester stopped working. Your scheduled posts are paused, nothing is lost.");
    expect(notificationIcon({ type: "post_published", title: "" })).toBe("posted");
    expect(notificationIcon({ type: "video_ready", title: "" })).toBe("video");
    expect(notificationIcon({ type: "storyboard_ready", title: "" })).toBe("storyboard");
    expect(notificationIcon({ type: "approval_invalidated", title: "" })).toBe("approval");
    expect(notificationIcon({ type: "storyboard_failed", title: "" })).toBe("failed");
    expect(notificationIcon({ type: "video_failed", title: "" })).toBe("failed");
    expect(notificationIcon({ type: "post_failed", title: POST_NOTIFICATIONS.post_failed("x").title })).toBe("failed");
    expect(notificationIcon({ type: "post_failed", title: POST_NOTIFICATIONS.post_missed("x", "y").title })).toBe("missed");
    expect(notificationIcon({ type: "instagram_reconnect", title: "" })).toBe("reconnect");
  });

  it("links to the project page; a published post to its reel (https only); reconnect to nothing", () => {
    expect(toNotificationResource(note()).link).toBe(`/projects/${PROJECT.toHexString()}`);
    const posted = note({ type: "post_published", postId: new ObjectId() });
    expect(toNotificationResource(posted, "https://www.instagram.com/reel/abc/").link).toBe("https://www.instagram.com/reel/abc/");
    expect(toNotificationResource(posted, "javascript:alert(1)").link).toBe(`/projects/${PROJECT.toHexString()}`);
    expect(toNotificationResource(note({ type: "instagram_reconnect", projectId: null })).link).toBeNull();
    const resource = toNotificationResource(note({ readAt: NOW }));
    expect(Object.keys(resource).sort()).toEqual(["createdAt", "icon", "id", "link", "message", "postId", "projectId", "readAt", "title", "type"]);
    expect(resource.readAt).toBe(NOW.toISOString());
  });
});

describe("B5 listNotifications", () => {
  it("only the owner's, newest first, unread-only filter, a cursor for the next page, the unread count", async () => {
    const docs = [note(), note({ createdAt: new Date(NOW.getTime() - 1000) }), note({ createdAt: new Date(NOW.getTime() - 2000) })];
    const fake = fakeDb({ "notifications.find": () => cursorOf(docs), "notifications.countDocuments": () => 7 });
    const page = await listNotifications(fake.db, OWNER.toHexString(), { unreadOnly: true, limit: 2, cursor: null });
    expect(page.items).toHaveLength(2);
    expect(page.unreadCount).toBe(7);
    expect(fake.calls[0]!.args[0]).toEqual({ ownerId: OWNER, readAt: null });
    expect(fake.calls.find((c) => c.name === "notifications.countDocuments")!.args[0]).toEqual({ ownerId: OWNER, readAt: null });
    expect(page.nextCursor).not.toBeNull();
    // The next page continues after the last item (createdAt, then _id).
    const next = fakeDb({ "notifications.find": () => cursorOf([]), "notifications.countDocuments": () => 0 });
    await listNotifications(next.db, OWNER.toHexString(), { unreadOnly: true, limit: 2, cursor: page.nextCursor });
    expect(next.calls[0]!.args[0].$or).toEqual([{ createdAt: { $lt: docs[1]!.createdAt } }, { createdAt: docs[1]!.createdAt, _id: { $lt: docs[1]!._id } }]);
    // A cursor made for the other filter, or a changed one, is refused.
    await expect(listNotifications(next.db, OWNER.toHexString(), { unreadOnly: false, limit: 2, cursor: page.nextCursor })).rejects.toThrow("The list cursor is invalid");
    await expect(listNotifications(next.db, OWNER.toHexString(), { unreadOnly: true, limit: 2, cursor: "abc" })).rejects.toThrow("The list cursor is invalid");
  });

  it("a published post's link is read owner-scoped; a bad owner id reads nothing", async () => {
    const postId = new ObjectId();
    const fake = fakeDb({
      "notifications.find": () => cursorOf([note({ type: "post_published", postId })]),
      "notifications.countDocuments": () => 1,
      "posts.find": () => cursorOf([{ _id: postId, permalink: "https://www.instagram.com/reel/E2E1/" }]),
    });
    const page = await listNotifications(fake.db, OWNER.toHexString(), { unreadOnly: false, limit: 20, cursor: null });
    expect(fake.calls.find((c) => c.name === "posts.find")!.args[0]).toEqual({ _id: { $in: [postId] }, ownerId: OWNER });
    expect(page.items[0]!.link).toBe("https://www.instagram.com/reel/E2E1/");
    expect(await listNotifications(fakeDb({}).db, "nope", { unreadOnly: false, limit: 20, cursor: null })).toEqual({ items: [], nextCursor: null, unreadCount: 0 });
  });
});

describe("B6 markNotificationsRead (own notifications only)", () => {
  it("ids: only the owner's unread ones; bad ids ignored; returns how many changed", async () => {
    const id = new ObjectId();
    const fake = fakeDb({ "notifications.updateMany": () => ({ modifiedCount: 1 }) });
    expect(await markNotificationsRead(fake.db, OWNER.toHexString(), { ids: [id.toHexString(), id.toHexString(), "zz"] }, NOW)).toBe(1);
    expect(fake.calls[0]!.args[0]).toEqual({ ownerId: OWNER, readAt: null, _id: { $in: [id] } });
    expect(fake.calls[0]!.args[1]).toEqual({ $set: { readAt: NOW } });
    const none = fakeDb({});
    expect(await markNotificationsRead(none.db, OWNER.toHexString(), { ids: ["zz"] }, NOW)).toBe(0);
    expect(none.calls).toEqual([]);
  });
  it("all: every unread one of the owner", async () => {
    const fake = fakeDb({ "notifications.updateMany": () => ({ modifiedCount: 4 }) });
    expect(await markNotificationsRead(fake.db, OTHER.toHexString(), { all: true }, NOW)).toBe(4);
    expect(fake.calls[0]!.args[0]).toEqual({ ownerId: OTHER, readAt: null });
  });
  it("the body is exactly one of ids (1–100) or all: true; the B5 query is checked", () => {
    const id = new ObjectId().toHexString();
    expect(MarkReadBodySchema.safeParse({ ids: [id] }).success).toBe(true);
    expect(MarkReadBodySchema.safeParse({ all: true }).success).toBe(true);
    for (const bad of [{}, { ids: [id], all: true }, { ids: [] }, { ids: Array(101).fill(id) }, { ids: ["x"] }, { all: false }, { all: true, extra: 1 }]) {
      expect(MarkReadBodySchema.safeParse(bad).success).toBe(false);
    }
    expect(notificationsQuery(new URL("http://x/api/v1/notifications?unreadOnly=true&limit=5"))).toEqual({ unreadOnly: true, limit: 5, cursor: null });
    expect(notificationsQuery(new URL("http://x/api/v1/notifications"))).toEqual({ unreadOnly: false, limit: 20, cursor: null });
    expect(() => notificationsQuery(new URL("http://x/api/v1/notifications?unreadOnly=yes"))).toThrow(ApiProblem);
    expect(() => notificationsQuery(new URL("http://x/api/v1/notifications?limit=51"))).toThrow(ApiProblem);
  });
});

describe("job endings write their notification in the same transaction", () => {
  const job = (over: Partial<JobDocument> = {}): JobDocument => ({ ...newGenerateJob({ ownerId: OWNER, projectId: PROJECT, version: { _id: new ObjectId(), planHash: "h" }, now: NOW }), state: "running", ...over });
  const ending = (project: { title: string } | null, jobDoc: JobDocument) =>
    fakeDb({
      "jobs.findOne": () => jobDoc,
      "jobs.updateOne": () => ({}),
      "projects.findOneAndUpdate": () => project,
      "notifications.insertMany": () => ({}),
      "speechArtifacts.updateMany": () => ({}),
    });
  const written = (fake: ReturnType<typeof fakeDb>) => fake.calls.filter((c) => c.name === "notifications.insertMany").map((c) => ({ doc: c.args[0][0], session: c.args[1] }));

  it("a failed video → video_failed; a storyboard that must change → its own words; a cancel → nothing", async () => {
    const failed = ending({ title: "Rain" }, job());
    await endGenerateJob(failed.db, { jobId: new ObjectId(), outcome: "failed", code: "RENDER_FAILED", now: NOW });
    expect(written(failed)[0]!.doc).toMatchObject({ ownerId: OWNER, projectId: PROJECT, type: "video_failed", ...JOB_NOTIFICATIONS.video_failed("Rain"), readAt: null, createdAt: NOW });
    expect(written(failed)[0]!.session).toHaveProperty("session");
    const change = ending({ title: "Rain" }, job());
    await endGenerateJob(change.db, { jobId: new ObjectId(), outcome: "needs_input", now: NOW });
    expect(written(change)[0]!.doc).toMatchObject({ type: "video_failed", ...JOB_NOTIFICATIONS.video_needs_change("Rain") });
    const cancelled = ending({ title: "Rain" }, job());
    await endGenerateJob(cancelled.db, { jobId: new ObjectId(), outcome: "cancelled", now: NOW });
    expect(written(cancelled)).toEqual([]);
    // The project had moved on (not waiting for this job): nothing to tell.
    const gone = ending(null, job());
    await endGenerateJob(gone.db, { jobId: new ObjectId(), outcome: "failed", now: NOW });
    expect(written(gone)).toEqual([]);
  });

  it("a failed storyboard → storyboard_failed; a failed caption fix → its words; a cancelled caption fix → nothing", async () => {
    const plan = ending({ title: "Rain" }, job({ type: "plan", stages: [{ name: "plan", status: "running", startedAt: NOW, endedAt: null, attempts: 1, error: null }] as JobDocument["stages"] }));
    await failPlanJob(plan.db, { jobId: new ObjectId(), code: "INTERNAL", stage: "plan", now: NOW });
    expect(written(plan)[0]!.doc).toMatchObject({ type: "storyboard_failed", ...JOB_NOTIFICATIONS.storyboard_failed("Rain") });
    const caption = ending({ title: "Rain" }, job({ type: "caption" }));
    await endCaptionJob(caption.db, { jobId: new ObjectId(), outcome: "failed", now: NOW });
    expect(written(caption)[0]!.doc).toMatchObject({ type: "video_failed", ...JOB_NOTIFICATIONS.captions_failed("Rain") });
    const cancelled = ending({ title: "Rain" }, job({ type: "caption" }));
    await endCaptionJob(cancelled.db, { jobId: new ObjectId(), outcome: "cancelled", now: NOW });
    expect(written(cancelled)).toEqual([]);
  });
});

// ---------- the token renewal ----------

const KEYS: TokenKeys = { activeVersion: "1", keys: new Map([["1", randomBytes(32)]]) };
const IG = "17841400000000001";
function connection(over: { [K in keyof InstagramConnectionDocument]?: InstagramConnectionDocument[K] | undefined } = {}): InstagramConnectionDocument {
  return {
    _id: new ObjectId(),
    ownerId: OWNER,
    schemaVersion: 1,
    igUserId: IG,
    username: "e2e_tester",
    accountType: "MEDIA_CREATOR",
    profilePictureUrl: null,
    accessToken: encryptToken("e2e-long.creator.tester.old", KEYS, tokenAad(OWNER, IG)),
    tokenExpiresAt: new Date(NOW.getTime() + 5 * DAY),
    lastRefreshedAt: new Date(NOW.getTime() - 55 * DAY),
    connectedAt: new Date(NOW.getTime() - 55 * DAY),
    revokedAt: null,
    scopes: [],
    status: "active",
    ...over,
  } as InstagramConnectionDocument;
}

function renewal(refresh: (token: string) => Promise<{ accessToken: string; expiresInSeconds: number }>, saveResult = true) {
  const saved: any[] = [];
  const expired: any[] = [];
  const asked: string[] = [];
  const logs: string[] = [];
  const deps: RenewalDeps = {
    store: { save: async (input) => (saved.push(input), saveResult), expire: async (input) => (expired.push(input), true) },
    refresher: () => ({ ok: true, refresher: { refresh: async (token) => (asked.push(token), refresh(token)) } }),
    keys: () => ({ ok: true, keys: KEYS }),
    now: () => NOW,
    log: (_level, message) => void logs.push(message),
  };
  return { deps, saved, expired, asked, logs };
}

describe("renewConnection (the one renewal function)", () => {
  it("due = active, a token, < 10 days left, > 24 h old", () => {
    expect(isRenewalDue(connection(), NOW)).toBe(true);
    expect(isRenewalDue(connection({ tokenExpiresAt: new Date(NOW.getTime() + 11 * DAY) }), NOW)).toBe(false);
    expect(isRenewalDue(connection({ lastRefreshedAt: new Date(NOW.getTime() - 23 * 60 * 60_000) }), NOW)).toBe(false);
    expect(isRenewalDue(connection({ status: "expired" }), NOW)).toBe(false);
    expect(isRenewalDue(connection({ accessToken: undefined }), NOW)).toBe(false);
  });

  it("renewed: the new token is saved encrypted for this record (it decrypts) with the new end", async () => {
    const r = renewal(async () => ({ accessToken: "e2e-long.creator.tester.new", expiresInSeconds: 60 * 24 * 60 * 60 }));
    const c = connection();
    expect(await renewConnection(c, r.deps)).toBe("renewed");
    expect(r.asked).toEqual(["e2e-long.creator.tester.old"]);
    expect(r.saved[0].connection).toBe(c);
    expect(decryptToken(r.saved[0].accessToken, KEYS, tokenAad(OWNER, IG))).toBe("e2e-long.creator.tester.new");
    expect(r.saved[0].tokenExpiresAt).toEqual(new Date(NOW.getTime() + 60 * DAY));
    expect(r.expired).toEqual([]);
    expect(r.logs.join(" ")).not.toContain("e2e-long");
  });

  it("not due or not active → Instagram is not asked", async () => {
    const r = renewal(async () => ({ accessToken: "x", expiresInSeconds: 1 }));
    expect(await renewConnection(connection({ tokenExpiresAt: new Date(NOW.getTime() + 30 * DAY) }), r.deps)).toBe("not_due");
    expect(await renewConnection(connection({ status: "expired" }), r.deps)).toBe("skipped");
    expect(await renewConnection(connection({ status: "revoked", accessToken: undefined }), r.deps)).toBe("skipped");
    expect(r.asked).toEqual([]);
  });

  it("past its end → expired without asking Instagram; refused as invalid (190) → expired", async () => {
    const past = renewal(async () => ({ accessToken: "x", expiresInSeconds: 1 }));
    expect(await renewConnection(connection({ tokenExpiresAt: new Date(NOW.getTime() - 1) }), past.deps)).toBe("expired");
    expect(past.asked).toEqual([]);
    expect(past.expired[0].reason).toBe("token_past_end");
    const dead = renewal(async () => {
      throw new InstagramRefreshError("invalid", 400, 190, "OAuthException");
    });
    expect(await renewConnection(connection(), dead.deps)).toBe("expired");
    expect(dead.expired[0].reason).toBe("token_invalid");
    expect(dead.saved).toEqual([]);
  });

  it("temporary problems (5xx, 429, timeout, an unknown refusal) change nothing", async () => {
    for (const error of [new InstagramRefreshError("transient", 500), new InstagramRefreshError("transient", 429), new InstagramRefreshError("transient"), new InstagramRefreshError("rejected", 400, 100), new Error("boom")]) {
      const r = renewal(async () => {
        throw error;
      });
      expect(await renewConnection(connection(), r.deps)).toBe("transient");
      expect(r.saved).toEqual([]);
      expect(r.expired).toEqual([]);
    }
  });

  it("another caller saved first → lost_race (nothing written); keys missing or an unreadable token → nothing changes", async () => {
    const race = renewal(async () => ({ accessToken: "e2e-long.creator.tester.new", expiresInSeconds: 60 * 24 * 60 * 60 }), false);
    expect(await renewConnection(connection(), race.deps)).toBe("lost_race");
    const noKeys = renewal(async () => ({ accessToken: "x", expiresInSeconds: 1 }));
    noKeys.deps.keys = () => ({ ok: false, problems: ["TOKEN_ENCRYPTION_KEYS is missing."] });
    expect(await renewConnection(connection(), noKeys.deps)).toBe("not_set_up");
    const otherRecord = renewal(async () => ({ accessToken: "x", expiresInSeconds: 1 }));
    expect(await renewConnection(connection({ igUserId: "17841499999999999" }), otherRecord.deps)).toBe("not_set_up");
    expect([...noKeys.asked, ...otherRecord.asked, ...noKeys.expired, ...otherRecord.expired]).toEqual([]);
  });
});

describe("the refresh call to Instagram (fake fetch)", () => {
  const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("GET refresh_access_token with grant_type=ig_refresh_token and the token in the address", async () => {
    const seen: string[] = [];
    const client = new MetaTokenRefresher(async (url) => (seen.push(url), answer(200, { access_token: "NEW", token_type: "bearer", expires_in: 5_183_944 })()));
    expect(await client.refresh("OLD-TOKEN")).toEqual({ accessToken: "NEW", expiresInSeconds: 5_183_944 });
    const url = new URL(seen[0]!);
    expect(`${url.origin}${url.pathname}`).toBe("https://graph.instagram.com/refresh_access_token");
    expect(url.searchParams.get("grant_type")).toBe("ig_refresh_token");
    expect(url.searchParams.get("access_token")).toBe("OLD-TOKEN");
  });

  it("what a refusal means; errors never carry the token or Meta's words", async () => {
    const fail = async (status: number, body: unknown) => (await new MetaTokenRefresher(answer(status, body)).refresh("SECRET-TOKEN").catch((e: unknown) => e)) as InstagramRefreshError;
    const invalid = await fail(400, { error: { message: "Error validating access token: SECRET-TOKEN", type: "OAuthException", code: 190 } });
    expect(invalid.kind).toBe("invalid");
    expect(invalid.message).not.toContain("SECRET");
    expect(invalid.message).not.toContain("validating");
    expect((await fail(500, {})).kind).toBe("transient");
    expect((await fail(429, {})).kind).toBe("transient");
    expect((await fail(400, { error: { type: "OAuthException", code: 4 } })).kind).toBe("transient");
    expect((await fail(400, { error: { type: "GraphMethodException", code: 100 } })).kind).toBe("rejected");
    expect((await fail(200, { access_token: "x" })).kind).toBe("transient"); // no expires_in
    expect(((await new MetaTokenRefresher(async () => Promise.reject(new TypeError("fetch failed"))).refresh("t").catch((e: unknown) => e as InstagramRefreshError)) as InstagramRefreshError).kind).toBe("transient");
    expect(refusalKind(401, 190)).toBe("invalid");
    expect(refusalKind(400, 102)).toBe("invalid");
    expect(refusalKind(400, null)).toBe("rejected");
  });
});

describe("code review SHOULD 1: only 190 / 102 mean a dead token", () => {
  const throughMeta = (status: number, error: Record<string, unknown>) => {
    const r = renewal(async () => ({ accessToken: "x", expiresInSeconds: 1 }));
    const meta = new MetaTokenRefresher(async () => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } }));
    r.deps.refresher = () => ({ ok: true, refresher: meta });
    return r;
  };
  it("OAuthException 100 / 10 / 200 / 368 → nothing changes (tried again tomorrow)", async () => {
    for (const code of [100, 10, 200, 368]) {
      const r = throughMeta(400, { type: "OAuthException", code, message: "x" });
      expect(await renewConnection(connection(), r.deps)).toBe("transient");
      expect(r.expired).toEqual([]);
      expect(r.saved).toEqual([]);
    }
  });
  it("190 (with a subcode) and 102 → expired", async () => {
    for (const error of [{ type: "OAuthException", code: 190, error_subcode: 463 }, { type: "OAuthException", code: 190, error_subcode: 460 }, { type: "OAuthException", code: 102 }]) {
      const r = throughMeta(400, error);
      expect(await renewConnection(connection(), r.deps)).toBe("expired");
      expect(r.expired[0].reason).toBe("token_invalid");
    }
  });
});

describe("code review SHOULD 2: one status for B1, G1 and the Step 4 card", () => {
  it("an active connection past its end is expired everywhere; others as stored", () => {
    const ended = connection({ tokenExpiresAt: new Date(NOW.getTime() - 1) });
    expect(effectiveConnectionStatus(ended, NOW)).toBe("expired");
    expect(toInstagramConnectionResource(ended, NOW).status).toBe("expired");
    expect(meInstagram(ended, NOW).status).toBe("expired");
    expect(effectiveConnectionStatus(connection(), NOW)).toBe("active");
    expect(effectiveConnectionStatus(connection({ status: "revoked", tokenExpiresAt: new Date(NOW.getTime() - 1) }), NOW)).toBe("revoked");
    expect(effectiveConnectionStatus(connection({ status: "error" }), NOW)).toBe("error");
  });
});

describe("the conditional database writes (a race changes nothing)", () => {
  it("saveRenewedToken: only while still active with the token we started from; audit without the token", async () => {
    const c = connection();
    const fake = fakeDb({ "instagramConnections.updateOne": () => ({ modifiedCount: 1 }), "auditLogs.insertOne": () => ({}) });
    const fresh = encryptToken("new", KEYS, tokenAad(OWNER, IG));
    expect(await saveRenewedToken(fake.db, { connection: c, accessToken: fresh, tokenExpiresAt: new Date(NOW.getTime() + 60 * DAY), now: NOW })).toBe(true);
    expect(fake.transactions()).toBe(1);
    expect(fake.calls[0]!.args[0]).toEqual({ _id: c._id, ownerId: OWNER, igUserId: IG, status: "active", "accessToken.ciphertext": c.accessToken!.ciphertext, "accessToken.iv": c.accessToken!.iv });
    expect(fake.calls[0]!.args[1]).toEqual({ $set: { accessToken: fresh, tokenExpiresAt: new Date(NOW.getTime() + 60 * DAY), lastRefreshedAt: NOW } });
    const audit = fake.calls.find((x) => x.name === "auditLogs.insertOne")!.args[0];
    expect(audit.action).toBe("instagram.token_refreshed");
    expect(JSON.stringify(audit)).not.toContain(fresh.ciphertext);
    const lost = fakeDb({ "instagramConnections.updateOne": () => ({ modifiedCount: 0 }) });
    expect(await saveRenewedToken(lost.db, { connection: c, accessToken: fresh, tokenExpiresAt: NOW, now: NOW })).toBe(false);
    expect(lost.calls.map((x) => x.name)).toEqual(["instagramConnections.updateOne"]);
  });

  it("markConnectionExpired: once (only while active with that token), with ONE reconnect notification; posts untouched", async () => {
    const c = connection();
    const fake = fakeDb({ "instagramConnections.updateOne": () => ({ modifiedCount: 1 }), "notifications.insertMany": () => ({}), "auditLogs.insertOne": () => ({}) });
    expect(await markConnectionExpired(fake.db, { connection: c, reason: "token_invalid", now: NOW })).toBe(true);
    expect(fake.calls[0]!.args[0]).toMatchObject({ _id: c._id, status: "active", "accessToken.ciphertext": c.accessToken!.ciphertext });
    expect(fake.calls[0]!.args[1]).toEqual({ $set: { status: "expired" } });
    expect(fake.calls.find((x) => x.name === "notifications.insertMany")!.args[0]).toMatchObject([{ type: "instagram_reconnect", ownerId: OWNER, projectId: null, ...INSTAGRAM_RECONNECT_NOTIFICATION("e2e_tester") }]);
    expect(fake.calls.some((x) => x.name.startsWith("posts."))).toBe(false);
    const again = fakeDb({ "instagramConnections.updateOne": () => ({ modifiedCount: 0 }) });
    expect(await markConnectionExpired(again.db, { connection: c, reason: "token_invalid", now: NOW })).toBe(false);
    expect(again.calls.map((x) => x.name)).toEqual(["instagramConnections.updateOne"]);
  });
});

describe("the publish job renews first; the banner and its way back", () => {
  it("runPublishJob: a renew-token step right after start, before the approval re-check", async () => {
    const steps: string[] = [];
    const store = {
      scheduled: async () => null,
      start: async () => ({ postId: new ObjectId().toHexString(), deadline: new Date(NOW.getTime() + 600_000).toISOString(), publishSent: false }),
      load: async () => null,
    } as unknown as PublishJobStore;
    const renewed: unknown[] = [];
    const outcome = await runPublishJob(
      { event: { jobId: new ObjectId().toHexString(), attempt: 1 }, runId: "run", step: { run: async (id, fn) => (steps.push(id), fn()), sleep: async () => undefined } },
      { store, publisher: () => ({ ok: false, problems: [] }), token: () => "t", videoUrl: async () => "https://x", delays: FAKE_DELAYS, renewToken: async (input) => (renewed.push(input), "renewed"), now: () => NOW, log: () => undefined },
    );
    expect(outcome).toBe("skipped");
    expect(steps).toEqual(["schedule", "start", "renew-token", "approve"]);
    expect(renewed).toHaveLength(1);
    // A renewal that throws never stops the job.
    const steps2: string[] = [];
    await runPublishJob(
      { event: { jobId: new ObjectId().toHexString(), attempt: 1 }, runId: "run", step: { run: async (id, fn) => (steps2.push(id), fn()), sleep: async () => undefined } },
      { store, publisher: () => ({ ok: false, problems: [] }), token: () => "t", videoUrl: async () => "https://x", delays: FAKE_DELAYS, renewToken: async () => Promise.reject(new Error("db down")), now: () => NOW, log: () => undefined },
    );
    expect(steps2).toEqual(["schedule", "start", "renew-token", "approve"]);
  });

  it("the banner shows for an expired (or past-its-end) connection only", () => {
    expect(needsReconnect(meInstagram({ status: "expired", username: "a" }, NOW))).toBe(true);
    expect(needsReconnect(meInstagram({ status: "active", username: "a", tokenExpiresAt: new Date(NOW.getTime() - 1) }, NOW))).toBe(true);
    expect(needsReconnect(meInstagram({ status: "active", username: "a", tokenExpiresAt: new Date(NOW.getTime() + 1) }, NOW))).toBe(false);
    expect(needsReconnect(meInstagram({ status: "revoked", username: "a" }, NOW))).toBe(false);
    expect(needsReconnect(meInstagram(null, NOW))).toBe(false);
  });

  it("G2 returnTo page:<app page> goes back to that page; anything else is refused", () => {
    const id = new ObjectId().toHexString();
    expect(parseReturnTo("page:/dashboard")).toEqual({ kind: "page", path: "/dashboard", projectId: null });
    expect(parseReturnTo(`page:/projects/${id}/video`)).toEqual({ kind: "page", path: `/projects/${id}/video`, projectId: id });
    expect(returnPath(parseReturnTo(`page:/projects/${id}`))).toBe(`/projects/${id}`);
    expect(returnPath(parseReturnTo("page:/projects/new"))).toBe("/projects/new");
    for (const bad of ["page://evil.example", "page:https://evil.example/", "page:/dashboard?x=1", "page:/admin", `page:/projects/${id}/../x`, "page:", "page:/dashboard/"]) {
      expect(parseReturnTo(bad)).toBeNull();
    }
  });
});

describe("the bell's helpers", () => {
  it("relative times", async () => {
    const { relativeTime, newCountLabel } = await import("../apps/web/lib/notifications/view");
    const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    expect(relativeTime(ago(10_000), NOW)).toBe("just now");
    expect(relativeTime(ago(2 * 60_000), NOW)).toBe("2 min ago");
    expect(relativeTime(ago(3 * 60 * 60_000), NOW)).toBe("3 h ago");
    expect(relativeTime(ago(DAY + 1000), NOW)).toBe("Yesterday");
    expect(relativeTime(ago(4 * DAY), NOW)).toBe("4 days ago");
    expect(newCountLabel(3)).toBe("3 new");
    expect(newCountLabel(120)).toBe("99+ new");
  });
  it("Reconnect Instagram comes back to the app page it was pressed on (else My videos)", async () => {
    const { reconnectHref } = await import("../apps/web/lib/notifications/view");
    const id = new ObjectId().toHexString();
    expect(reconnectHref(`/projects/${id}/video`)).toBe(`/api/v1/instagram/connect?returnTo=page%3A%2Fprojects%2F${id}%2Fvideo`);
    expect(reconnectHref("/dashboard")).toBe("/api/v1/instagram/connect?returnTo=page%3A%2Fdashboard");
    expect(reconnectHref("/styleguide")).toBe("/api/v1/instagram/connect?returnTo=settings");
    expect(reconnectHref(null)).toBe("/api/v1/instagram/connect?returnTo=settings");
    // Whatever the helper builds, G2 accepts it.
    expect(parseReturnTo(decodeURIComponent(reconnectHref(`/projects/${id}`).split("returnTo=")[1]!))).not.toBeNull();
  });
});
