import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  addInvite,
  closeMongoClient,
  completeGenerateJob,
  decryptToken,
  encryptToken,
  ensureIndexes,
  getDb,
  indexesForFeatures,
  INSTAGRAM_RECONNECT_NOTIFICATION,
  JOB_NOTIFICATIONS,
  markConnectionExpired,
  newGenerateJob,
  newPlanJob,
  readDbConfig,
  readTokenKeys,
  saveRenewedToken,
  tokenAad,
  type InstagramConnectionDocument,
  type JobDocument,
  type PostDocument,
  type ProjectDocument,
  type RenderDocument,
} from "@bytereel/db";
import { ObjectId } from "mongodb";

/**
 * F32 end-to-end check over real HTTP ("Instagram token refresh + notifications bell") with the Instagram
 * STAND-IN (E2E_FAKE_INSTAGRAM=1: ZERO calls to Meta), the Gemini stand-in (E2E_FAKE_GEMINI=1) and a
 * PRIVATE Inngest Dev Server on 8299 that runs the real `refresh-instagram-tokens` and `publish-post`
 * functions. The daily job is started with its event `instagram.tokens.refresh.requested` (the same
 * function as the cron, without waiting a day). The stand-in's refresh answers per account: ok (a new
 * token), invalid (400 OAuthException 190) or unavailable (500), chosen by a document in the TEST
 * database's `e2eFakeInstagram` collection, which also counts the refresh calls.
 *
 * It proves: a token with < 10 days left is renewed (new end ≈ 60 days, `lastRefreshedAt`, a NEW
 * ciphertext that still decrypts with the server's key to a stand-in token, audit); a token that isn't due
 * is not sent to Instagram; a temporary failure (500) changes nothing; a dead token (190) → connection
 * `expired` + ONE `instagram_reconnect` notification (not repeated by the next run, no second call); a
 * scheduled post is NOT invalidated by the expiry ("paused"), B1 says expired, the banner shows on My
 * videos and on a project page with Reconnect Instagram coming back to that page; at its time the post
 * fails INSTAGRAM_TOKEN_EXPIRED with nothing sent; reconnecting the SAME account through the banner's link
 * → back on the same page, active, the reconnect notification read, the banner gone; Try again posts
 * exactly once; G2 `page:` refuses other sites and other users' projects. Every notification type
 * appears: storyboard_ready (a real plan job), storyboard_failed and video_failed (the stuck-job rule via
 * C6), video_ready (the job's own ending function), post_published (with the reel's link), post_failed,
 * approval_invalidated (H7 on a scheduled post), instagram_reconnect. B5: own items only, newest first,
 * unreadOnly, cursor pages, bad cursor → 400, signed out → 401; B6: ids mark one (a repeat counts 0),
 * another user's ids are not touched, all: true, bad bodies → 400, no Origin → 403; B1 unread count and
 * the bell's label. The F32 TTL index (30 days) on the TEST database only. Code review NICE 5: on real MongoDB,
 * two renewals from the same starting document → the first saves, the second writes nothing; a renewal or
 * expiry that started before a reconnect changes nothing.
 *
 * TEMP FILES: never in /tmp. In every terminal used below, first run from the repo root:
 *   mkdir -p runs/.tmp && export TMPDIR="$PWD/runs/.tmp"
 * SAFETY: only the separate test database `bytereel_test`, ports 3230–3239 and a private Inngest on
 * 8299 (never 3000/8288).
 *
 *   1. in apps/web:  npx next build
 *   2. (in runs/f32-work/inngest) npx --yes inngest-cli@1.49.0 dev --no-discovery -u http://localhost:3238/api/inngest --port 8299 \
 *        --connect-gateway-port 8298 --connect-gateway-grpc-port 50062 --connect-executor-grpc-port 50063
 *   3. in apps/web:  MONGODB_DB=bytereel_test BETTER_AUTH_URL=http://localhost:3238 E2E_FAKE_INSTAGRAM=1 E2E_FAKE_GEMINI=1 \
 *        E2E_FAKE_ELEVENLABS=1 INNGEST_DEV=http://localhost:8299 TOKEN_ENCRYPTION_KEYS='{"1":"<openssl rand -base64 32>"}' \
 *        TOKEN_ENCRYPTION_ACTIVE_VERSION=1 REMOTION_SERVE_PORT=3242 npx next start -p 3238
 *   4. MONGODB_DB=bytereel_test E2E_BASE_URL=http://localhost:3238 npx tsx tools/e2e/f32-notifications.ts
 *   5. stop the server and Inngest (by their pids) and drop the bytereel_test database afterwards.
 *
 * Before ANY request it reads the environment of the server process on the port (Linux /proc) and
 * stops unless it has E2E_FAKE_INSTAGRAM=1, E2E_FAKE_GEMINI=1, MONGODB_DB=bytereel_test and INNGEST_DEV
 * on port 8299. Tokens are never printed (only compared).
 */

const TEST_DB = "bytereel_test";
const INNGEST = "http://localhost:8299";
const DAY = 86_400_000;
process.loadEnvFile(".env");
const base = process.env.E2E_BASE_URL ?? "";
if (!/^http:\/\/localhost:323\d$/.test(base)) throw new Error("Set E2E_BASE_URL to http://localhost:3230–3239 (never port 3000).");
const settings = readDbConfig(process.env);
if (!settings.ok) throw new Error(settings.problems.join(" "));
if (settings.config.dbName !== TEST_DB) throw new Error(`Refusing to run: MONGODB_DB must be ${TEST_DB}.`);
const db = getDb(settings.config);

