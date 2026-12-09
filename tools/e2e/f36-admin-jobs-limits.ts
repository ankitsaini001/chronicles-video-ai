import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  addInvite,
  CEILING_SETTINGS_DEFAULTS,
  closeMongoClient,
  ensureIndexes,
  getDb,
  indexesForFeatures,
  LIMIT_SETTINGS_DEFAULTS,
  newPlanJob,
  readDbConfig,
  usagePeriods,
  type JobDocument,
  type PostDocument,
  type ProjectDocument,
  type RenderDocument,
} from "@bytereel/db";
import { openBrowser } from "@remotion/renderer";
import { ObjectId } from "mongodb";
import { zonedDateTime } from "../../apps/web/lib/admin/format";
import { requestsUsedUpText } from "../../apps/web/lib/storyboard/changes";

/**
 * F36 end-to-end check over real HTTP ("Admin: jobs, global settings and the spend limits") with the
 * stand-ins only: E2E_FAKE_GEMINI=1 (storyboards; ZERO Gemini calls), E2E_FAKE_ELEVENLABS=1 (never reached
 * here) and E2E_FAKE_INSTAGRAM=1 (the publish under maintenance; ZERO calls to Meta), and a PRIVATE Inngest
 * Dev Server on 8299 that runs the real storyboard and publish jobs. The "Gemini requests today" are the
 * test database's own `providerUsage` rows (the stand-in's calls + one seeded row).
 *
 * It proves: I8/I9/I12 are admins only (manager and creator 403 admin_only / 403), I10 is for all staff; two
 * storyboards that failed (PLAN_INVALID) are listed on I8 (failed, owner's email, project title, Retry offered);
 * one at 20 storyboard requests is "not retryable" and I9 refuses it (429, as E2); after the creator edits the
 * idea, I9 restarts the job (attempt 2, audit
 * admin.job_retried, the stand-in makes the storyboard), the same Idempotency-Key twice (a double click)
 * starts ONE job; a changed limit applies to the next request (projects a day 2 → C2 429, B1 shows 2);
 * a stale save → 409 STALE_VERSION "Settings were changed by someone else. Reload and try again."; the
 * Gemini requests reach the app's daily limit → C2, C7, D5, D8, E2 and I9 answer 503 SPEND_CEILING "Video
 * generation is paused for today" (nothing counted or started), the storyboard page says where the work is
 * and greys out Approve, I10 and the Today box show 100 % and the warning; the ₹ limit at 0 does the same
 * (spend_inr_day); maintenance mode → B1, the banner for creators and staff, 503 MAINTENANCE on new work,
 * while viewing, the download link and publishing (H2 → published on the stand-in) still work, and the
 * admin can switch it off. In Remotion's headless Chrome: the admin's tabs (Jobs, Settings), the Today box,
 * the Jobs tab (Retry dialog with the focus on Cancel and the job's text; a double click on Retry starts one
 * job; "Not retryable now"), the Settings form (a limit and maintenance saved with one Save), the creator's
 * banner and the paused message on the idea form, a manager without Jobs/Settings (?tab=jobs → Invite list)
 * but with the Today box, and no sideways scroll at phone width.
 * Browser-QA fixes: the used-up sentence names the saved limit (Q1); Reload settings refreshes the banner (Q2);
 * "All recent": a scheduled post's job reads "Scheduled for <time>", Done rows show no chip (Q3); the paused
 * messages are amber and said at most twice under maintenance (N1); the Retry dialog's lines per type (N2);
 * the Settings cards are named groups with ranges and distinct voice labels (N3); the switch is always named
 * "Maintenance mode" with aria-checked (N4); the Today box's tracks, UTC month and manager wording (N5); the
 * focus after "Load more" (N6).
 *
 * TEMP FILES: never in /tmp. In every terminal used below, first run from the repo root:
 *   mkdir -p runs/.tmp && export TMPDIR="$PWD/runs/.tmp"
 * SAFETY: only the separate test database `bytereel_test`, ports 3230–3249 and the private Inngest on 8299.
 *   1. in apps/web:  npx next build
 *   2. (in runs/f36-work/inngest) npx --yes inngest-cli@1.49.0 dev --no-discovery -u http://localhost:3234/api/inngest --port 8299 \
 *        --connect-gateway-port 8298 --connect-gateway-grpc-port 50062 --connect-executor-grpc-port 50063
 *   3. in apps/web:  MONGODB_DB=bytereel_test BETTER_AUTH_URL=http://localhost:3234 E2E_FAKE_GEMINI=1 E2E_FAKE_ELEVENLABS=1 \
 *        E2E_FAKE_INSTAGRAM=1 INNGEST_DEV=http://localhost:8299 TOKEN_ENCRYPTION_KEYS='{"1":"<openssl rand -base64 32>"}' \
 *        TOKEN_ENCRYPTION_ACTIVE_VERSION=1 REMOTION_SERVE_PORT=3244 npx next start -p 3234
 *   4. MONGODB_DB=bytereel_test E2E_BASE_URL=http://localhost:3234 npx tsx tools/e2e/f36-admin-jobs-limits.ts
 *   5. stop both (by their pids) and drop the bytereel_test database afterwards (npx tsx runs/f23-work/drop-test-db.ts).
 * Before ANY request it reads the environment of the server process on the port (Linux /proc) and stops unless
 * it has the three E2E_FAKE_* stand-ins, MONGODB_DB=bytereel_test and INNGEST_DEV on port 8299. About 2 minutes.
 */

const TEST_DB = "bytereel_test";
const INNGEST = "http://localhost:8299";
process.loadEnvFile(".env");
const base = process.env.E2E_BASE_URL ?? "";
if (!/^http:\/\/localhost:323\d$/.test(base)) throw new Error("Set E2E_BASE_URL to http://localhost:3230–3239 (never port 3000).");
const settings = readDbConfig(process.env);
if (!settings.ok) throw new Error(settings.problems.join(" "));
if (settings.config.dbName !== TEST_DB) throw new Error(`Refusing to run: MONGODB_DB must be ${TEST_DB}.`);
const db = getDb(settings.config);

