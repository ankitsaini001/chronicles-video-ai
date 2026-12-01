import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  addInvite,
  closeMongoClient,
  ensureIndexes,
  getDb,
  hashRateLimitSubject,
  indexesForFeatures,
  OWNER_SCOPED_COLLECTIONS,
  readDbConfig,
  type InstagramConnectionDocument,
  type PostDocument,
  type ProjectDocument,
  type RenderDocument,
} from "@bytereel/db";
import { R2ArtifactStore, readR2Config, StorageKeys, UnsafeDeletePrefixError } from "@bytereel/storage";
import { ObjectId } from "mongodb";

/**
 * F33 end-to-end check over real HTTP ("Settings page") with the Instagram STAND-IN (E2E_FAKE_INSTAGRAM=1:
 * ZERO calls to Meta), the Gemini and ElevenLabs stand-ins (no AI calls at all here) and a PRIVATE Inngest
 * Dev Server on 8299 running the real `publish-post` and the daily job (`refresh-instagram-tokens`, shown
 * as "Daily maintenance"), started by its event `daily.maintenance.requested`.
 *
 * It proves: the Settings page and the top-bar link; B2 saves name and defaults (refuses a switched-off
 * language, a timezone, an empty name, no Origin, signed out) and the ① Idea screen then starts with them;
 * A5 change password (wrong current, too short, then success: the old password fails, the new one works,
 * ANOTHER session is logged out, this one stays signed in with its new cookie); B3 refused while a post is
 * being published (409, nothing changed), a wrong password (403), confirm not "DELETE" (400), no
 * Idempotency-Key (400), the 4th try in an hour (429); B3 success: 202 + cookie cleared, every session gone,
 * login refused (ACCOUNT_CLOSED), status deleting, the scheduled post cancelled with its job, the project
 * back to video_ready, a running job asked to stop, the Instagram connection document deleted, and a post
 * that slips through anyway (forced back to `scheduled` by the test) is NOT posted when it wakes
 * (user_not_active, nothing sent to the stand-in); the restore CLI (dry run changes nothing; --apply →
 * active, request cancelled, can log in); erase-account-now (dry run, apply; restore then refused); the
 * daily job erases the account: one anonymous deletionLog entry (written once, a second run adds none),
 * every owner-scoped collection, the Better Auth rows, the allowlist entry, the user's rate-limit counters
 * and the request are gone, providerUsage and auditLogs anonymized, and the files under the test user's
 * own R2 folder `users/<id>/` deleted, while another test user's data and file stay. The R2 prefix guard
 * refuses anything but exactly `users/<24 hex>/`.
 *
 * R2: the REAL dev bucket, but only files this run creates under two fresh test users' own folders
 * (deleted again at the end). No other prefix is ever listed or deleted.
 *
 * TEMP FILES: never in /tmp. First, from the repo root: mkdir -p runs/.tmp && export TMPDIR="$PWD/runs/.tmp"
 * SAFETY: only the separate test database `bytereel_test`, ports 3230–3249 and a private Inngest on 8299.
 *   1. in apps/web:  npx next build
 *   2. (in runs/f33-work/inngest) npx --yes inngest-cli@1.49.0 dev --no-discovery -u http://localhost:3239/api/inngest --port 8299 \
 *        --connect-gateway-port 8298 --connect-gateway-grpc-port 50062 --connect-executor-grpc-port 50063
 *   3. in apps/web:  MONGODB_DB=bytereel_test BETTER_AUTH_URL=http://localhost:3239 E2E_FAKE_INSTAGRAM=1 E2E_FAKE_GEMINI=1 \
 *        E2E_FAKE_ELEVENLABS=1 INNGEST_DEV=http://localhost:8299 TOKEN_ENCRYPTION_KEYS='{"1":"<openssl rand -base64 32>"}' \
 *        TOKEN_ENCRYPTION_ACTIVE_VERSION=1 REMOTION_SERVE_PORT=3243 npx next start -p 3239
 *   4. MONGODB_DB=bytereel_test E2E_BASE_URL=http://localhost:3239 npx tsx tools/e2e/f33-settings.ts
 *   5. stop the server and Inngest (by their pids) and drop the bytereel_test database afterwards.
 * Passwords are never printed.
 */