function serverEnv(port: string): Map<string, string> {
  const listing = execFileSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8" });
  const pid = /pid=(\d+)/.exec(listing)?.[1];
  if (!pid) throw new Error(`No server process found on port ${port}.`);
  return new Map(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));
}
const env = serverEnv(new URL(base).port);
if (env.get("E2E_FAKE_INSTAGRAM") !== "1" || env.get("E2E_FAKE_GEMINI") !== "1" || env.get("MONGODB_DB") !== TEST_DB || env.get("INNGEST_DEV") !== INNGEST) {
  throw new Error("Stopping before any request: the server must run with E2E_FAKE_INSTAGRAM=1, E2E_FAKE_GEMINI=1, MONGODB_DB=bytereel_test and INNGEST_DEV=http://localhost:8299.");
}
// The server's own token key (to prove a renewed token still decrypts); never printed.
const serverKeysResult = readTokenKeys({ TOKEN_ENCRYPTION_KEYS: env.get("TOKEN_ENCRYPTION_KEYS") ?? "", TOKEN_ENCRYPTION_ACTIVE_VERSION: env.get("TOKEN_ENCRYPTION_ACTIVE_VERSION") ?? "" } as NodeJS.ProcessEnv);
if (!serverKeysResult.ok) throw new Error("The test server's TOKEN_ENCRYPTION_KEYS can't be read.");
const serverKeys = serverKeysResult.keys;

const tag = randomBytes(4).toString("hex");
let failures = 0;
let passes = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  else passes++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