{
  const port = new URL(base).port;
  const listing = execFileSync("ss", ["-ltnpH", `sport = :${port}`], { encoding: "utf8" });
  const pid = /pid=(\d+)/.exec(listing)?.[1];
  if (!pid) throw new Error(`No server process found on port ${port}.`);
  const env = new Map(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const));
  if (env.get("E2E_FAKE_INSTAGRAM") !== "1" || env.get("E2E_FAKE_GEMINI") !== "1" || env.get("E2E_FAKE_ELEVENLABS") !== "1" || env.get("MONGODB_DB") !== TEST_DB || env.get("INNGEST_DEV") !== INNGEST || !/^324\d$/.test(env.get("REMOTION_SERVE_PORT") ?? "")) {
    throw new Error("Stopping before any request: the server must run with the three E2E_FAKE_* stand-ins, MONGODB_DB=bytereel_test, INNGEST_DEV=http://localhost:8299 and REMOTION_SERVE_PORT 3240–3249.");
  }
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
const unescapeHtml = (text: string) => text.replace(/<!-- -->/g, "").replace(/&amp;/g, "&").replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const key = () => `f36-${randomBytes(12).toString("hex")}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const oid = (id: string) => new ObjectId(id);

async function get(cookie: string, path: string): Promise<{ status: number; location: string; text: string }> {
  const r = await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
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
const errorOf = (r: { json: Json }) => (r.json.error ?? {}) as Json;

type Tester = { cookie: string; id: ObjectId; email: string; password: string; label: string };

async function signUp(label: string): Promise<Tester> {
  const email = `f36-e2e-${label}-${tag}@example.com`;
  const password = `E2e-${randomBytes(9).toString("base64url")}`;
  await addInvite(db, email, { note: "F36 e2e test (bytereel_test)" });
  await db.collection("rateLimits").deleteMany({});
  const r = await fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ name: `F36 Tester ${label}`, email, password }) });
  check(`test account ${label} created`, r.status === 200, `status ${r.status}`);
  const user = await db.collection("user").findOne({ email });
  return { cookie: cookieOf(r), id: user!._id as ObjectId, email, password, label };
}
async function logIn(t: Tester): Promise<void> {
  await db.collection("rateLimits").deleteMany({});
  const r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email: t.email, password: t.password }) });
  t.cookie = cookieOf(r);
}

// ---------- projects and jobs ----------

const createProject = (t: Tester, text: string) => send(t.cookie, "POST", "/api/v1/projects", { inputType: "topic", text, language: "en", voiceGender: "female" }, { "idempotency-key": key() });
const status = (t: Tester, projectId: string) => send(t.cookie, "GET", `/api/v1/projects/${projectId}/status`);
async function waitState(t: Tester, projectId: string, done: (s: Json) => boolean, timeoutMs = 90_000): Promise<Json> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = await status(t, projectId);
    if (done(r.json) || Date.now() > end) return r.json;
    await sleep(500);
  }
}
const settled = (s: Json) => s.state !== "planning" && s.pollAfterMs === null;
/** A storyboard request the stand-in Gemini answers with an invalid plan twice → plan_failed PLAN_INVALID. */
async function failedStoryboard(t: Tester, text: string): Promise<{ projectId: string; jobId: string }> {
  const r = await createProject(t, text);
  const projectId = r.json.project?.id as string;
  const s = await waitState(t, projectId, settled);
  check(`a storyboard that fails (stand-in: "${text}") → plan_failed PLAN_INVALID`, r.status === 202 && s.state === "plan_failed" && s.lastError?.code === "PLAN_INVALID", `${r.status} ${s.state}`);
  return { projectId, jobId: r.json.job?.id as string };
}
const jobDoc = (id: string) => db.collection("jobs").findOne({ _id: oid(id) });
const projectDoc = (id: string) => db.collection<ProjectDocument>("projects").findOne({ _id: oid(id) });
const retriedAudits = (jobId: string) => db.collection("auditLogs").find({ action: "admin.job_retried", "subject.id": oid(jobId) }).toArray();
const projectsToday = async (t: Tester) => (await db.collection("usageCounters").findOne({ ownerId: t.id, kind: "projects", period: usagePeriods("Asia/Kolkata").day }))?.count ?? 0;

const i8 = (t: Tester, query = "") => send(t.cookie, "GET", `/api/v1/admin/jobs${query}`);
const i9 = (t: Tester, jobId: string, k: string = key()) => send(t.cookie, "POST", `/api/v1/admin/jobs/${jobId}/retry`, {}, { "idempotency-key": k });
const i10 = (t: Tester) => send(t.cookie, "GET", "/api/v1/admin/usage");
const i11 = (t: Tester) => send(t.cookie, "GET", "/api/v1/admin/settings");
const i12 = (t: Tester, body: Json) => send(t.cookie, "PUT", "/api/v1/admin/settings", body);
/** I12 with the version read just before (one admin, no race). */
async function save(admin: Tester, sections: Json): Promise<{ status: number; json: Json }> {
  const current = await i11(admin);
  return i12(admin, { expectedVersion: current.json.version, ...sections });
}
const ceiling = (usage: Json, name: string) => (usage.ceilings as Json[]).find((c) => c.name === name) ?? {};

// ---------- a ready video + Instagram (the publish under maintenance) ----------

const MP4 = `sha256:${"d".repeat(64)}`;
async function seedReadyProject(ownerId: ObjectId, title: string): Promise<{ projectId: string; renderId: string }> {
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
    input: { type: "topic", text: title, brainstormChoice: null },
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
  // A day ago, so the Today box's "videos made today" counts only what this check expects.
  const yesterday = new Date(now.getTime() - 26 * 3_600_000);
  const render: RenderDocument = {
    _id: renderId,
    ownerId,
    projectId,
    schemaVersion: 1,
    planVersionId,
    planHash: `sha256:${"1".repeat(64)}`,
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
    createdAt: yesterday,
    readyAt: yesterday,
  };
  await db.collection<RenderDocument>("renders").insertOne(render);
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
    planHash: `sha256:${"1".repeat(64)}`,
    validation: { valid: true, issues: [], warnings: [] },
    stats: { sceneCount: plan.scenes.length, wordCount: 150, estimatedSeconds: 72 },
    plannerUsage: null,
    createdAt: now,
  });
  return { projectId: projectId.toHexString(), renderId: renderId.toHexString() };
}
/** G2 → stand-in → G3 (the stand-in Instagram). */
async function connectInstagram(t: Tester, projectId: string): Promise<boolean> {
  const start = await get(t.cookie, `/api/v1/instagram/connect?returnTo=${encodeURIComponent(`publish:${projectId}`)}`);
  const state = start.location ? (new URL(start.location, base).searchParams.get("state") ?? "") : "";
  const done = await get(t.cookie, `/api/v1/instagram/callback?${new URLSearchParams({ code: `e2e.creator.f36${tag}`, state }).toString()}`);
  return done.location.includes("instagram=connected");
}
async function settledPost(postId: string, timeoutMs = 120_000): Promise<PostDocument | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const post = await db.collection<PostDocument>("posts").findOne({ _id: oid(postId) });
    if (post && post.state !== "publishing" && post.state !== "outcome_unknown") return post;
    await sleep(500);
  }
  return db.collection<PostDocument>("posts").findOne({ _id: oid(postId) });
}

const PAUSED = "Video generation is paused for today";
const STALE = "Settings were changed by someone else. Reload and try again.";
/** The next midnight in India (when the daily limits reset). */
const nextIndiaMidnight = () => {
  const ist = 19_800_000;
  const day = 86_400_000;
  return new Date(Math.floor((Date.now() + ist) / day) * day + day - ist).toISOString();
};
const geminiRow = (ownerId: ObjectId) => ({
  _id: new ObjectId(),
  ownerId,
  schemaVersion: 1,
  provider: "gemini",
  operation: "plan",
  model: "fake-gemini-e2e",
  units: { promptTokens: 0, outputTokens: 0 },
  estCostInr: 0,
  status: "final",
  outcome: "ok",
  latencyMs: 1,
  at: new Date(),
});

async function main(): Promise<void> {
  await ensureIndexes(db, indexesForFeatures(["F07", "F08", "F12", "F14", "F15", "F18", "F20", "F21", "F23", "F28", "F30", "F32"]));
  await db.collection<{ _id: string }>("settings").deleteMany({});
  const c = await signUp("creator");
  const admin = await signUp("admin");
  const m = await signUp("manager");
  await db.collection("user").updateOne({ _id: admin.id }, { $set: { role: "admin" } });
  await db.collection("user").updateOne({ _id: m.id }, { $set: { role: "manager" } });
  await logIn(admin);
  await logIn(m);
  try {
    await apiChecks(c, admin, m);
    await browserChecks(c, admin, m);
  } finally {
    // Later suites on the same test database must find the default settings and no extra staff.
    await db.collection("user").updateMany({ _id: { $in: [admin.id, m.id] } }, { $set: { role: "creator" } });
    await db.collection<{ _id: string }>("settings").deleteMany({});
  }
  console.log(`\n${passes} passed, ${failures} failed`);
}

let p2: { projectId: string; jobId: string } = { projectId: "", jobId: "" };
/** A scheduled post's sleeping publish job (QA Q3), kept until the browser checks. */
let sleeper: { jobId: ObjectId; postId: ObjectId; scheduledAt: Date } | null = null;

async function apiChecks(c: Tester, admin: Tester, m: Tester): Promise<void> {
  // ---------- who may call what ----------
  const asManager = await i8(m);
  check("I8 manager → 403 FORBIDDEN admin_only; creator → 403; admin → 200", asManager.status === 403 && errorOf(asManager).details?.reason === "admin_only" && (await i8(c)).status === 403 && (await i8(admin)).status === 200, String(asManager.status));
  const usageAsManager = await i10(m);
  check("I10 manager → 200 (staff) with the three app limits and videosToday; creator → 403", usageAsManager.status === 200 && (usageAsManager.json.ceilings as Json[]).map((x) => x.name).join() === "elevenlabs_characters_month,gemini_requests_day,spend_inr_day" && typeof usageAsManager.json.videosToday === "number" && (await i10(c)).status === 403);
  check("I12 manager → 403 admin_only (settings stay admins only)", (await i12(m, { expectedVersion: 0, limits: LIMIT_SETTINGS_DEFAULTS })).status === 403);

  // ---------- the Jobs list (I8) and Retry (I9) ----------
  const p1 = await failedStoryboard(c, "e2e invalid: how tides work");
  p2 = await failedStoryboard(c, "e2e invalid: how rainbows form");
  const p3 = await failedStoryboard(c, "e2e invalid: why cats purr");
  const r9m = await i9(m, p1.jobId);
  check("I9 manager → 403 admin_only, nothing changed", r9m.status === 403 && errorOf(r9m).details?.reason === "admin_only" && (await jobDoc(p1.jobId))?.attempt === 1);
  let list = await i8(admin);
  const row = (l: Json, id: string) => (l.json.items as Json[]).find((x) => x.id === id);
  const r1 = row(list, p1.jobId);
  check(
    "I8 (failed, the default): the failed storyboard with the creator's email, the project title, PLAN_INVALID, attempt 1, Retry offered (as the creator's Try again)",
    list.status === 200 && !!r1 && r1.type === "plan" && r1.state === "failed" && r1.ownerEmail === c.email && r1.projectTitle === "e2e invalid: how tides work" && r1.error?.code === "PLAN_INVALID" && r1.attempt === 1 && r1.retryable === true && r1.wasStuck === false && !!row(list, p2.jobId),
    JSON.stringify(r1 ?? null).slice(0, 200),
  );
  const newestFirst = (list.json.items as Json[]).map((x) => x.id);
  check("I8: newest first (the third failure before the first)", newestFirst.indexOf(p3.jobId) < newestFirst.indexOf(p1.jobId));
  check("I8 ?type=revise has none of them; ?filter=recent has them; ?filter=all → 400", !row(await i8(admin, "?type=revise"), p1.jobId) && !!row(await i8(admin, "?filter=recent"), p1.jobId) && (await i8(admin, "?filter=all")).status === 400);
  // The third project used up its storyboard requests (test data: as if 20 were made): the creator's Try again
  // is refused, so the admin's Retry is too.
  await db.collection("projects").updateOne({ _id: oid(p3.projectId) }, { $set: { planRequestCount: 20 } });
  const notYet = await i9(admin, p3.jobId);
  check(
    "at 20 storyboard requests: I8 says not retryable; I9 → 429 QUOTA_EXCEEDED plan_requests_per_project (as E2); nothing changed, no audit",
    row(await i8(admin), p3.jobId)?.retryable === false && notYet.status === 429 && errorOf(notYet).details?.quota === "plan_requests_per_project" && (await jobDoc(p3.jobId))?.attempt === 1 && (await retriedAudits(p3.jobId)).length === 0,
    `${notYet.status} ${errorOf(notYet).code}`,
  );

  for (const [p, text] of [[p1, "How tides work"], [p2, "How rainbows form"]] as const) {
    const s = await status(c, p.projectId);
    const edited = await send(c.cookie, "PATCH", `/api/v1/projects/${p.projectId}`, { text, expectedStateVersion: s.json.stateVersion });
    check(`the creator edits the idea ("${text}")`, edited.status === 200);
  }
  list = await i8(admin);
  check("I8 after the edits: still Retry for both, not for the third", row(list, p1.jobId)?.retryable === true && row(list, p2.jobId)?.retryable === true && row(list, p3.jobId)?.retryable === false);

  // A double click: the same Idempotency-Key twice at once.
  const k = key();
  const both = await Promise.all([i9(admin, p1.jobId, k), i9(admin, p1.jobId, k)]);
  const started = both.filter((x) => x.status === 202);
  check(
    "I9 double click (the same Idempotency-Key twice): 202 { AdminJob, attempt 2, queued }, the other the same answer or 'still working'; ONE job restarted, ONE audit",
    started.length >= 1 && started.every((x) => x.json.id === p1.jobId && x.json.attempt === 2 && x.json.ownerEmail === c.email) && both.every((x) => x.status === 202 || errorOf(x).code === "IDEMPOTENCY_IN_PROGRESS") && (await jobDoc(p1.jobId))?.attempt === 2 && (await retriedAudits(p1.jobId)).length === 1,
    both.map((x) => `${x.status} ${errorOf(x).code ?? ""}`).join(" / "),
  );
  const replay = await i9(admin, p1.jobId, k);
  check("I9 the same key again later → the saved answer (still attempt 2), nothing new", replay.status === 202 && replay.json.attempt === 2 && (await jobDoc(p1.jobId))?.attempt === 2 && (await retriedAudits(p1.jobId)).length === 1);
  const audit = (await retriedAudits(p1.jobId))[0];
  check("audit admin.job_retried: the admin as actor, the owner, project, type and attempt", audit?.actorId?.equals(admin.id) === true && audit?.data?.ownerId?.equals(c.id) === true && audit?.data?.projectId?.equals(oid(p1.projectId)) === true && audit?.data?.jobType === "plan" && audit?.data?.attempt === 2);
  const ready = await waitState(c, p1.projectId, settled);
  check("the restarted job runs (private Inngest + stand-in Gemini) → storyboard_ready", ready.state === "storyboard_ready", ready.state);
  check("I9 on a job that already succeeded → 409, nothing changed", (await i9(admin, p1.jobId)).status === 409 && (await retriedAudits(p1.jobId)).length === 1);

  // ---------- the stuck-job check when the list opens (review S3) ----------
  // Test data: a storyboard job "running" with no update for 20 minutes (its worker died), and a scheduled
  // post's publish job sleeping `queued` for 2 hours (waiting for its time: never stuck).
  const old = new Date(Date.now() - 20 * 60_000);
  const stuckProject = new ObjectId();
  const stuckJob: JobDocument = { ...newPlanJob({ ownerId: c.id, projectId: stuckProject, project: { input: { type: "topic", text: "How glaciers move", brainstormChoice: null }, language: "en", voiceGender: "female" }, now: old }), state: "running", startedAt: old };
  await db.collection<ProjectDocument>("projects").insertOne({
    _id: stuckProject, ownerId: c.id, schemaVersion: 1, title: "How glaciers move", language: "en", voiceGender: "female",
    input: { type: "topic", text: "How glaciers move", brainstormChoice: null }, state: "planning", currentPlanVersionId: null, approvedPlanVersionId: null,
    currentRenderId: null, activeJobId: stuckJob._id, stateVersion: 1, planRequestCount: 0, lastError: null, createdAt: old, updatedAt: old, archivedAt: null,
  });
  await db.collection<JobDocument>("jobs").insertOne(stuckJob);
  const sleepingAt = new Date(Date.now() - 2 * 3_600_000);
  const sleepingProject = new ObjectId();
  const postId = new ObjectId();
  const sleepingBase = newPlanJob({ ownerId: c.id, projectId: sleepingProject, project: { input: { type: "topic", text: "A scheduled post", brainstormChoice: null }, language: "en", voiceGender: "female" }, now: sleepingAt });
  const sleeping: JobDocument = { ...sleepingBase, type: "publish", idempotencyKey: `f36-sleeping-${tag}`, inputRef: { postId } };
  // Its post, scheduled for tomorrow at 19:00 IST (QA Q3: the list says when).
  const scheduledAt = new Date(new Date(nextIndiaMidnight()).getTime() + 19 * 3_600_000);
  await db.collection("posts").insertOne({ _id: postId, ownerId: c.id, projectId: sleepingProject, schemaVersion: 1, state: "scheduled", mode: "scheduled", jobId: sleeping._id, scheduledAt, lastError: null, createdAt: sleepingAt, updatedAt: sleepingAt });
  await db.collection<JobDocument>("jobs").insertOne(sleeping);
  sleeper = { jobId: sleeping._id, postId, scheduledAt };
  const laterPage = await i8(admin, `?filter=recent&limit=1&cursor=${encodeURIComponent((await i8(admin, "?filter=recent&limit=1")).json.nextCursor ?? "")}`);
  // The first page above already settled it; reset it to "running" to prove a later page doesn't.
  await db.collection<JobDocument>("jobs").updateOne({ _id: stuckJob._id }, { $set: { state: "running", error: null, stages: stuckJob.stages, updatedAt: old, finishedAt: null } });
  await db.collection<ProjectDocument>("projects").updateOne({ _id: stuckProject }, { $set: { state: "planning", activeJobId: stuckJob._id, lastError: null } });
  const again = await i8(admin, `?filter=recent&limit=1&cursor=${encodeURIComponent(laterPage.json.nextCursor ?? "")}`);
  check("I8 'Load more' (a cursor) only reads: the quiet job is not settled by a later page", laterPage.status === 200 && again.status === 200 && (await db.collection("jobs").findOne({ _id: stuckJob._id }))?.state === "running");
  const stuckList = await i8(admin, "?filter=stuck");
  const failedList = await i8(admin);
  const settledRow = (failedList.json.items as Json[]).find((x) => x.id === stuckJob._id.toHexString());
  check(
    "I8 first page: the stuck-job rule fails the quiet storyboard job first (INTERNAL, retryable, 'Was stuck'); it is in Failed, not in Stuck",
    !(stuckList.json.items as Json[]).some((x) => x.id === stuckJob._id.toHexString()) && settledRow?.wasStuck === true && settledRow?.error?.code === "INTERNAL" && settledRow?.retryable === true && (await projectDoc(stuckProject.toHexString()))?.state === "plan_failed",
    JSON.stringify(settledRow?.error ?? null),
  );
  const sleepingNow = await db.collection<JobDocument>("jobs").findOne({ _id: sleeping._id });
  check(
    "a scheduled post's sleeping publish job is never touched by the check nor listed as stuck (still queued, unchanged)",
    sleepingNow?.state === "queued" && sleepingNow.updatedAt.getTime() === sleepingAt.getTime() && !(stuckList.json.items as Json[]).some((x) => x.id === sleeping._id.toHexString()),
  );
  const sleepingRow = (await i8(admin, "?filter=recent")).json.items?.find((x: Json) => x.id === sleeping._id.toHexString());
  check("QA Q3: I8 'All recent' gives the sleeping publish job its post's time (scheduledFor), not retryable", sleepingRow?.scheduledFor === scheduledAt.toISOString() && sleepingRow?.retryable === false, JSON.stringify(sleepingRow?.scheduledFor ?? null));
  const jobsPage = await get(admin.cookie, "/admin?tab=jobs");
  check("Admin → Jobs (server-rendered first page) shows the 'Was stuck' chip", jobsPage.status === 200 && jobsPage.text.includes('data-testid="job-stuck-chip"'));

  // ---------- a changed limit applies to the next request ----------
  const used = await projectsToday(c);
  const lowered = await save(admin, { limits: { ...LIMIT_SETTINGS_DEFAULTS, projectsPerUserPerDay: used } });
  check(`I12 projects a day → ${used} (what the creator already made today): 200, the new version`, lowered.status === 200 && lowered.json.limits?.projectsPerUserPerDay === used, String(lowered.status));
  const me = await send(c.cookie, "GET", "/api/v1/me");
  check(`B1 follows it at once: projects today ${used} of ${used}`, me.json.usage?.projectsToday?.limit === used && me.json.usage?.projectsToday?.used === used);
  const refused = await createProject(c, "How volcanoes erupt");
  check("C2 now → 429 QUOTA_EXCEEDED projects_per_day with the new limit; nothing counted", refused.status === 429 && errorOf(refused).details?.quota === "projects_per_day" && errorOf(refused).details?.limit === used && (await projectsToday(c)) === used, String(refused.status));
  const stale = await i12(admin, { expectedVersion: lowered.json.version - 1, limits: LIMIT_SETTINGS_DEFAULTS });
  check(`a save with an old version → 409 STALE_VERSION "${STALE}"; nothing saved`, stale.status === 409 && errorOf(stale).code === "STALE_VERSION" && errorOf(stale).message === STALE && (await i11(admin)).json.limits?.projectsPerUserPerDay === used);
  check("back to the default limits (5 projects a day)", (await save(admin, { limits: LIMIT_SETTINGS_DEFAULTS })).status === 200);
  // Review S2: the AI requests per project in allowedActions everywhere.
  const requests = (await projectDoc(p1.projectId))!.planRequestCount;
  const actionsAt = async () => ((await send(c.cookie, "GET", `/api/v1/projects/${p1.projectId}`)).json.allowedActions ?? []) as string[];
  const withRoom = await actionsAt();
  await save(admin, { limits: { ...LIMIT_SETTINGS_DEFAULTS, planRequestsPerProject: requests } });
  const usedUp = await actionsAt();
  const usedUpPage = await get(c.cookie, `/projects/${p1.projectId}/storyboard`);
  await save(admin, { limits: LIMIT_SETTINGS_DEFAULTS });
  check(
    `QA Q1: the storyboard's Ask for changes says "${requestsUsedUpText(requests)}" (the saved limit, never a fixed 20)`,
    usedUpPage.status === 200 && usedUpPage.text.includes(requestsUsedUpText(requests)) && !usedUpPage.text.includes("20 AI changes"),
  );
  check(`storyboard requests per project lowered to what the project used (${requests}): C3 no longer offers 'Ask for changes'; back to 20 it does`, withRoom.includes("request_revision") && !usedUp.includes("request_revision") && (await actionsAt()).includes("request_revision"), `${withRoom.join()} / ${usedUp.join()}`);

  // ---------- the app's daily Gemini limit ----------
  const before = await i10(admin);
  const geminiUsed = ceiling(before.json, "gemini_requests_day").used as number;
  check("I10: Gemini requests today = the stand-in's calls in the call log", geminiUsed >= 6, String(geminiUsed));
  await db.collection("providerUsage").insertOne(geminiRow(c.id));
  const atLimit = await save(admin, { ceilings: { ...CEILING_SETTINGS_DEFAULTS, geminiRequestsPerDay: geminiUsed + 1 } });
  check(`I12 Gemini requests a day → ${geminiUsed + 1} (one seeded call more today reaches it)`, atLimit.status === 200 && atLimit.json.ceilings?.geminiRequestsPerDay === geminiUsed + 1);
  const projectsBefore = await projectsToday(c);
  const jobsBefore = await db.collection("jobs").countDocuments({ ownerId: c.id });
  const isPaused = (r: { status: number; json: Json }, name = "gemini_requests_day") => r.status === 503 && errorOf(r).code === "SPEND_CEILING" && errorOf(r).message === PAUSED && errorOf(r).details?.ceiling === name && errorOf(r).details?.resetsAt === nextIndiaMidnight();
  const c2 = await createProject(c, "How volcanoes erupt");
  check(`C2 → 503 SPEND_CEILING "${PAUSED}" { ceiling: gemini_requests_day, resetsAt: next midnight IST }; nothing counted or started`, isPaused(c2) && (await projectsToday(c)) === projectsBefore && (await db.collection("jobs").countDocuments({ ownerId: c.id })) === jobsBefore, `${c2.status} ${JSON.stringify(errorOf(c2)).slice(0, 160)}`);
  const c7 = await send(c.cookie, "POST", "/api/v1/brainstorm", { subject: "Indian monsoon", language: "en" });
  check("C7 brainstorm → 503 SPEND_CEILING (no brainstorm counted)", isPaused(c7), String(c7.status));
  const p1Now = await projectDoc(p1.projectId);
  const d5 = await send(c.cookie, "POST", `/api/v1/projects/${p1.projectId}/revisions`, { stage: "storyboard", scope: "project", message: "Make the hook shorter please", basePlanVersionId: p1Now!.currentPlanVersionId!.toHexString(), expectedStateVersion: p1Now!.stateVersion }, { "idempotency-key": key() });
  check("D5 change request → 503 SPEND_CEILING (nothing counted, no revise job)", isPaused(d5) && (await projectDoc(p1.projectId))?.planRequestCount === p1Now!.planRequestCount && (await db.collection("jobs").countDocuments({ projectId: oid(p1.projectId), type: "revise" })) === 0, String(d5.status));
  const version = await send(c.cookie, "GET", `/api/v1/projects/${p1.projectId}/plan-versions/current`);
  const d8 = await send(c.cookie, "POST", `/api/v1/projects/${p1.projectId}/storyboard-approval`, { planVersionId: version.json.id, planHash: version.json.planHash, expectedStateVersion: p1Now!.stateVersion }, { "idempotency-key": key() });
  check("D8 Approve & make video → 503 SPEND_CEILING (no approval, no video job)", isPaused(d8) && (await db.collection("storyboardApprovals").countDocuments({ projectId: oid(p1.projectId) })) === 0 && (await db.collection("jobs").countDocuments({ projectId: oid(p1.projectId), type: "generate" })) === 0, String(d8.status));
  const board = await get(c.cookie, `/projects/${p1.projectId}/storyboard`);
  check(
    "the storyboard page says it before the click: 'The app reached its daily limit. Your storyboard is saved: come back after midnight (India time) to make the video.' and Approve is greyed out",
    board.status === 200 && board.text.includes("The app reached its daily limit. Your storyboard is saved: come back after midnight (India time) to make the video.") && /<button[^>]*disabled=""[^>]*aria-describedby="approve-limit"|<button[^>]*aria-describedby="approve-limit"[^>]*disabled=""/.test(board.text),
  );
  check(
    "QA N1: that note is the amber paused box ('Video generation is paused for today.' in bold), not the red 'Can't approve now' box",
    /id="approve-limit"[^>]*data-testid="approve-paused"[^>]*class="[^"]*bg-warning-bg/.test(board.text) && board.text.includes("<strong class=\"font-bold\">Video generation is paused for today.</strong>") && !board.text.includes("Can't approve now"),
  );
  const e2 = await send(c.cookie, "POST", `/api/v1/jobs/${p2.jobId}/retry`, {}, { "idempotency-key": key() });
  const i9paused = await i9(admin, p2.jobId);
  check("E2 the creator's Try again and I9 the admin's Retry → 503 SPEND_CEILING; the job is not restarted", isPaused(e2) && isPaused(i9paused) && (await jobDoc(p2.jobId))?.attempt === 1 && (await retriedAudits(p2.jobId)).length === 0, `${e2.status} ${i9paused.status}`);
  const missing = await send(c.cookie, "POST", `/api/v1/projects/${new ObjectId().toHexString()}/revisions`, { stage: "storyboard", scope: "project", message: "Make the hook shorter please", basePlanVersionId: p1Now!.currentPlanVersionId!.toHexString(), expectedStateVersion: 1 }, { "idempotency-key": key() });
  check("D5 on a project that doesn't exist → 404 even while paused (the project first, review S1)", missing.status === 404, String(missing.status));
  const view = await send(c.cookie, "GET", `/api/v1/projects/${p1.projectId}`);
  check("viewing still works (C3 200, My videos 200)", view.status === 200 && (await get(c.cookie, "/dashboard")).status === 200);
  const full = await i10(admin);
  const g = ceiling(full.json, "gemini_requests_day");
  check("I10: Gemini today used = limit, 100 %", g.used === g.limit && g.percent === 100 && g.limit === geminiUsed + 1, JSON.stringify(g));
  const costs = await get(admin.cookie, "/admin?tab=costs");
  check(
    "Admin → API costs: the Today box with 'N of N' Gemini requests and 'Gemini requests for today are used up. New AI and video work is paused until midnight (India time).'",
    costs.status === 200 && costs.text.includes('data-testid="today-box"') && costs.text.includes(`${g.used} of ${g.limit}`) && costs.text.includes('data-testid="today-reached-gemini_requests_day"') && costs.text.includes("Gemini requests for today are used up. New AI and video work is paused until midnight (India time)."),
  );

  // ---------- the ₹ limit ----------
  check("I12 Gemini back to 400, spend a day → ₹0", (await save(admin, { ceilings: { ...CEILING_SETTINGS_DEFAULTS, spendInrPerDay: 0 } })).status === 200);
  const spend = await createProject(c, "How volcanoes erupt");
  check("a ₹ limit of 0 pauses new work: C2 → 503 SPEND_CEILING { ceiling: spend_inr_day }", isPaused(spend, "spend_inr_day"), JSON.stringify(errorOf(spend)).slice(0, 160));
  const s = ceiling((await i10(admin)).json, "spend_inr_day");
  check("I10: ₹0 of ₹0 reads 100 % (reached)", s.used === 0 && s.limit === 0 && s.percent === 100);
  check("the app limits back to the defaults", (await save(admin, { ceilings: CEILING_SETTINGS_DEFAULTS })).status === 200);

  // ---------- maintenance mode ----------
  const ready3 = await seedReadyProject(c.id, "How rainbows form (ready)");
  check("the creator connects Instagram (stand-in)", await connectInstagram(c, ready3.projectId));
  const on = await save(admin, { maintenance: { active: true, message: "  Back at 5 pm.  " } });
  check("I12 maintenance on with a message (trimmed)", on.status === 200 && on.json.maintenance?.active === true && on.json.maintenance?.message === "Back at 5 pm.");
  const meOn = await send(c.cookie, "GET", "/api/v1/me");
  check("B1: maintenance { active: true, message }", meOn.json.maintenance?.active === true && meOn.json.maintenance?.message === "Back at 5 pm.");
  const dash = await get(c.cookie, "/dashboard");
  check(
    "the banner under the top bar: 'Maintenance in progress. Back at 5 pm. You can still watch, download and publish your videos.'",
    dash.text.includes('data-testid="maintenance-banner"') && dash.text.replace(/<[^>]+>/g, "").includes("Maintenance in progress. Back at 5 pm. You can still watch, download and publish your videos."),
  );
  check("staff see the banner too (Admin)", (await get(admin.cookie, "/admin")).text.includes('data-testid="maintenance-banner"'));
  const mBoard = await get(c.cookie, `/projects/${p1.projectId}/storyboard`);
  const visible = mBoard.text.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, " ");
  const times = visible.split("Maintenance in progress").length - 1;
  check(
    "QA N1: under maintenance the storyboard says it twice (the banner + the amber short reason by the greyed-out Approve, which describes it), no red note",
    mBoard.status === 200 && times === 2 && !mBoard.text.includes('data-testid="approve-paused"') && !mBoard.text.includes("Can't approve now") && /<p id="approve-limit" class="text-xs text-warning">Maintenance in progress\.<\/p>/.test(mBoard.text) && /<button[^>]*aria-describedby="approve-limit"/.test(mBoard.text),
    `said ${times} times`,
  );
  const mc2 = await createProject(c, "How volcanoes erupt");
  check("C2 → 503 MAINTENANCE with the admin's message in details", mc2.status === 503 && errorOf(mc2).code === "MAINTENANCE" && errorOf(mc2).message === "Maintenance in progress. New AI and video work is paused for now. Please try again later." && errorOf(mc2).details?.message === "Back at 5 pm.");
  const m9 = await i9(admin, p2.jobId);
  check("I9 → 503 MAINTENANCE: staff are paused too", m9.status === 503 && errorOf(m9).code === "MAINTENANCE" && (await jobDoc(p2.jobId))?.attempt === 1);
  const watch = await send(c.cookie, "GET", `/api/v1/projects/${ready3.projectId}/renders/${ready3.renderId}/media?kind=download`);
  check("watching and the download link still work (F3 200)", watch.status === 200 && (await get(c.cookie, `/projects/${ready3.projectId}/video`)).status === 200, String(watch.status));
  const project3 = await projectDoc(ready3.projectId);
  const connection = await db.collection("instagramConnections").findOne({ ownerId: c.id });
  const caption = `F36 maintenance publish ${tag}`;
  const h2 = await send(c.cookie, "POST", `/api/v1/projects/${ready3.projectId}/posts`, { mode: "now", renderId: ready3.renderId, mp4Sha256: MP4, connectionId: connection?._id.toHexString(), caption, expectedStateVersion: project3!.stateVersion }, { "idempotency-key": key() });
  const post = h2.status === 202 ? await settledPost(h2.json.post.id as string) : null;
  check(
    "publishing still works under maintenance: H2 → 202, published on the stand-in Instagram (one reel)",
    h2.status === 202 && post?.state === "published" && (await db.collection("e2eFakeInstagram").countDocuments({ kind: "media", caption })) === 1,
    `${h2.status} ${post?.state ?? errorOf(h2).code}`,
  );
  const offAgain = await save(admin, { maintenance: { active: false, message: "Back at 5 pm." } });
  const meOff = await send(c.cookie, "GET", "/api/v1/me");
  check("the admin switches it off while it is on (I12 200); B1 active false, message null; no banner", offAgain.status === 200 && meOff.json.maintenance?.active === false && meOff.json.maintenance?.message === null && !(await get(c.cookie, "/dashboard")).text.includes('data-testid="maintenance-banner"'));
}