const TEST_DB = "bytereel_test";
const INNGEST = "http://localhost:8299";
const DAY = 86_400_000;
process.loadEnvFile(".env");
const base = process.env.E2E_BASE_URL ?? "";
if (!/^http:\/\/localhost:32[34]\d$/.test(base)) throw new Error("Set E2E_BASE_URL to http://localhost:3230–3249 (never port 3000).");
const settings = readDbConfig(process.env);
if (!settings.ok) throw new Error(settings.problems.join(" "));
if (settings.config.dbName !== TEST_DB) throw new Error(`Refusing to run: MONGODB_DB must be ${TEST_DB}.`);
const db = getDb(settings.config);
const r2 = readR2Config(process.env);
if (!r2.ok) throw new Error("R2 is not set up in .env (needed for the erase check).");
const files = R2ArtifactStore.fromConfig(r2.config);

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
const key = () => `f33-${randomBytes(12).toString("hex")}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(cookie: string, path: string): Promise<{ status: number; location: string; text: string }> {
  const r = await fetch(path.startsWith("http") ? path : `${base}${path}`, { headers: { cookie }, redirect: "manual" });
  return { status: r.status, location: r.headers.get("location") ?? "", text: unescapeHtml(await r.text()) };
}
async function send(cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json; setCookie: string[] }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { cookie, origin: base, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    redirect: "manual",
  });
  const text = await r.text();
  let json: Json = {};
  try {
    json = JSON.parse(text) as Json;
  } catch {
    json = {};
  }
  return { status: r.status, json, setCookie: r.headers.getSetCookie() };
}
const me = async (cookie: string) => {
  const r = await fetch(`${base}/api/v1/me`, { headers: { cookie } });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as Json };
};

/** TEST DATABASE ONLY: the shared IP counters of sign-up / log in (all test requests share one "IP"). */
const clearIpLimits = () => db.collection<{ _id: string }>("rateLimits").deleteMany({ _id: { $regex: "^(signup-ip|signin-ip):" } });

type Tester = { cookie: string; id: ObjectId; label: string; email: string; password: string };

async function signUp(label: string): Promise<Tester> {
  await clearIpLimits();
  const email = `f33-e2e-${label}-${tag}@example.com`;
  const password = `E2e-${randomBytes(9).toString("base64url")}`;
  await addInvite(db, email, { note: "F33 e2e test (bytereel_test)" });
  const r = await fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ name: `F33 Tester ${label}`, email, password }) });
  check(`test account ${label} created`, r.status === 200, `status ${r.status}`);
  const user = await db.collection("user").findOne({ email });
  return { cookie: cookieOf(r), id: user!._id as ObjectId, label, email, password };
}

async function logIn(email: string, password: string): Promise<{ status: number; code: string; cookie: string }> {
  await clearIpLimits();
  const r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email, password }) });
  const body = (await r.json().catch(() => ({}))) as { code?: string };
  return { status: r.status, code: body.code ?? "", cookie: cookieOf(r) };
}

type Seeded = { projectId: string; renderId: string; planVersionId: ObjectId };
const MP4 = `sha256:${"d".repeat(64)}`;
const PLAN_HASH = `sha256:${"1".repeat(64)}`;

/** One project with a storyboard version and one ready video. */
async function seedProject(ownerId: ObjectId, title: string): Promise<Seeded> {
  const now = new Date();
  const projectId = new ObjectId();
  const renderId = new ObjectId();
  const planVersionId = new ObjectId();
  await db.collection<ProjectDocument>("projects").insertOne({
    _id: projectId,
    ownerId,
    schemaVersion: 1,
    title,
    language: "en",
    voiceGender: "female",
    input: { type: "topic", text: "How rainbows form", brainstormChoice: null },
    state: "video_ready",
    currentPlanVersionId: planVersionId,
    approvedPlanVersionId: planVersionId,
    currentRenderId: renderId,
    activeJobId: null,
    stateVersion: 5,
    planRequestCount: 1,
    lastError: null,
    createdAt: new Date(now.getTime() - 60_000),
    updatedAt: new Date(now.getTime() - 60_000),
    archivedAt: null,
  });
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

/** One small document in every other owner-scoped collection, plus spend rows and a reset link (for the erase). */
async function seedSideRecords(ownerId: ObjectId, p: Seeded): Promise<void> {
  const projectId = new ObjectId(p.projectId);
  const now = new Date();
  await db.collection("revisions").insertOne({ ownerId, projectId, schemaVersion: 1, message: "make it shorter", createdAt: now });
  await db.collection("storyboardApprovals").insertOne({ ownerId, projectId, planVersionId: p.planVersionId, schemaVersion: 1, approvedAt: now });
  await db.collection("speechArtifacts").insertOne({ ownerId, schemaVersion: 1, cacheKey: `sha256:${randomBytes(32).toString("hex")}`, status: "ready", createdAt: now });
  await db.collection("captionOverrides").insertOne({ ownerId, projectId, schemaVersion: 1, createdAt: now });
  await db.collection("publishAttempts").insertOne({ ownerId, postId: new ObjectId(), schemaVersion: 1, step: "poll", at: now });
  await db.collection("usageCounters").insertOne({ ownerId, kind: "videos", period: `day:${tag}`, count: 1, expiresAt: new Date(Date.now() + DAY) });
  await db.collection("providerUsage").insertMany([
    { ownerId, projectId, jobId: new ObjectId(), schemaVersion: 1, provider: "gemini", operation: "plan", model: "e2e", estCostInr: 90, status: "final", at: now },
    { ownerId, projectId, jobId: new ObjectId(), schemaVersion: 1, provider: "elevenlabs", operation: "tts", model: "e2e", estCostInr: 60, status: "final", at: now },
  ]);
  await db.collection("verification").insertOne({ identifier: `reset-password:e2e-${randomBytes(8).toString("hex")}`, value: ownerId.toHexString(), expiresAt: new Date(Date.now() + 3_600_000), createdAt: now, updatedAt: now });
}

/** Three small files in the test user's own R2 folder (keys built by StorageKeys from ids). */
async function seedFiles(ownerId: ObjectId, p: Seeded): Promise<string[]> {
  const ref = { ownerId: ownerId.toHexString(), projectId: p.projectId, renderId: p.renderId };
  const keys = [StorageKeys.renderQa(ref), StorageKeys.renderTimeline(ref), StorageKeys.speechAlignment(ownerId.toHexString(), `sha256:${randomBytes(32).toString("hex")}`)];
  for (const k of keys) await files.put(k, JSON.stringify({ e2e: "f33", tag }));
  return keys;
}
const filesLeft = async (keys: string[]) => (await Promise.all(keys.map((k) => files.head(k as never)))).filter((x) => x !== null).length;

/** The value of the checked voiceGender radio on the ① Idea page. */
function checkedVoice(html: string): string | null {
  const inputs = [...html.matchAll(/<input[^>]*name="voiceGender"[^>]*>/g)].map((m) => m[0]).filter((tag) => /\schecked(=""|\s|\/|>)/.test(tag));
  return inputs.length === 1 ? (/value="([a-z]+)"/.exec(inputs[0]!)?.[1] ?? null) : null;
}

const projects = () => db.collection<ProjectDocument>("projects");
const posts = () => db.collection<PostDocument>("posts");
const connections = () => db.collection<InstagramConnectionDocument>("instagramConnections");
const fakeIg = () => db.collection<{ _id: string; kind?: string; caption?: string }>("e2eFakeInstagram");
const projectDoc = (id: string) => projects().findOne({ _id: new ObjectId(id) });
const postDoc = (id: string) => posts().findOne({ _id: new ObjectId(id) });
const connectionOf = (t: Tester) => connections().findOne({ ownerId: t.id });
const userOf = (t: Tester) => db.collection("user").findOne({ _id: t.id });
const sessionsOf = (t: Tester) => db.collection("session").countDocuments({ userId: t.id });

async function connectAs(t: Tester, returnTo: string, account: string): Promise<string> {
  const start = await get(t.cookie, `/api/v1/instagram/connect?returnTo=${encodeURIComponent(returnTo)}`);
  const state = start.location ? (new URL(start.location, base).searchParams.get("state") ?? "") : "";
  const done = await get(t.cookie, `/api/v1/instagram/callback?${new URLSearchParams({ code: `e2e.creator.${account}`, state }).toString()}`);
  return done.location;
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

/** TEST-ONLY time shift (as in F31/F32): the post's time moves to a few seconds from now and its job is handed to Inngest again. */
async function wakeSoon(postId: string): Promise<void> {
  const post = await postDoc(postId);
  if (!post?.jobId) return;
  await posts().updateOne({ _id: post._id }, { $set: { scheduledAt: new Date(Date.now() + 3000) } });
  const job = await db.collection("jobs").findOne({ _id: post.jobId });
  await fetch(`${INNGEST}/e/f33-e2e`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "post.publish.requested",
      id: `f33-shift-${randomBytes(8).toString("hex")}`,
      data: { jobId: post.jobId.toHexString(), projectId: post.projectId.toHexString(), ownerId: post.ownerId.toHexString(), attempt: job?.attempt ?? 1, postId },
    }),
  });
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

/** The daily job, started by its F33 event on the private Inngest; waits until its run is done. */
async function runDailyMaintenance(): Promise<string> {
  const r = await fetch(`${INNGEST}/e/f33-e2e`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "daily.maintenance.requested", id: `f33-daily-${randomBytes(8).toString("hex")}`, data: {} }) });
  const eventId = ((await r.json().catch(() => ({}))) as { ids?: string[] }).ids?.[0] ?? null;
  if (!eventId) return "no event";
  const until = Date.now() + 120_000;
  while (Date.now() < until) {
    const runs = await fetch(`${INNGEST}/v1/events/${eventId}/runs`).catch(() => null);
    const json = runs ? ((await runs.json().catch(() => ({}))) as { data?: { status?: string }[] }) : {};
    const list = (json.data ?? []).map((x) => String(x.status ?? ""));
    if (list.length > 0 && list.every((s) => /completed|failed|cancelled/i.test(s))) return list.join(",");
    await sleep(1000);
  }
  return "timeout";
}

/** `npm run db -- <args>` on the TEST database (a separate process). */
function cli(args: string[], extraEnv: Record<string, string> = {}): { code: number; out: string } {
  try {
    // INNGEST_DEV is ALWAYS the private test Inngest (8299) or unset: the CLI never talks to the founder's 8288.
    const out = execFileSync("npx", ["tsx", "tools/cli/db.ts", ...args], { encoding: "utf8", env: { ...process.env, INNGEST_DEV: "", ...extraEnv, MONGODB_DB: TEST_DB } });
    return { code: 0, out };
  } catch (error) {
    const e = error as { status?: number; stdout?: string };
    return { code: e.status ?? 1, out: e.stdout ?? "" };
  }
}

async function main(): Promise<void> {
  await ensureIndexes(db, indexesForFeatures(["F07", "F08", "F12", "F15", "F23", "F28", "F30", "F32"]));

  const a = await signUp("a");
  const b = await signUp("b");
  const d = await signUp("d");

  // ---------- the page ----------
  const page = await get(a.cookie, "/settings");
  check(
    "Settings page: the five cards, India time read-only, 'Hindi and Hinglish are coming soon.', the delete wording",
    page.status === 200 &&
      ["Instagram", "Your defaults", "Today's usage", "Password", "Delete account", "India time (IST)", "Hindi and Hinglish are coming soon.", "Save changes", "Change password", "fully erased after 30 days"].every((t) => page.text.includes(t)) &&
      !page.text.includes(">Hindi<"),
    String(page.status),
  );
  check("top bar: Settings is a link, marked as the current page on /settings", page.text.includes('href="/settings"') && /aria-current="page"[^>]*href="\/settings"|href="\/settings"[^>]*aria-current="page"/.test(page.text));
  const signedOutPage = await get("", "/settings");
  check("signed out → /settings goes to /login", signedOutPage.status >= 300 && signedOutPage.status < 400 && signedOutPage.location.includes("/login"), `${signedOutPage.status} ${signedOutPage.location}`);
  check("Instagram card: not connected → Connect Instagram (returnTo=settings)", page.text.includes("/api/v1/instagram/connect?returnTo=settings"));

  // ---------- B2 ----------
  const saved = await send(a.cookie, "PATCH", "/api/v1/me", { name: "  Asha Rao  ", defaultLanguage: "en", defaultVoiceGender: "male" });
  const userA = await userOf(a);
  check("B2 saves name (trimmed) and voice; answers the new Me", saved.status === 200 && saved.json.name === "Asha Rao" && saved.json.defaultVoiceGender === "male" && saved.json.usage?.videosToday?.limit === 3 && userA?.name === "Asha Rao" && userA?.defaultVoiceGender === "male", `${saved.status}`);
  const idea = await get(a.cookie, "/projects/new");
  check("the ① Idea screen starts with the saved voice (Male chosen) and the header shows the new name", checkedVoice(idea.text) === "male" && idea.text.includes("Asha Rao"));
  const bad = await Promise.all([
    send(a.cookie, "PATCH", "/api/v1/me", {}),
    send(a.cookie, "PATCH", "/api/v1/me", { timezone: "Asia/Kolkata" }),
    send(a.cookie, "PATCH", "/api/v1/me", { name: "   " }),
    send(a.cookie, "PATCH", "/api/v1/me", { name: "x".repeat(81) }),
    send(a.cookie, "PATCH", "/api/v1/me", { role: "admin" }),
  ]);
  check("B2: empty body, timezone, blank or 81-char name, role → 400 INVALID_INPUT", bad.every((r) => r.status === 400 && r.json.error?.code === "INVALID_INPUT"), bad.map((r) => r.status).join(","));
  const hindi = await send(a.cookie, "PATCH", "/api/v1/me", { defaultLanguage: "hi" });
  check("B2: Hindi (switched off) → 422 LANGUAGE_UNAVAILABLE, nothing saved", hindi.status === 422 && hindi.json.error?.code === "LANGUAGE_UNAVAILABLE" && (await userOf(a))?.defaultLanguage === "en");
  const noOrigin = await fetch(`${base}/api/v1/me`, { method: "PATCH", headers: { cookie: a.cookie, "content-type": "application/json" }, body: JSON.stringify({ name: "X" }) });
  const signedOut = await send("", "PATCH", "/api/v1/me", { name: "X" });
  check("B2: no Origin → 403; signed out → 401", noOrigin.status === 403 && signedOut.status === 401, `${noOrigin.status} ${signedOut.status}`);

  // ---------- A5 change password ----------
  const other = await logIn(a.email, a.password);
  check("A logs in on a second browser", other.status === 200 && (await me(other.cookie)).status === 200);
  const newPassword = `E2e-new-${randomBytes(9).toString("base64url")}`;
  const wrong = await send(a.cookie, "POST", "/api/auth/change-password", { currentPassword: `${a.password}x`, newPassword });
  const short = await send(a.cookie, "POST", "/api/auth/change-password", { currentPassword: a.password, newPassword: "short" });
  check("A5: wrong current password → 400 'Your current password is incorrect.'; too short → 400", wrong.status === 400 && wrong.json.code === "INVALID_PASSWORD" && wrong.json.message === "Your current password is incorrect." && short.status === 400 && short.json.code === "PASSWORD_TOO_SHORT");
  const changed = await send(a.cookie, "POST", "/api/auth/change-password", { currentPassword: a.password, newPassword, revokeOtherSessions: false });
  const newCookie = changed.setCookie.map((c) => c.split(";")[0] ?? "").find((c) => c.includes("session_token=") && !c.endsWith("=")) ?? "";
  check("A5: success → 200 with a new session cookie for this browser", changed.status === 200 && newCookie !== "", `${changed.status}`);
  check("A5: this browser stays signed in (new cookie works)", (await me(newCookie)).status === 200);
  check("A5: the OTHER browser is logged out (revokeOtherSessions forced true even when false was sent)", (await me(other.cookie)).status === 401 && (await sessionsOf(a)) === 1);
  const oldLogin = await logIn(a.email, a.password);
  const newLogin = await logIn(a.email, newPassword);
  check("A5: the old password fails (401), the new one works", oldLogin.status === 401 && newLogin.status === 200, `${oldLogin.status} ${newLogin.status}`);
  a.password = newPassword;
  a.cookie = newCookie;

  // ---------- B3 refusals (user D) ----------
  const pd = await seedProject(d.id, "D's video / F33 e2e");
  const flying = new ObjectId();
  await posts().insertOne({ _id: flying, ownerId: d.id, projectId: new ObjectId(pd.projectId), state: "publishing", publishKey: `f33-e2e-flying-${tag}`, createdAt: new Date(), updatedAt: new Date() } as unknown as PostDocument);
  const del = (t: Tester, body: unknown, withKey = true) => send(t.cookie, "DELETE", "/api/v1/me", body, withKey ? { "idempotency-key": key() } : {});
  const dWrong = await del(d, { password: `${d.password}x`, confirm: "DELETE" });
  check("B3 wrong password → 403 FORBIDDEN wrong_password, nothing changed", dWrong.status === 403 && dWrong.json.error?.details?.reason === "wrong_password" && (await userOf(d))?.status === "active");
  const dConfirm = await del(d, { password: d.password, confirm: "delete" });
  check("B3 confirm not exactly DELETE → 400 INVALID_INPUT", dConfirm.status === 400 && dConfirm.json.error?.code === "INVALID_INPUT");
  const dBusy = await del(d, { password: d.password, confirm: "DELETE" });
  check(
    "B3 while a post is publishing → 409 INVALID_STATE with the plain message; still active, still logged in, no request",
    dBusy.status === 409 &&
      dBusy.json.error?.code === "INVALID_STATE" &&
      dBusy.json.error?.message === "A post is being published to Instagram right now. Please try again in a few minutes." &&
      (await userOf(d))?.status === "active" &&
      (await me(d.cookie)).status === 200 &&
      (await db.collection("deletionRequests").countDocuments({ ownerId: d.id })) === 0,
    `${dBusy.status}`,
  );
  const dLimited = await del(d, { password: d.password, confirm: "DELETE" });
  check("B3: the 4th try within an hour → 429", dLimited.status === 429, `${dLimited.status}`);
  const aNoKey = await del(a, { password: a.password, confirm: "DELETE" }, false);
  check("B3 without an Idempotency-Key → 400", aNoKey.status === 400);

  // ---------- B3 success (user A) ----------
  const pa = await seedProject(a.id, "How rainbows form / F33 e2e");
  check("A connects Instagram (stand-in) from Settings → back on /settings", (await connectAs(a, "settings", `a${tag}`)).startsWith("/settings?instagram=connected"));
  const connectedPage = await get(a.cookie, "/settings");
  check("Settings shows @username, Connected and Disconnect", connectedPage.text.includes(`@e2e_a${tag}`) && connectedPage.text.includes("Connected") && connectedPage.text.includes("Disconnect"));
  const caption = `F33 scheduled ${tag}`;
  const sched = await schedule(a, pa, caption);
  check("A schedules a post (H2)", (sched.status === 201 || sched.status === 202) && sched.postId !== "", `${sched.status}`);
  const scheduledPost = (await postDoc(sched.postId))!;
  const runningJob = new ObjectId();
  await db.collection("jobs").insertOne({ _id: runningJob, ownerId: a.id, projectId: new ObjectId(pa.projectId), type: "plan", state: "running", cancelRequestedAt: null, idempotencyKey: `f33-e2e-${tag}`, attempt: 1, createdAt: new Date(), updatedAt: new Date() });
  await seedSideRecords(a.id, pa);
  const aFiles = await seedFiles(a.id, pa);
  const pb = await seedProject(b.id, "B's video / F33 e2e");
  await seedSideRecords(b.id, pb);
  const bFiles = await seedFiles(b.id, pb);
  check("R2: 3 test files in A's folder and 3 in B's", (await filesLeft(aFiles)) === 3 && (await filesLeft(bFiles)) === 3);

  const idemKey = key();
  const deleted = await send(a.cookie, "DELETE", "/api/v1/me", { password: a.password, confirm: "DELETE" }, { "idempotency-key": idemKey });
  const eraseAfter = new Date(deleted.json.eraseAfter ?? 0).getTime();
  check(
    "B3 → 202 { deletionRequestId, status pending, requestedAt, eraseAfter ≈ +30 days }",
    deleted.status === 202 && /^[0-9a-f]{24}$/.test(deleted.json.deletionRequestId ?? "") && deleted.json.status === "pending" && Math.abs(eraseAfter - (Date.now() + 30 * DAY)) < 5 * 60_000,
    `${deleted.status} ${JSON.stringify(deleted.json).slice(0, 160)}`,
  );
  check("B3: the session cookie is cleared (Max-Age=0)", deleted.setCookie.some((c) => /session_token=;/.test(c) && /Max-Age=0/i.test(c)));
  check("B3: every session deleted; the old cookie → 401", (await sessionsOf(a)) === 0 && (await me(a.cookie)).status === 401);
  check("B3: status deleting", (await userOf(a))?.status === "deleting");
  const afterPost = (await postDoc(sched.postId))!;
  const afterJob = await db.collection("jobs").findOne({ _id: scheduledPost.jobId! });
  check("B3: the scheduled post → cancelled and its waiting job → cancelled; the project back to video_ready", afterPost.state === "cancelled" && afterJob?.state === "cancelled" && (await projectDoc(pa.projectId))?.state === "video_ready", `${afterPost.state} ${afterJob?.state} ${(await projectDoc(pa.projectId))?.state}`);
  check("B3: a running job is asked to stop (cancelRequestedAt)", (await db.collection("jobs").findOne({ _id: runningJob }))?.cancelRequestedAt instanceof Date);
  check("B3: the Instagram connection document (with its token) is deleted", (await connectionOf(a)) === null);
  const request = await db.collection("deletionRequests").findOne({ ownerId: a.id });
  check("B3: deletionRequests { kind account, pending, eraseAfter }", request?.kind === "account" && request?.status === "pending" && request?.eraseAfter instanceof Date);
  check("B3: no password (or its hash) saved with the Idempotency-Key", !JSON.stringify(await db.collection("idempotencyKeys").find({ ownerId: a.id }).toArray()).includes(a.password));
  const closedLogin = await logIn(a.email, a.password);
  check("login refused with ACCOUNT_CLOSED ('This account was closed…')", closedLogin.status === 403 && closedLogin.code === "ACCOUNT_CLOSED" && closedLogin.cookie === "", `${closedLogin.status} ${closedLogin.code}`);
  const closedPage = await get("", "/login?closed=1");
  check("the log in page with ?closed=1 says 'Your account is closed.'", closedPage.text.includes("Your account is closed."));

  // A post that slips through anyway (forced back to `scheduled` by the TEST) must not publish: user_not_active.
  await posts().updateOne({ _id: afterPost._id }, { $set: { state: "scheduled" } });
  await db.collection("jobs").updateOne({ _id: scheduledPost.jobId! }, { $set: { state: "queued", cancelRequestedAt: null, finishedAt: null } });
  await wakeSoon(sched.postId);
  const woke = await waitFor(() => postDoc(sched.postId), (p) => p !== null && p.state !== "scheduled" && p.state !== "publishing", 90_000);
  const wokeJob = await db.collection("jobs").findOne({ _id: scheduledPost.jobId! });
  check(
    "at its time the post is NOT published (re-check: user not active), nothing sent to Instagram",
    woke !== null && woke.state !== "published" && (await fakeIg().countDocuments({ kind: { $in: ["container", "media"] }, caption: caption.trim() })) === 0,
    `${woke?.state} ${wokeJob?.state} ${JSON.stringify(wokeJob?.lastError ?? woke?.lastError ?? null).slice(0, 120)}`,
  );
  check("…and the job ended with the approval re-check (not left waiting)", wokeJob?.state !== "queued" && wokeJob?.state !== "running", `${wokeJob?.state}`);
  await posts().updateOne({ _id: afterPost._id }, { $set: { state: "cancelled" } });

  // ---------- restore CLI ----------
  const dry = cli(["restore-account", a.email]);
  check("restore-account (dry run): prints the plan, changes nothing", dry.code === 0 && dry.out.includes("bytereel_test") && dry.out.includes("Nothing changed") && (await userOf(a))?.status === "deleting");
  const restored = cli(["restore-account", a.email, "--apply"]);
  const cancelledRequest = await db.collection("deletionRequests").findOne({ _id: request!._id });
  check("restore-account --apply: active again, request cancelled, audit via ops_cli", restored.code === 0 && (await userOf(a))?.status === "active" && cancelledRequest?.status === "cancelled" && (await db.collection("auditLogs").countDocuments({ action: "account.restored", "subject.id": a.id, "data.via": "ops_cli" })) === 1, restored.out.split("\n").pop());
  const back = await logIn(a.email, a.password);
  check("after the restore A can log in; the cancelled post stays cancelled; Instagram must be connected again", back.status === 200 && (await postDoc(sched.postId))?.state === "cancelled" && (await connectionOf(a)) === null);
  a.cookie = back.cookie;
  check("restore-account again → refused (no pending deletion)", cli(["restore-account", a.email]).code === 1);

  // ---------- delete again, erase now, the daily job ----------
  const again = await del(a, { password: a.password, confirm: "DELETE" });
  check("A deletes the account again → 202", again.status === 202, `${again.status}`);
  const eraseDry = cli(["erase-account-now", a.email]);
  const pending = await db.collection("deletionRequests").findOne({ ownerId: a.id, status: "pending" });
  check("erase-account-now (dry run): changes nothing", eraseDry.code === 0 && eraseDry.out.includes("Nothing changed") && (pending?.eraseAfter as Date).getTime() > Date.now() + 29 * DAY);
  const eraseApply = cli(["erase-account-now", a.email, "--apply"]);
  check("erase-account-now --apply: eraseAfter is now", eraseApply.code === 0 && ((await db.collection("deletionRequests").findOne({ _id: pending!._id }))?.eraseAfter as Date).getTime() <= Date.now());
  check("restore-account after that → refused (past eraseAfter), nothing changed", cli(["restore-account", a.email, "--apply"]).code === 1 && (await userOf(a))?.status === "deleting");

  const providerRowsBefore = await db.collection("providerUsage").countDocuments({ ownerId: a.id });
  const aHashes = [hashRateLimitSubject(a.id.toHexString()), hashRateLimitSubject(a.email)];
  const aLimits = () => db.collection<{ _id: string }>("rateLimits").countDocuments({ _id: { $regex: `:sha256:(${aHashes.join("|")}):` } });
  check("before the erase: A has rate-limit counters (user id and email) and spend rows", (await aLimits()) > 0 && providerRowsBefore === 2);
  const auditA = await db.collection("auditLogs").countDocuments({ $or: [{ actorId: a.id }, { "subject.id": a.id }] });
  const logsBefore = await db.collection("deletionLog").countDocuments();

  const run = await runDailyMaintenance();
  check("the daily job (event daily.maintenance.requested) completes", /completed/i.test(run), run);
  const logs = await db.collection("deletionLog").find().toArray();
  const entry = logs[logs.length - 1] as Record<string, any> | undefined;
  check(
    "ONE anonymous deletionLog entry: acct_ id, months only, counts, languages, cost range, no personal data",
    logs.length === logsBefore + 1 &&
      /^acct_[a-z2-9]{8}$/.test(String(entry?._id)) &&
      /^\d{4}-\d{2}$/.test(entry?.signedUpMonth) &&
      /^\d{4}-\d{2}$/.test(entry?.deletionRequestedMonth) &&
      /^\d{4}-\d{2}$/.test(entry?.erasedMonth) &&
      entry?.reason === "user_request" &&
      entry?.projectsCount === 1 &&
      entry?.videosCount === 1 &&
      entry?.postsPublishedCount === 0 &&
      JSON.stringify(entry?.languagesUsed) === '["en"]' &&
      entry?.aiCostRange === "₹100-200" &&
      entry?.schemaVersion === 1 &&
      !JSON.stringify(entry).includes(a.email) &&
      !JSON.stringify(entry).includes(a.id.toHexString()) &&
      !JSON.stringify(entry).includes("Asha"),
    JSON.stringify(entry),
  );
  const leftovers: string[] = [];
  for (const name of OWNER_SCOPED_COLLECTIONS) if ((await db.collection(name).countDocuments({ ownerId: a.id })) > 0) leftovers.push(name);
  check("every owner-scoped collection is empty for A", leftovers.length === 0, leftovers.join(","));
  check(
    "the Better Auth rows (user, account, session, verification), the allowlist entry and the request are gone",
    (await userOf(a)) === null &&
      (await db.collection("account").countDocuments({ userId: a.id })) === 0 &&
      (await sessionsOf(a)) === 0 &&
      (await db.collection("verification").countDocuments({ value: a.id.toHexString() })) === 0 &&
      (await db.collection("allowlist").countDocuments({ email: a.email })) === 0 &&
      (await db.collection("deletionRequests").countDocuments({ ownerId: a.id })) === 0 &&
      (await db.collection("deletionRequests").countDocuments({ _id: pending!._id })) === 0,
  );
  check("A's rate-limit counters (user id and email) are gone", (await aLimits()) === 0);
  check(
    "providerUsage anonymized, not deleted (cost kept, no owner/project/job)",
    (await db.collection("providerUsage").countDocuments({ ownerId: a.id })) === 0 && (await db.collection("providerUsage").countDocuments({ anonymized: true, projectId: { $exists: false }, jobId: { $exists: false }, estCostInr: { $in: [90, 60] } })) >= 2,
  );
  check(
    "auditLogs anonymized (entries kept, none points to A, no data left on them)",
    auditA > 0 && (await db.collection("auditLogs").countDocuments({ $or: [{ actorId: a.id }, { "subject.id": a.id }, { "data.projectId": new ObjectId(pa.projectId) }] })) === 0 && (await db.collection("auditLogs").countDocuments({ anonymized: true })) >= auditA,
  );
  check("R2: A's 3 files are deleted", (await filesLeft(aFiles)) === 0);
  check(
    "B is untouched: account, project, allowlist, spend rows and B's 3 R2 files stay",
    (await userOf(b)) !== null && (await projectDoc(pb.projectId)) !== null && (await db.collection("allowlist").countDocuments({ email: b.email })) === 1 && (await db.collection("providerUsage").countDocuments({ ownerId: b.id })) === 2 && (await filesLeft(bFiles)) === 3,
  );
  const second = await runDailyMaintenance();
  check("the daily job again: completes, no second deletionLog entry", /completed/i.test(second) && (await db.collection("deletionLog").countDocuments()) === logsBefore + 1, second);

  // ---------- ops: npm run db -- delete-account (a user who emailed in) ----------
  const e = await signUp("e");
  const pe = await seedProject(e.id, "E's video / F33 e2e");
  check("E connects Instagram and schedules a post", (await connectAs(e, "settings", `e${tag}`)).startsWith("/settings?instagram=connected") && (await schedule(e, pe, `F33 ops ${tag}`)).status === 202);
  const ePost = (await posts().findOne({ ownerId: e.id }))!;
  const opsDry = cli(["delete-account", e.email]);
  check("delete-account (dry run): plan printed (1 open post), nothing changed", opsDry.code === 0 && opsDry.out.includes("1 open post") && opsDry.out.includes("Nothing changed") && (await userOf(e))?.status === "active");
  const opsBusy = cli(["delete-account", d.email, "--apply"]);
  check("delete-account while a post is being published (D) → refused, D still active", opsBusy.code === 1 && opsBusy.out.includes("being published") && (await userOf(d))?.status === "active");
  const opsApply = cli(["delete-account", e.email, "--apply"], { INNGEST_DEV: INNGEST });
  check(
    "delete-account --apply: exactly B3's effects (deleting, sessions gone, post + job cancelled, Instagram deleted, pending request, audit via ops_cli)",
    opsApply.code === 0 &&
      (await userOf(e))?.status === "deleting" &&
      (await sessionsOf(e)) === 0 &&
      (await me(e.cookie)).status === 401 &&
      (await postDoc(ePost._id.toHexString()))?.state === "cancelled" &&
      (await db.collection("jobs").findOne({ _id: ePost.jobId! }))?.state === "cancelled" &&
      (await connectionOf(e)) === null &&
      (await db.collection("deletionRequests").countDocuments({ ownerId: e.id, status: "pending" })) === 1 &&
      (await db.collection("auditLogs").countDocuments({ action: "account.deletion_requested", "data.ownerId": e.id, "data.via": "ops_cli", actorId: null })) === 1,
    opsApply.out.split("\n").slice(-2).join(" | "),
  );
  check("delete-account again → refused (not active)", cli(["delete-account", e.email, "--apply"]).code === 1);

  // ---------- races on real MongoDB (code review NICE 8) ----------
  const reels = (caption: string) => fakeIg().countDocuments({ kind: "media", caption: caption.trim() });
  const settle = (postId: string) => waitFor(() => postDoc(postId), (p) => p === null || !["publishing", "outcome_unknown", "scheduled"].includes(p.state), 120_000);

  const r1 = await signUp("r1");
  const [x, y] = await Promise.all([del(r1, { password: r1.password, confirm: "DELETE" }), del(r1, { password: r1.password, confirm: "DELETE" })]);
  const statuses = [x.status, y.status].sort();
  check(
    "race B3 vs B3: exactly one 202; the other 409 (not active) or 401 (its session already gone); one deletion request",
    statuses[0] === 202 && [401, 409].includes(statuses[1]!) && (await db.collection("deletionRequests").countDocuments({ ownerId: r1.id })) === 1,
    statuses.join(","),
  );

  const r2 = await signUp("r2");
  const pr2 = await seedProject(r2.id, "R2's video / F33 e2e");
  await connectAs(r2, "settings", `r2${tag}`);
  const nowCaption = `F33 race now ${tag}`;
  const nowBody = { mode: "now", renderId: pr2.renderId, mp4Sha256: MP4, connectionId: (await connectionOf(r2))!._id.toHexString(), caption: nowCaption, expectedStateVersion: (await projectDoc(pr2.projectId))!.stateVersion };
  const [h2, b3] = await Promise.all([send(r2.cookie, "POST", `/api/v1/projects/${pr2.projectId}/posts`, nowBody, { "idempotency-key": key() }), del(r2, { password: r2.password, confirm: "DELETE" })]);
  const r2Post = await posts().findOne({ ownerId: r2.id });
  const r2Settled = r2Post ? await settle(r2Post._id.toHexString()) : null;
  const r2Status = (await userOf(r2))?.status;
  const r2Reels = await reels(nowCaption);
  check(
    "race B3 vs H2 Publish now: when the delete wins NO post is created (H2 refused: 409 not_active or 401) and no reel; else B3 409 and the account stays active",
    (b3.status === 202 && r2Status === "deleting" && r2Post === null && r2Reels === 0 && [401, 409].includes(h2.status)) || (b3.status === 409 && r2Status === "active"),
    `H2 ${h2.status}, B3 ${b3.status}, user ${r2Status}, post ${r2Settled?.state ?? "none"}, reels ${r2Reels}`,
  );

  const r3 = await signUp("r3");
  const pr3 = await seedProject(r3.id, "R3's video / F33 e2e");
  await connectAs(r3, "settings", `r3${tag}`);
  const wakeCaption = `F33 race wake ${tag}`;
  const r3Sched = await schedule(r3, pr3, wakeCaption);
  await wakeSoon(r3Sched.postId);
  await sleep(2500);
  const b3Wake = await del(r3, { password: r3.password, confirm: "DELETE" });
  const r3After = await settle(r3Sched.postId);
  const r3Status = (await userOf(r3))?.status;
  const r3Reels = await reels(wakeCaption);
  check(
    "race B3 vs a scheduled post's wake: never a reel for a deleted account (B3 202 → not published, 0 reels; or B3 409 while publishing → still active)",
    (b3Wake.status === 202 && r3Status === "deleting" && r3After?.state !== "published" && r3Reels === 0) || (b3Wake.status === 409 && r3Status === "active"),
    `B3 ${b3Wake.status}, user ${r3Status}, post ${r3After?.state}, reels ${r3Reels}`,
  );

  // ---------- the R2 prefix guard ----------
  const refused: string[] = [];
  for (const bad of ["", "*", "../", "users", "ABCDEF0123456789ABCDEF01", `${b.id.toHexString()}/projects`]) {
    try {
      await files.deleteUserFolder(bad);
    } catch (error) {
      if (error instanceof UnsafeDeletePrefixError) refused.push(bad);
    }
  }
  check("R2 guard: every prefix that isn't exactly users/<24 hex>/ is refused before any request", refused.length === 6 && (await filesLeft(bFiles)) === 3, refused.length.toString());

  // ---------- clean-up: only the test users' own folders ----------
  const removed = await files.deleteUserFolder(b.id.toHexString());
  check("clean-up: B's test folder deleted (3 files)", removed === 3 && (await filesLeft(bFiles)) === 0, String(removed));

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