type Json = Record<string, any>;
const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
const unescapeHtml = (text: string) => text.replace(/<!-- -->/g, "").replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const key = () => `f32-${randomBytes(12).toString("hex")}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(cookie: string, path: string): Promise<{ status: number; location: string; text: string }> {
  const r = await fetch(path.startsWith("http") ? path : `${base}${path}`, { headers: { cookie }, redirect: "manual" });
  return { status: r.status, location: r.headers.get("location") ?? "", text: unescapeHtml(await r.text()) };
}
async function send(cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { cookie, origin: base, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
  });
  const text = await r.text();
  try {
    return { status: r.status, json: JSON.parse(text) as Json };
  } catch {
    return { status: r.status, json: {} };
  }
}
const getJson = async (cookie: string, path: string) => {
  const r = await fetch(`${base}${path}`, { headers: { cookie } });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Json };
};

type Tester = { cookie: string; id: ObjectId; label: string };

async function signUp(label: string): Promise<Tester> {
  const email = `f32-e2e-${label}-${tag}@example.com`;
  const password = `E2e-${randomBytes(9).toString("base64url")}`;
  await addInvite(db, email, { note: "F32 e2e test (bytereel_test)" });
  const r = await fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ name: `F32 Tester ${label}`, email, password }) });
  check(`test account ${label} created`, r.status === 200, `status ${r.status}`);
  const user = await db.collection("user").findOne({ email });
  return { cookie: cookieOf(r), id: user!._id as ObjectId, label };
}

type Seeded = { projectId: string; renderId: string; planVersionId: ObjectId };
const MP4 = `sha256:${"d".repeat(64)}`;
const PLAN_HASH = `sha256:${"1".repeat(64)}`;

/** One project with a storyboard version and (unless `noRender`) one ready video. */
async function seedProject(ownerId: ObjectId, title: string, state: ProjectDocument["state"] = "video_ready"): Promise<Seeded> {
  const now = new Date();
  const projectId = new ObjectId();
  const renderId = new ObjectId();
  const planVersionId = new ObjectId();
  const withVideo = state === "video_ready";
  await db.collection<ProjectDocument>("projects").insertOne({
    _id: projectId,
    ownerId,
    schemaVersion: 1,
    title,
    language: "en",
    voiceGender: "female",
    input: { type: "topic", text: "How rainbows form", brainstormChoice: null },
    state,
    currentPlanVersionId: planVersionId,
    approvedPlanVersionId: planVersionId,
    currentRenderId: withVideo ? renderId : null,
    activeJobId: null,
    stateVersion: 5,
    planRequestCount: 1,
    lastError: null,
    createdAt: new Date(now.getTime() - 60_000),
    updatedAt: new Date(now.getTime() - 60_000),
    archivedAt: null,
  });
  if (withVideo) {
    const folder = `users/${ownerId.toHexString()}/projects/${projectId.toHexString()}/renders/${renderId.toHexString()}`;
    await db.collection<RenderDocument>("renders").insertOne({
      _id: renderId,
      ownerId,
      projectId,
      schemaVersion: 1,
      planVersionId,
      planHash: PLAN_HASH,
      renderNumber: 1,
      speech: [],
      captionOverrideSetId: null,
      timelineKey: `${folder}/timeline.json`,
      captionsKey: `${folder}/captions.json`,
      mp4Key: `${folder}/output.mp4`,
      thumbnailKey: `${folder}/thumbnail.jpg`,
      qaKey: `${folder}/qa.json`,
      previewFrameKeys: [],
      renderInputHash: `sha256:${"c".repeat(64)}`,
      mp4Sha256: MP4,
      qa: {},
      status: "ready",
      metrics: { renderMs: 1000, bundleMs: 1000, bytes: 1000, durationMs: 72_000, frames: 0 },
      error: null,
      createdAt: now,
      readyAt: now,
    });
  }
  const plan = JSON.parse(readFileSync("fixtures/water-cycle.plan.json", "utf8"));
  Object.assign(plan, { projectId: projectId.toHexString(), ownerId: ownerId.toHexString(), versionId: planVersionId.toHexString(), parentVersionId: null });
  await db.collection("planVersions").insertOne({
    _id: planVersionId,
    ownerId,
    projectId,
    schemaVersion: 1,
    versionNumber: 1,
    parentVersionId: null,
    source: "ai_plan",
    plan,
    planHash: PLAN_HASH,
    validation: { valid: true, issues: [], warnings: [] },
    stats: { sceneCount: plan.scenes.length, wordCount: 150, estimatedSeconds: 72 },
    plannerUsage: null,
    createdAt: now,
  });
  return { projectId: projectId.toHexString(), renderId: renderId.toHexString(), planVersionId };
}

const projects = () => db.collection<ProjectDocument>("projects");
const posts = () => db.collection<PostDocument>("posts");
const connections = () => db.collection<InstagramConnectionDocument>("instagramConnections");
const fakeIg = () => db.collection<{ _id: string; kind?: string; mode?: string; count?: number; caption?: string }>("e2eFakeInstagram");
const projectDoc = (id: string) => projects().findOne({ _id: new ObjectId(id) });
const postDoc = (id: string) => posts().findOne({ _id: new ObjectId(id) });
const connectionOf = (t: Tester) => connections().findOne({ ownerId: t.id });
const notesOf = (t: Tester, filter: Record<string, unknown> = {}) => db.collection("notifications").find({ ownerId: t.id, ...filter }).toArray();
const liveReels = (caption: string) => fakeIg().countDocuments({ kind: "media", caption: caption.trim() });
const containersFor = (caption: string) => fakeIg().countDocuments({ kind: "container", caption: caption.trim() });
const refreshCalls = async (igUserId: string) => (await fakeIg().findOne({ _id: `refreshcalls:${igUserId}` }))?.count ?? 0;
const setRefreshMode = (igUserId: string, mode: "ok" | "invalid" | "unavailable") => fakeIg().updateOne({ _id: `refresh:${igUserId}` }, { $set: { kind: "refresh", mode } }, { upsert: true });
/** Make the token look 50 days old with `daysLeft` days left (the daily job then finds it due). */
const ageToken = (t: Tester, daysLeft: number) =>
  connections().updateOne({ ownerId: t.id }, { $set: { tokenExpiresAt: new Date(Date.now() + daysLeft * DAY), lastRefreshedAt: new Date(Date.now() - 50 * DAY) } });

/** G2 (with a returnTo) → stand-in → G3 with a chosen account name; returns where the callback sends the creator. */
async function connectAs(t: Tester, returnTo: string, account: string): Promise<string> {
  const start = await get(t.cookie, `/api/v1/instagram/connect?returnTo=${encodeURIComponent(returnTo)}`);
  const state = start.location ? (new URL(start.location, base).searchParams.get("state") ?? "") : "";
  const done = await get(t.cookie, `/api/v1/instagram/callback?${new URLSearchParams({ code: `e2e.creator.${account}`, state }).toString()}`);
  return done.location;
}

/** The daily job, started by its event on the private Inngest; waits until its run is done. */
async function runDailyRenewal(): Promise<string> {
  const r = await fetch(`${INNGEST}/e/f32-e2e`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "instagram.tokens.refresh.requested", id: `f32-renew-${randomBytes(8).toString("hex")}`, data: {} }) });
  const eventId = ((await r.json().catch(() => ({}))) as { ids?: string[] }).ids?.[0] ?? null;
  const runs = await runsOf(eventId);
  return runs.map((x) => x.status).join(",") || "no run";
}

async function runsOf(eventId: string | null, timeoutMs = 90_000): Promise<{ status: string }[]> {
  if (!eventId) return [];
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await fetch(`${INNGEST}/v1/events/${eventId}/runs`).catch(() => null);
    const json = r ? ((await r.json().catch(() => ({}))) as { data?: { status?: string }[] }) : {};
    const runs = (json.data ?? []).map((x) => ({ status: String(x.status ?? "") }));
    if (runs.length > 0 && runs.every((x) => /completed|failed|cancelled/i.test(x.status))) return runs;
    await sleep(1000);
  }
  return [];
}

const STEP = 5 * 60_000;
function allowedTime(minutes = 20): string {
  const at = new Date(Math.ceil((Date.now() + minutes * 60_000) / STEP) * STEP);
  const ist = new Date(at.getTime() + 330 * 60_000).toISOString();
  return `${ist.slice(0, 16)}:00+05:30`;
}
async function schedule(t: Tester, p: Seeded, caption: string): Promise<{ status: number; postId: string }> {
  const connection = await connectionOf(t);
  const r = await send(
    t.cookie,
    "POST",
    `/api/v1/projects/${p.projectId}/posts`,
    { mode: "scheduled", renderId: p.renderId, mp4Sha256: MP4, connectionId: connection!._id.toHexString(), caption, expectedStateVersion: (await projectDoc(p.projectId))!.stateVersion, scheduledAt: allowedTime() },
    { "idempotency-key": key() },
  );
  return { status: r.status, postId: r.json.post?.id ?? "" };
}

/** TEST-ONLY time shift (as in F31): the post's time moves to a few seconds from now and the same job is handed to Inngest again. */
async function wakeSoon(postId: string): Promise<void> {
  const post = await postDoc(postId);
  if (!post?.jobId) return;
  await posts().updateOne({ _id: post._id }, { $set: { scheduledAt: new Date(Date.now() + 3000) } });
  const job = await db.collection("jobs").findOne({ _id: post.jobId });
  await fetch(`${INNGEST}/e/f32-e2e`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "post.publish.requested",
      id: `f32-shift-${randomBytes(8).toString("hex")}`,
      data: { jobId: post.jobId.toHexString(), projectId: post.projectId.toHexString(), ownerId: post.ownerId.toHexString(), attempt: job?.attempt ?? 1, postId },
    }),
  });
}

async function settled(postId: string, leaving: string[] = ["scheduled", "publishing", "outcome_unknown"], timeoutMs = 120_000): Promise<PostDocument | null> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const post = await postDoc(postId);
    if (post && !leaving.includes(post.state)) return post;
    await sleep(500);
  }
  return postDoc(postId);
}

async function waitFor<T>(read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 90_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await read();
  while (!ok(value) && Date.now() < until) {
    await sleep(1000);
    value = await read();
  }
  return value;
}

const BANNER = "Instagram needs reconnecting";

async function main(): Promise<void> {
  await ensureIndexes(db, indexesForFeatures(["F07", "F08", "F12", "F15", "F23", "F28", "F30", "F32"]));
  const ttl = (await db.collection("notifications").indexes()).find((i) => i.name === "createdAt_ttl");
  check("F32 index on the TEST database: notifications.createdAt TTL 30 days (2,592,000 s)", ttl?.expireAfterSeconds === 2_592_000 && JSON.stringify(ttl.key) === '{"createdAt":1}');

  const a = await signUp("a");
  const b = await signUp("b");
  const pa = await seedProject(a.id, "How rainbows form / F32 e2e");
  const accountA = `a${tag}`;
  check("A connects Instagram (stand-in)", (await connectAs(a, `publish:${pa.projectId}`, accountA)).includes("instagram=connected"));
  const igA = (await connectionOf(a))!.igUserId;

  // ---------- the daily job: renewed ----------
  await ageToken(a, 5);
  const before = (await connectionOf(a))!;
  const runOk = await runDailyRenewal();
  const renewed = (await connectionOf(a))!;
  const plain = renewed.accessToken ? decryptToken(renewed.accessToken, serverKeys, tokenAad(a.id, igA)) : "";
  const oldPlain = before.accessToken ? decryptToken(before.accessToken, serverKeys, tokenAad(a.id, igA)) : "";
  check(
    "daily job: a token with 5 days left → renewed (new end ≈ 60 days, lastRefreshedAt now, new ciphertext that decrypts to a NEW stand-in token, still active)",
    /Completed/.test(runOk) &&
      renewed.status === "active" &&
      Math.abs(renewed.tokenExpiresAt.getTime() - (Date.now() + 60 * DAY)) < 10 * 60_000 &&
      Date.now() - renewed.lastRefreshedAt.getTime() < 5 * 60_000 &&
      renewed.accessToken?.ciphertext !== before.accessToken?.ciphertext &&
      plain.startsWith(`e2e-long.creator.${accountA}.`) &&
      plain !== oldPlain,
    `${runOk} ${renewed.status}`,
  );
  check("one call to Instagram's refresh; audit instagram.token_refreshed (no token in it)", (await refreshCalls(igA)) === 1 && (await db.collection("auditLogs").countDocuments({ action: "instagram.token_refreshed", "subject.id": renewed._id })) === 1 && !JSON.stringify(await db.collection("auditLogs").find({ "subject.id": renewed._id }).toArray()).includes("e2e-long"));

  // ---------- not due: not sent ----------
  await runDailyRenewal();
  check("daily job again: 60 days left → Instagram not asked, nothing changes", (await refreshCalls(igA)) === 1 && (await connectionOf(a))!.accessToken?.ciphertext === renewed.accessToken?.ciphertext);

  // ---------- temporary failure: nothing changes ----------
  await ageToken(a, 5);
  await setRefreshMode(igA, "unavailable");
  const beforeTransient = (await connectionOf(a))!;
  await runDailyRenewal();
  const afterTransient = (await connectionOf(a))!;
  check(
    "Instagram down (500) → nothing changes (same token, same end, still active, no notification); asked once",
    afterTransient.status === "active" &&
      afterTransient.accessToken?.ciphertext === beforeTransient.accessToken?.ciphertext &&
      afterTransient.tokenExpiresAt.getTime() === beforeTransient.tokenExpiresAt.getTime() &&
      (await notesOf(a, { type: "instagram_reconnect" })).length === 0 &&
      (await refreshCalls(igA)) === 2,
  );

  // ---------- a scheduled post, and one whose approval a change cancels ----------
  const caption = `How rainbows form #F32 ${tag}`;
  const sched = await schedule(a, pa, caption);
  check("A schedules a post (H2 202)", sched.status === 202 && !!sched.postId, `${sched.status}`);
  const pa2 = await seedProject(a.id, "Why the sky is blue / F32 e2e");
  const sched2 = await schedule(a, pa2, `Why the sky is blue #F32 ${tag}`);
  const h7 = await send(a.cookie, "PUT", `/api/v1/projects/${pa2.projectId}/caption-draft`, { text: `A different caption ${tag}` });
  check("H7 on a scheduled post → approval_invalidated + its notification", h7.status === 200 && (await postDoc(sched2.postId))?.state === "approval_invalidated" && (await notesOf(a, { type: "approval_invalidated" })).length === 1, `${h7.status}`);

  // ---------- dead token: expired + ONE notification ----------
  await setRefreshMode(igA, "invalid");
  await runDailyRenewal();
  const dead = (await connectionOf(a))!;
  const reconnectNotes = await notesOf(a, { type: "instagram_reconnect" });
  check(
    "Instagram refuses the token (190) → connection expired + ONE instagram_reconnect notification with the plain words; audit instagram.token_expired",
    dead.status === "expired" &&
      reconnectNotes.length === 1 &&
      reconnectNotes[0]!.title === INSTAGRAM_RECONNECT_NOTIFICATION(dead.username).title &&
      reconnectNotes[0]!.message === INSTAGRAM_RECONNECT_NOTIFICATION(dead.username).message &&
      (await db.collection("auditLogs").countDocuments({ action: "instagram.token_expired", "subject.id": dead._id })) === 1,
    `${dead.status} notes=${reconnectNotes.length}`,
  );
  check("the scheduled post is NOT invalidated by the expiry (paused, nothing lost)", (await postDoc(sched.postId))?.state === "scheduled");
  const callsAfterDead = await refreshCalls(igA);
  await runDailyRenewal();
  check("the next daily run: no second notification and Instagram not asked again", (await notesOf(a, { type: "instagram_reconnect" })).length === 1 && (await refreshCalls(igA)) === callsAfterDead);

  // ---------- the banner and B1 ----------
  const me = await getJson(a.cookie, "/api/v1/me");
  check("B1: instagram expired with the username; unreadNotifications counts the unread ones", me.json.instagram?.status === "expired" && me.json.instagram?.username === dead.username && me.json.unreadNotifications === (await notesOf(a, { readAt: null })).length, JSON.stringify(me.json.instagram));
  const dash = await get(a.cookie, "/dashboard");
  check(
    "My videos shows the banner (title, @username, 'paused, nothing is lost') with Reconnect Instagram coming back to /dashboard",
    dash.status === 200 && dash.text.includes(BANNER) && dash.text.includes(`Your connection to @${dead.username} stopped working. Your scheduled posts are paused, nothing is lost.`) && dash.text.includes('href="/api/v1/instagram/connect?returnTo=page%3A%2Fdashboard"'),
  );
  check("the bell says how many are unread", dash.text.includes(`aria-label="Notifications, ${me.json.unreadNotifications} unread"`));
  const pb = await seedProject(a.id, "How tides turn / F32 e2e");
  const projectPage = await get(a.cookie, `/projects/${pb.projectId}/video`);
  check("a project page shows the banner too, coming back to that page", projectPage.status === 200 && projectPage.text.includes(BANNER) && projectPage.text.includes(`returnTo=page%3A%2Fprojects%2F${pb.projectId}%2Fvideo`), `${projectPage.status}`);
  check("B (never connected) sees no banner", !(await get(b.cookie, "/dashboard")).text.includes(BANNER));

  // ---------- at its time: INSTAGRAM_TOKEN_EXPIRED, nothing sent ----------
  await wakeSoon(sched.postId);
  const failed = await settled(sched.postId);
  check(
    "at its time the post fails INSTAGRAM_TOKEN_EXPIRED (Try again), nothing sent to Instagram; post_failed notification",
    failed?.state === "publish_failed" && failed.lastError?.code === "INSTAGRAM_TOKEN_EXPIRED" && (await containersFor(caption)) === 0 && (await notesOf(a, { type: "post_failed", postId: failed._id })).length === 1,
    `${failed?.state} ${failed?.lastError?.code}`,
  );

  // ---------- G2 page: refusals ----------
  const otherProject = await seedProject(b.id, "B's project / F32 e2e");
  const evil = await get(a.cookie, `/api/v1/instagram/connect?returnTo=${encodeURIComponent("page://evil.example")}`);
  const foreign = await get(a.cookie, `/api/v1/instagram/connect?returnTo=${encodeURIComponent(`page:/projects/${otherProject.projectId}`)}`);
  check("G2 returnTo page: another site → 400; another user's project page → 404", evil.status === 400 && foreign.status === 404, `${evil.status} ${foreign.status}`);

  // ---------- reconnect the SAME account from the banner ----------
  await setRefreshMode(igA, "ok");
  const back = await connectAs(a, `page:/projects/${pb.projectId}/video`, accountA);
  const again = (await connectionOf(a))!;
  check("Reconnect Instagram (same account) → back on the same page with instagram=connected; active again", back === `/projects/${pb.projectId}/video?instagram=connected` && again.status === "active" && again._id.equals(dead._id), back);
  check("the reconnect notification is marked read; the banner is gone", (await notesOf(a, { type: "instagram_reconnect", readAt: null })).length === 0 && !(await get(a.cookie, "/dashboard")).text.includes(BANNER));
  const retry = await send(a.cookie, "POST", `/api/v1/posts/${sched.postId}/retry`, {}, { "idempotency-key": key() });
  const published = await settled(sched.postId, ["publish_failed", "publishing", "outcome_unknown"]);
  check(
    "Try again after reconnecting the same account → the approval is kept and the reel posts EXACTLY ONCE; post_published notification",
    retry.status === 202 && published?.state === "published" && (await liveReels(caption)) === 1 && (await notesOf(a, { type: "post_published", postId: published._id })).length === 1,
    `${retry.status} ${published?.state} reels=${await liveReels(caption)}`,
  );

  // ---------- code review NICE 5: the conditional renewal writes on real MongoDB ----------
  const current = (await connectionOf(a))!;
  const fresh = (n: string) => ({ connection: current, accessToken: encryptToken(`e2e-long.creator.${accountA}.${n}`, serverKeys, tokenAad(a.id, igA)), tokenExpiresAt: new Date(Date.now() + 60 * DAY), now: new Date() });
  const first = await saveRenewedToken(db, fresh("race1"));
  const second = await saveRenewedToken(db, fresh("race2"));
  const afterRace = (await connectionOf(a))!;
  check(
    "two renewals from the SAME starting document: the first saves (true), the second changes nothing (false); the first one's token is kept",
    first && !second && decryptToken(afterRace.accessToken!, serverKeys, tokenAad(a.id, igA)) === `e2e-long.creator.${accountA}.race1`,
  );
  const staleSave = await saveRenewedToken(db, { connection: dead, accessToken: encryptToken("e2e-long.creator.stale.x", serverKeys, tokenAad(a.id, igA)), tokenExpiresAt: new Date(Date.now() + 60 * DAY), now: new Date() });
  const staleExpire = await markConnectionExpired(db, { connection: dead, reason: "token_invalid", now: new Date() });
  const afterStale = (await connectionOf(a))!;
  check(
    "a stale renewal started before the reconnect changes nothing (save false, expire false): still active with the newer token, no new notification",
    !staleSave && !staleExpire && afterStale.status === "active" && afterStale.accessToken?.ciphertext === afterRace.accessToken?.ciphertext && (await notesOf(a, { type: "instagram_reconnect" })).length === 1,
  );

  // ---------- code review SHOULD 2: a token past its end reads expired in B1, G1 and on Step 4 alike ----------
  const pStep4 = await seedProject(a.id, "Why leaves fall / F32 e2e");
  const savedEnd = (await connectionOf(a))!.tokenExpiresAt;
  await connections().updateOne({ ownerId: a.id }, { $set: { tokenExpiresAt: new Date(Date.now() - 60_000) } });
  const g1 = await getJson(a.cookie, "/api/v1/instagram/connection");
  const b1 = await getJson(a.cookie, "/api/v1/me");
  const step4 = await get(a.cookie, `/projects/${pStep4.projectId}/publish`);
  check(
    "an active connection past its end: G1 and B1 say expired, the banner shows, Step 4 says reconnect and offers no Publish/Schedule form",
    g1.json.connection?.status === "expired" && b1.json.instagram?.status === "expired" && step4.text.includes(BANNER) && step4.text.includes("Instagram needs reconnecting. Please connect again.") && step4.text.includes("Connect your Instagram") && !step4.text.includes('data-testid="when-now"'),
    `${g1.json.connection?.status} ${b1.json.instagram?.status} ${step4.status}`,
  );
  await connections().updateOne({ ownerId: a.id }, { $set: { tokenExpiresAt: savedEnd } });

  // ---------- the job notifications ----------
  // storyboard_ready: a real plan job (Gemini stand-in) on the private Inngest.
  const created = await send(a.cookie, "POST", "/api/v1/projects", { inputType: "topic", text: `How tides work ${tag}`, language: "en", voiceGender: "female" }, { "idempotency-key": key() });
  const newId = created.json.project?.id ?? created.json.id ?? "";
  const ready = await waitFor(() => (newId ? projectDoc(newId) : Promise.resolve(null)), (p) => p?.state === "storyboard_ready" || p?.state === "plan_failed");
  const readyNote = newId ? (await notesOf(a, { type: "storyboard_ready", projectId: new ObjectId(newId) }))[0] : undefined;
  check("a storyboard job that succeeds → storyboard_ready 'Your storyboard is ready'", ready?.state === "storyboard_ready" && readyNote?.title === JOB_NOTIFICATIONS.storyboard_ready("").title && readyNote?.message === JOB_NOTIFICATIONS.storyboard_ready(ready.title).message, `${created.status} ${ready?.state}`);

  // storyboard_failed: a plan job that died (no update for 20 minutes) → the stuck-job rule on C6.
  const ps = await seedProject(a.id, "Stuck storyboard / F32 e2e", "planning");
  const stuckPlan = { ...newPlanJob({ ownerId: a.id, projectId: new ObjectId(ps.projectId), project: (await projectDoc(ps.projectId))!, now: new Date() }), state: "running" as const, updatedAt: new Date(Date.now() - 20 * 60_000), startedAt: new Date(Date.now() - 21 * 60_000) };
  await db.collection<JobDocument>("jobs").insertOne(stuckPlan as JobDocument);
  await projects().updateOne({ _id: new ObjectId(ps.projectId) }, { $set: { activeJobId: stuckPlan._id, currentPlanVersionId: null, approvedPlanVersionId: null } });
  await getJson(a.cookie, `/api/v1/projects/${ps.projectId}/status`);
  const psNote = (await notesOf(a, { type: "storyboard_failed", projectId: new ObjectId(ps.projectId) }))[0];
  check("a storyboard job that failed → storyboard_failed 'Your storyboard couldn't be made'", (await projectDoc(ps.projectId))?.state === "plan_failed" && psNote?.title === JOB_NOTIFICATIONS.storyboard_failed("").title);

  // video_failed: a video job that died → the stuck-job rule on C6.
  const pv = await seedProject(a.id, "Stuck video / F32 e2e", "generating");
  const stuckVideo = { ...newGenerateJob({ ownerId: a.id, projectId: new ObjectId(pv.projectId), version: { _id: pv.planVersionId, planHash: PLAN_HASH }, now: new Date() }), state: "running" as const, updatedAt: new Date(Date.now() - 3 * 60 * 60_000), startedAt: new Date(Date.now() - 3 * 60 * 60_000) };
  await db.collection<JobDocument>("jobs").insertOne(stuckVideo as JobDocument);
  await projects().updateOne({ _id: new ObjectId(pv.projectId) }, { $set: { activeJobId: stuckVideo._id } });
  // The one render queue: a video job counts as stuck only when NO video job moved for 15 minutes. Finished
  // video jobs from earlier runs on this TEST database are dated back, so the queue looks idle.
  await db.collection("jobs").updateMany({ type: { $in: ["generate", "caption"] }, _id: { $ne: stuckVideo._id }, state: { $nin: ["queued", "running"] } }, { $set: { updatedAt: new Date(Date.now() - 3 * 60 * 60_000) } });
  await getJson(a.cookie, `/api/v1/projects/${pv.projectId}/status`);
  const pvNote = (await notesOf(a, { type: "video_failed", projectId: new ObjectId(pv.projectId) }))[0];
  check("a video job that failed → video_failed 'Your video couldn't be made'", (await projectDoc(pv.projectId))?.state === "generate_failed" && pvNote?.title === JOB_NOTIFICATIONS.video_failed("").title, `${(await projectDoc(pv.projectId))?.state}`);

  // video_ready: the video job's own success ending (completeGenerateJob, what the worker calls; no real render here).
  const pr = await seedProject(a.id, "Finished video / F32 e2e", "generating");
  const renderId = new ObjectId();
  const running = { ...newGenerateJob({ ownerId: a.id, projectId: new ObjectId(pr.projectId), version: { _id: pr.planVersionId, planHash: PLAN_HASH }, now: new Date() }), state: "running" as const, render: { renderId, startedAt: new Date() } };
  await db.collection<JobDocument>("jobs").insertOne(running as JobDocument);
  await projects().updateOne({ _id: new ObjectId(pr.projectId) }, { $set: { activeJobId: running._id } });
  const folder = `users/${a.id.toHexString()}/projects/${pr.projectId}/renders/${renderId.toHexString()}`;
  const done = await completeGenerateJob(db, {
    jobId: running._id,
    attempt: 1,
    render: {
      renderId,
      speech: [],
      keys: { timeline: `${folder}/timeline.json`, captions: `${folder}/captions.json`, mp4: `${folder}/output.mp4`, thumbnail: `${folder}/thumbnail.jpg`, qa: `${folder}/qa.json` },
      mp4Sha256: MP4,
      qa: {},
      metrics: { renderMs: 1, bundleMs: 1, bytes: 1, durationMs: 72_000, frames: 0 },
      cacheKeys: [],
      music: false,
    },
  });
  const prNote = (await notesOf(a, { type: "video_ready", projectId: new ObjectId(pr.projectId) }))[0];
  check("a video job that succeeds → video_ready 'Your video is ready' (same transaction as the video)", done && (await projectDoc(pr.projectId))?.state === "video_ready" && prNote?.title === JOB_NOTIFICATIONS.video_ready("").title);

  // ---------- B5 ----------
  const all = await getJson(a.cookie, "/api/v1/notifications?limit=50");
  const items = (all.json.items ?? []) as Json[];
  const types = new Set(items.map((n) => n.type));
  const expected = ["storyboard_ready", "storyboard_failed", "video_ready", "video_failed", "post_published", "post_failed", "approval_invalidated", "instagram_reconnect"];
  check("B5: every notification type appears in A's list", expected.every((t) => types.has(t)), [...types].join(","));
  const sorted = items.every((n, i) => i === 0 || n.createdAt <= items[i - 1]!.createdAt);
  check("B5: own items only, newest first, with the documented fields (+ icon, link)", all.status === 200 && sorted && items.every((n) => Object.keys(n).sort().join() === "createdAt,icon,id,link,message,postId,projectId,readAt,title,type") && (await notesOf(a)).length === items.length);
  const postedItem = items.find((n) => n.type === "post_published");
  check("B5: post_published links to the reel; job notifications link to their project; the reconnect one has no link", postedItem?.link === published?.permalink && postedItem?.icon === "posted" && items.find((n) => n.type === "video_ready")?.link === `/projects/${pr.projectId}` && items.find((n) => n.type === "instagram_reconnect")?.link === null);
  check("B5: unreadCount matches B1", all.json.unreadCount === (await getJson(a.cookie, "/api/v1/me")).json.unreadNotifications);
  const unreadOnly = await getJson(a.cookie, "/api/v1/notifications?unreadOnly=true&limit=50");
  check("B5 unreadOnly: only unread ones (the reconnect one is read now)", (unreadOnly.json.items as Json[]).every((n) => n.readAt === null) && !(unreadOnly.json.items as Json[]).some((n) => n.type === "instagram_reconnect"));
  const page1 = await getJson(a.cookie, "/api/v1/notifications?limit=2");
  const page2 = await getJson(a.cookie, `/api/v1/notifications?limit=2&cursor=${page1.json.nextCursor}`);
  check("B5 cursor: the next page continues without repeats", page1.json.items.length === 2 && !!page1.json.nextCursor && page2.json.items[0]?.id === items[2]?.id && page2.json.items[0]?.id !== page1.json.items[1]?.id);
  const badCursor = await getJson(a.cookie, "/api/v1/notifications?cursor=nope!");
  const otherFilter = await getJson(a.cookie, `/api/v1/notifications?unreadOnly=true&cursor=${page1.json.nextCursor}`);
  const signedOut = await getJson("", "/api/v1/notifications");
  check("B5: bad cursor → 400; a cursor for the other filter → 400; signed out → 401", badCursor.status === 400 && otherFilter.status === 400 && signedOut.status === 401, `${badCursor.status} ${otherFilter.status} ${signedOut.status}`);

  // ---------- B6 ----------
  await db.collection("notifications").insertOne({ ownerId: b.id, schemaVersion: 1, type: "video_ready", projectId: new ObjectId(otherProject.projectId), postId: null, title: "Your video is ready", message: "B's video.", readAt: null, createdAt: new Date() });
  const bNote = (await notesOf(b))[0]!;
  const target = items.find((n) => n.readAt === null)!;
  const one = await send(a.cookie, "POST", "/api/v1/notifications/mark-read", { ids: [target.id] });
  const repeat = await send(a.cookie, "POST", "/api/v1/notifications/mark-read", { ids: [target.id] });
  check("B6 ids: marks A's one notification read (updated 1); again → updated 0", one.status === 200 && one.json.updated === 1 && repeat.json.updated === 0 && (await db.collection("notifications").findOne({ _id: new ObjectId(target.id) }))?.readAt instanceof Date);
  const foreignIds = await send(a.cookie, "POST", "/api/v1/notifications/mark-read", { ids: [bNote._id.toHexString()] });
  check("B6: another user's id is not touched (updated 0, still unread)", foreignIds.status === 200 && foreignIds.json.updated === 0 && (await db.collection("notifications").findOne({ _id: bNote._id }))?.readAt === null);
  const bad = await Promise.all([
    send(a.cookie, "POST", "/api/v1/notifications/mark-read", {}),
    send(a.cookie, "POST", "/api/v1/notifications/mark-read", { ids: [target.id], all: true }),
    send(a.cookie, "POST", "/api/v1/notifications/mark-read", { ids: [] }),
    send(a.cookie, "POST", "/api/v1/notifications/mark-read", { all: false }),
  ]);
  check("B6: bad bodies (neither, both, empty ids, all:false) → 400", bad.every((r) => r.status === 400 && r.json.error?.code === "INVALID_INPUT"), bad.map((r) => r.status).join(","));
  const noOrigin = await fetch(`${base}/api/v1/notifications/mark-read`, { method: "POST", headers: { cookie: a.cookie, "content-type": "application/json" }, body: JSON.stringify({ all: true }) });
  check("B6 without the app's Origin → 403", noOrigin.status === 403, `${noOrigin.status}`);
  const unreadBefore = (await notesOf(a, { readAt: null })).length;
  const allRead = await send(a.cookie, "POST", "/api/v1/notifications/mark-read", { all: true });
  check(
    "B6 all: every unread one of A's (updated = how many), B's untouched; B1 and the bell then say 0",
    allRead.json.updated === unreadBefore && (await notesOf(a, { readAt: null })).length === 0 && (await db.collection("notifications").findOne({ _id: bNote._id }))?.readAt === null && (await getJson(a.cookie, "/api/v1/me")).json.unreadNotifications === 0 && !(await get(a.cookie, "/dashboard")).text.includes('aria-label="Notifications, '),
    `${allRead.json.updated}/${unreadBefore}`,
  );

  // ---------- no secrets saved ----------
  const saved = JSON.stringify([...(await db.collection("auditLogs").find({ actorId: { $in: [a.id, b.id] } }).toArray()), ...(await notesOf(a))]);
  check("nothing saved in audits or notifications holds a token", !saved.includes("e2e-long") && !saved.includes("e2e-short"));

  console.log(`\n${passes} passed, ${failures} failed`);
}

main()
  .catch((error: unknown) => {
    failures++;
    console.error(error);
  })
  .finally(async () => {
    await closeMongoClient();
    process.exitCode = failures > 0 ? 1 : 0;
  });