async function browserChecks(c: Tester, admin: Tester, m: Tester): Promise<void> {
  const browser = await openBrowser("chrome", { logLevel: "error" });
  try {
    const p = await browser.newPage({ context: () => null, logLevel: "error", indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
    await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    const cdp = p._client() as unknown as { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> };
    const js = (expr: string) => (p.evaluate(`(() => { try { return ${expr}; } catch { return null; } })()`) as Promise<unknown>).catch(() => null);
    const until = async (expr: string, ms = 15_000): Promise<unknown> => {
      const end = Date.now() + ms;
      for (;;) {
        const value = await js(expr);
        if (value) return value;
        if (Date.now() > end) return null;
        await sleep(150);
      }
    };
    const as = async (t: Tester) => {
      await cdp.send("Network.clearBrowserCookies");
      await cdp.send("Network.setCookie", { name: t.cookie.slice(0, t.cookie.indexOf("=")), value: t.cookie.slice(t.cookie.indexOf("=") + 1), domain: "localhost", path: "/" });
    };
    const testid = `document.activeElement?.dataset?.testid`;
    const noSideways = `document.documentElement.scrollWidth <= window.innerWidth`;
    const tabs = `[...document.querySelectorAll('nav[aria-label="Admin sections"] a')].map((a) => a.textContent).join("|")`;

    // Admin: the tabs and the Today box.
    await as(admin);
    await p.goto({ url: `${base}/admin?tab=costs`, timeout: 30_000 });
    await until(`!!document.querySelector('[data-testid="today-box"]')`);
    const tiles = await js(`["today-elevenlabs_characters_month", "today-gemini_requests_day", "today-spend_inr_day", "today-videos"].map((id) => document.querySelector('[data-testid="' + id + '-value"]')?.textContent ?? "").join("|")`);
    const usage = (await i10(admin)).json;
    const expectedTiles = [
      `${ceiling(usage, "elevenlabs_characters_month").used.toLocaleString("en-IN")} of 9,000`,
      `${ceiling(usage, "gemini_requests_day").used.toLocaleString("en-IN")} of 400`,
      `₹${ceiling(usage, "spend_inr_day").used} of ₹100`,
      String(usage.videosToday),
    ].join("|");
    check("UI (admin): tabs Invite list|Users|API costs|Jobs|Settings; the Today box on API costs with the four tiles (I10's numbers)", (await js(tabs)) === "Invite list|Users|API costs|Jobs|Settings" && tiles === expectedTiles, `${String(tiles)} vs ${expectedTiles}`);
    const todayWords = await js(`[document.querySelector('[data-testid="today-header"]')?.textContent, document.querySelectorAll('[data-testid="today-bar-track"]').length, [...document.querySelectorAll('[data-testid="today-elevenlabs_characters_month"] p')].pop()?.textContent].join("|")`);
    check(
      "QA N5 (admin): 'Daily limits reset at midnight India time. Limits are set in Settings.'; three bar tracks drawn; the voice month 'Resets <1st> (UTC)'",
      typeof todayWords === "string" && todayWords.startsWith("Daily limits reset at midnight India time. Limits are set in Settings.|3|Resets 1 ") && todayWords.endsWith(" (UTC)"),
      String(todayWords),
    );
    const trackSeen = await js(`(() => { const track = getComputedStyle(document.querySelector('[data-testid="today-bar-track"]')).backgroundColor; const tile = getComputedStyle(document.querySelector('[data-testid="today-gemini_requests_day"]')).backgroundColor; return track + "|" + tile; })()`);
    const [trackColour, tileColour] = String(trackSeen).split("|");
    check("QA N5: the empty track has its own visible colour (not transparent, not the tile's)", !!trackColour && trackColour !== "rgba(0, 0, 0, 0)" && trackColour !== tileColour, String(trackSeen));

    // Admin: Jobs.
    await p.goto({ url: `${base}/admin?tab=jobs`, timeout: 30_000 });
    const rowSel = (id: string) => `document.querySelector('[data-testid="job-row"][data-job-id="${id}"]')`;
    await until(`!!${rowSel(p2.jobId)}`);
    const otherRows = await js(`[...document.querySelectorAll('[data-testid="job-row"]')].filter((r) => r.querySelector('[data-testid="job-not-retryable"]')).length`);
    check("UI (admin): the Jobs tab lists the failed storyboards; one the creator didn't change says 'Not retryable now'", (await js(`${rowSel(p2.jobId)}.textContent.includes("How rainbows form") && ${rowSel(p2.jobId)}.textContent.includes(${JSON.stringify(c.email)})`)) === true && Number(otherRows) >= 1);
    await js(`(() => { ${rowSel(p2.jobId)}.querySelector('[data-testid="job-retry"]').click(); return true; })()`);
    const focus = await until(`(() => { const d = document.querySelector('[data-testid="retry-dialog"]'); return d?.open && ${testid} === "retry-cancel"; })()`);
    const text = await js(`document.querySelector('[data-testid="retry-text"]')?.textContent`);
    check("UI (admin): Retry opens 'Retry this job?' with the focus on Cancel and 'Storyboard for “How rainbows form” (<email>).'", focus === true && text === `Storyboard for “How rainbows form” (${c.email}).`, String(text));
    const lines = await js(`[...document.querySelectorAll('[data-testid="retry-dialog"] li')].map((li) => li.textContent).join("|")`);
    check("QA N2: the storyboard Retry names its own checks (AI requests left, the idea) and not 'the approved storyboard'", typeof lines === "string" && lines.includes("the project must still have AI requests left (the retry uses one)") && lines.includes("changes the idea") && !lines.includes("approved storyboard"), String(lines));
    // A double click on Retry in the dialog.
    await js(`(() => { const b = document.querySelector('[data-testid="retry-confirm"]'); b.click(); b.click(); return true; })()`);
    const done = await until(`${testid} === "jobs-done" ? document.activeElement.textContent : null`);
    await sleep(1000);
    check(
      "UI (admin): a double click on Retry starts ONE job: 'Retry started: Storyboard for “How rainbows form” (attempt 2).', one audit",
      typeof done === "string" && done.includes("Retry started: Storyboard for “How rainbows form” (attempt 2).") && (await jobDoc(p2.jobId))?.attempt === 2 && (await retriedAudits(p2.jobId)).length === 1,
      String(done),
    );
    const ready2 = await waitState(c, p2.projectId, settled);
    check("the admin's Retry made the storyboard (stand-in)", ready2.state === "storyboard_ready", ready2.state);
    await p.setViewport({ width: 360, height: 760, deviceScaleFactor: 1 });
    check("UI (admin): phone width (360 px): the Jobs tab has no sideways scroll (the table scrolls inside its card)", (await js(noSideways)) === true);
    await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });

    // QA Q3 / N6: "All recent" with 55 older finished jobs (test data, 3 days old) so "Load more" appears.
    const longAgo = new Date(Date.now() - 3 * 86_400_000);
    const finished = Array.from({ length: 55 }, (_, i) => {
      const at = new Date(longAgo.getTime() - i * 60_000);
      const j = newPlanJob({ ownerId: c.id, projectId: new ObjectId(), project: { input: { type: "topic", text: `Old job ${i}`, brainstormChoice: null }, language: "en", voiceGender: "female" }, now: at });
      return { ...j, idempotencyKey: `f36-old-${tag}-${i}`, state: "succeeded", finishedAt: at, updatedAt: at } as JobDocument;
    });
    await db.collection<JobDocument>("jobs").insertMany(finished);
    await p.goto({ url: `${base}/admin?tab=jobs`, timeout: 30_000 });
    await until(`!!document.querySelector('[data-testid="jobs-filter-recent"]')`);
    await js(`(() => { document.querySelector('[data-testid="jobs-filter-recent"]').click(); return true; })()`);
    const sleepSel = rowSel(sleeper!.jobId.toHexString());
    await until(`!!${sleepSel}`);
    const adminZone = String((await db.collection("user").findOne({ _id: admin.id }))?.timezone ?? "Asia/Kolkata");
    const when = `Scheduled for ${zonedDateTime(sleeper!.scheduledAt.toISOString(), adminZone)}`;
    const sleepText = await js(`${sleepSel}.querySelector('[data-testid="job-status"]')?.textContent`);
    check(`QA Q3 (admin): the scheduled post's waiting job reads '${when}' (the admin's timezone), no 'no update', no chip`, sleepText === when && (await js(`!${sleepSel}.querySelector('[data-testid="job-not-retryable"], [data-testid="job-retry"]')`)) === true, String(sleepText));
    const doneRows = await js(`(() => { const rows = [...document.querySelectorAll('[data-testid="job-row"]')].filter((r) => r.querySelector('[data-testid="job-status"]')?.textContent === "Done"); return rows.length + "|" + rows.filter((r) => r.querySelector('[data-testid="job-not-retryable"], [data-testid="job-retry"]')).length; })()`);
    check("QA Q3 (admin): rows that finished fine ('Done') show no 'Not retryable now' chip (nor Retry)", typeof doneRows === "string" && Number(doneRows.split("|")[0]) >= 10 && doneRows.endsWith("|0"), String(doneRows));
    const shownBefore = Number(await js(`document.querySelectorAll('[data-testid="job-row"]').length`));
    await js(`(() => { document.querySelector('[data-testid="jobs-more"]').click(); return true; })()`);
    const focusedIndex = await until(`document.activeElement?.dataset?.testid === "job-row" ? String([...document.querySelectorAll('[data-testid="job-row"]')].indexOf(document.activeElement)) : null`);
    check(`QA N6 (admin): after 'Load more' the focus is on the first new row (row ${shownBefore + 1})`, shownBefore === 50 && focusedIndex === String(shownBefore), `${shownBefore} / ${String(focusedIndex)}`);
    await db.collection("jobs").deleteMany({ _id: { $in: [...finished.map((j) => j._id), sleeper!.jobId] } });
    await db.collection("posts").deleteOne({ _id: sleeper!.postId });

    // Admin: Settings, one Save for a limit and maintenance.
    await p.goto({ url: `${base}/admin?tab=settings`, timeout: 30_000 });
    await until(`!!document.querySelector('[data-testid="settings-limits"]')`);
    const cards = await js(`["settings-maintenance", "settings-limits", "settings-ceilings", "settings-emails"].every((id) => !!document.querySelector('[data-testid="' + id + '"]'))`);
    const shown = await js(`document.getElementById("settings-limits-videosPerUserPerDay").value + "|" + document.getElementById("settings-ceilings-geminiRequestsPerDay").value + "|" + document.getElementById("settings-maintenance-message").value`);
    check("UI (admin): Settings has Maintenance mode, Limits per creator, Limits for the whole app and Password reset emails, with the saved values", cards === true && shown === "3|400|Back at 5 pm.", String(shown));
    const groups = await js(`["settings-maintenance", "settings-limits", "settings-ceilings", "settings-emails"].map((id) => { const el = document.querySelector('[data-testid="' + id + '"]'); return el.getAttribute("role") + ":" + document.getElementById(el.getAttribute("aria-labelledby") ?? "")?.textContent; }).join("|")`);
    const hints = await js(`["settings-limits-planRequestsPerProject", "settings-ceilings-elevenLabsCharactersPerMonth", "settings-ceilings-geminiRequestsPerDay", "settings-ceilings-spendInrPerDay"].map((id) => document.getElementById(id + "-help")?.textContent ?? "").join("|")`);
    const voiceLabels = await js(`document.querySelector('label[for="settings-limits-voiceCharactersPerUserPerMonth"]').textContent + "|" + document.querySelector('label[for="settings-ceilings-elevenLabsCharactersPerMonth"]').textContent`);
    check(
      "QA N3: each card is a group named by its heading; the four hints show their range (1–200 for storyboard requests); the voice fields read 'per creator' / 'whole app'",
      groups === "group:Maintenance mode|group:Limits per creator|group:Limits for the whole app|group:Password reset emails" &&
        typeof hints === "string" && hints.split("|").every((h) => /Range [\d,]+–[\d,]+\.$/.test(h)) && hints.split("|")[0]!.endsWith("Range 1–200.") &&
        voiceLabels === "Voice characters a month, per creator|Voice characters a month, whole app",
      `${String(groups)} / ${String(hints)} / ${String(voiceLabels)}`,
    );
    const setField = async (id: string, value: string) => {
      await js(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.focus(); el.select(); return true; })()`);
      await cdp.send("Input.insertText", { text: value });
    };
    await setField("settings-limits-videosPerUserPerDay", "51");
    await js(`(() => { document.querySelector('[data-testid="settings-save"]').click(); return true; })()`);
    const fieldError = await until(`document.querySelector('[data-testid="settings-limits-videosPerUserPerDay-error"]')?.textContent`);
    check("UI (admin): 51 videos a day → 'Enter a whole number from 0 to 50.' under the field (focused), nothing saved", fieldError === "Enter a whole number from 0 to 50." && (await js(`document.activeElement?.id`)) === "settings-limits-videosPerUserPerDay", String(fieldError));
    await setField("settings-limits-videosPerUserPerDay", "4");
    await setField("settings-maintenance-message", "Updating the app.");
    const switchSel = `document.querySelector('[data-testid="settings-maintenance-active"]')`;
    const switchBefore = await js(`${switchSel}.getAttribute("aria-label") + "|" + ${switchSel}.getAttribute("aria-checked") + "|" + ${switchSel}.getAttribute("role")`);
    await js(`(() => { document.querySelector('[data-testid="settings-maintenance-active"]').click(); return true; })()`);
    const switchAfter = await js(`${switchSel}.getAttribute("aria-label") + "|" + ${switchSel}.getAttribute("aria-checked")`);
    check("QA N4: the switch is always named 'Maintenance mode' (role switch) and says its state with aria-checked (false → true)", switchBefore === "Maintenance mode|false|switch" && switchAfter === "Maintenance mode|true", `${String(switchBefore)} → ${String(switchAfter)}`);
    await js(`(() => { document.querySelector('[data-testid="settings-save"]').click(); return true; })()`);
    const saved = await until(`${testid} === "settings-done" ? document.activeElement.textContent : null`);
    const doc = await db.collection("settings").findOne({});
    check("UI (admin): one Save → 'Saved.'; videos a day 4 and maintenance on with the message are saved", saved === "Saved." && doc?.limits?.videosPerUserPerDay === 4 && doc?.maintenance?.active === true && doc?.maintenance?.message === "Updating the app.", String(saved));
    const bannerNow = await until(`!!document.querySelector('[data-testid="maintenance-banner"]')`);
    check("UI (admin): the banner appears on the same page right after Save, no reload (review N6); 'Saved.' stays", bannerNow === true && (await js(`document.querySelector('[data-testid="settings-done"]')?.textContent`)) === "Saved.");
    const meNow = await send(c.cookie, "GET", "/api/v1/me");
    check("the next request follows the saved settings (B1: 4 videos a day, maintenance on)", meNow.json.usage?.videosToday?.limit === 4 && meNow.json.maintenance?.active === true);
    await p.setViewport({ width: 360, height: 760, deviceScaleFactor: 1 });
    check("UI (admin): phone width (360 px): the Settings tab has no sideways scroll", (await js(noSideways)) === true);
    await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });

    // QA Q2: another admin switches maintenance off; this page's Save is stale; "Reload settings" also takes the banner away.
    await save(admin, { maintenance: { active: false, message: null } });
    const stillShown = await js(`!!document.querySelector('[data-testid="maintenance-banner"]')`);
    await js(`(() => { document.querySelector('[data-testid="settings-save"]').click(); return true; })()`);
    const reloadFocused = await until(`${testid} === "settings-reload"`);
    await js(`(() => { document.querySelector('[data-testid="settings-reload"]').click(); return true; })()`);
    const gone = await until(`!document.querySelector('[data-testid="maintenance-banner"]') && document.querySelector('[data-testid="settings-done"]')?.textContent === "Reloaded. These are the saved settings now."`);
    check(
      "QA Q2 (admin): a stale Save → Reload settings → the form AND the banner follow the saved state (the banner goes away without a page reload)",
      stillShown === true && reloadFocused === true && gone === true && (await js(`document.querySelector('[data-testid="settings-maintenance-active"]').checked`)) === false,
    );
    await save(admin, { maintenance: { active: true, message: "Updating the app." } });

    // The creator: the banner, then the paused idea form.
    await as(c);
    await p.goto({ url: `${base}/dashboard`, timeout: 30_000 });
    const banner = await until(`document.querySelector('[data-testid="maintenance-banner"]')?.textContent`);
    check("UI (creator): the banner 'Maintenance in progress. Updating the app. You can still watch, download and publish your videos.'", typeof banner === "string" && banner.includes("Maintenance in progress. Updating the app. You can still watch, download and publish your videos."), String(banner));
    await save(admin, { maintenance: { active: false, message: null }, limits: LIMIT_SETTINGS_DEFAULTS });
    const geminiNow = ceiling((await i10(admin)).json, "gemini_requests_day").used as number;
    await save(admin, { ceilings: { ...CEILING_SETTINGS_DEFAULTS, geminiRequestsPerDay: geminiNow } });
    await p.goto({ url: `${base}/projects/new`, timeout: 30_000 });
    await until(`!!document.getElementById("idea-text")`);
    await js(`(() => { document.getElementById("idea-text").focus(); return true; })()`);
    await cdp.send("Input.insertText", { text: "How volcanoes erupt" });
    await js(`(() => { [...document.querySelectorAll('button[type="submit"]')].find((b) => b.textContent.includes("Create storyboard")).click(); return true; })()`);
    const alert = await until(`document.querySelector('form [role="alert"]')?.textContent`);
    check(
      "UI (creator): the Gemini limit reached → 'Video generation is paused for today. Your idea is still here: try again after midnight (India time).' in the amber paused box (QA N1; the idea stays in the box)",
      alert === "Video generation is paused for today. Your idea is still here: try again after midnight (India time)." && (await js(`document.getElementById("idea-text").value`)) === "How volcanoes erupt" &&
        (await js(`document.querySelector('form [role="alert"]').hasAttribute("data-paused")`)) === true,
      String(alert),
    );
    await save(admin, { ceilings: CEILING_SETTINGS_DEFAULTS });

    // The manager: no Jobs or Settings, the Today box.
    await as(m);
    await p.goto({ url: `${base}/admin?tab=jobs`, timeout: 30_000 });
    const landed = await until(`location.search === "?tab=invites" && !document.querySelector('[data-testid="jobs-list"]')`);
    const managerTabs = await js(tabs);
    await p.goto({ url: `${base}/admin?tab=costs`, timeout: 30_000 });
    const box = await until(`!!document.querySelector('[data-testid="today-box"]')`);
    check("UI (manager): tabs Invite list|Users|API costs (no Jobs, no Settings); ?tab=jobs → the Invite list; the Today box on API costs", landed === true && managerTabs === "Invite list|Users|API costs" && box === true, String(managerTabs));
    const managerWords = await js(`document.querySelector('[data-testid="today-header"]')?.textContent`);
    check("QA N5 (manager): the Today box says 'An admin sets these limits.' (no pointer to Settings)", managerWords === "Daily limits reset at midnight India time. An admin sets these limits.", String(managerWords));
  } finally {
    await browser.close({ silent: true });
  }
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
