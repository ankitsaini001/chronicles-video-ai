import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { addInvite, closeMongoClient, ensureIndexes, getDb, indexesForFeatures, readDbConfig, type PostDocument, type ProjectDocument, type RenderDocument } from "@bytereel/db";
import { openBrowser } from "@remotion/renderer";
import { ObjectId } from "mongodb";

/**
 * F34 end-to-end check over real HTTP ("Admin: invite list, users and API costs") with the Instagram
 * STAND-IN (E2E_FAKE_INSTAGRAM=1: ZERO calls to Meta), the Gemini and ElevenLabs stand-ins (no AI calls at
 * all here) and a PRIVATE Inngest Dev Server on 8299 running the real `publish-post` function.
 *
 * It proves: `npm run db -- make-admin` (dry run changes nothing; --apply → admin + audit; again → refused);
 * a creator gets the normal 404 page on /admin and 403 admin_only from /api/v1/admin/*, a signed-out visitor
 * 404 / 401; the Admin link only for admins; the page's three tabs (and none of the removed design words);
 * I2 add (lowercased, note, 409 twice, bad email / long note 400, no Origin 403, audit without the email);
 * the added email can sign up (the list then says Signed up); I3 remove → that email can't sign up (403
 * NOT_ALLOWLISTED); I1 email-prefix search and cursor paging; I4 search / status filter; I5 detail; I6
 * suspend (reason required; ONE transaction: every session gone, the scheduled post → approval_invalidated
 * `account_suspended` with its waiting job cancelled, a running job asked to stop, audit with the reason;
 * log in → 403 ACCOUNT_SUSPENDED "Your account is suspended. Contact us at …"; the post is NOT published
 * when its time comes); suspend refused while a post is publishing (409, nothing changed); your own account
 * refused (409 self); reactivate clears the login lock (can log in); a deleting account: I5 "days left",
 * restore before eraseAfter (= the F33 restore, audit via admin, can log in), after eraseAfter → 409
 * erase_due; API costs (I13–I15) match seeded providerUsage rows in a past month (an anonymized "Deleted
 * user" row and a model with no price included): per service, per user, the call log with paging; and the
 * users list's cost this month.
 * Round 2 (founder 2026-12-02, the Manager role): I16 an admin makes a creator a manager (audit
 * user.role_changed without the email; the same role again = no audit); the manager's NEXT request (same
 * session) opens /admin and can use the invite list, users, suspend / reactivate / restore a CREATOR (restore
 * clears the login lock, review N2) and the API costs (per-video unpriced calls, review S3; `truncated`, N3);
 * the manager gets 403 admin_only on I16; nobody can suspend an admin or a manager (409 staff); your own role
 * → 409 self; promoting a suspended account → 409 not_active; the admin demotes the manager → /admin is the
 * 404 page and the API 403 on the next request, still logged in. In Remotion's headless Chrome (the page
 * itself): the admin's Role control (disabled on your own row; the confirm dialog is modal, Tab stays inside,
 * Esc closes it and focus goes back; after the change focus is on the result message, review N4) and badges;
 * the manager sees no Role control and "Change their role to Creator first." on an admin; review S1: a slow
 * Gemini call log answer is dropped after switching to ElevenLabs.
 * Round 2 review (SHOULD 1, NICE 2): the last active admin can't close their account (B3 409 last_admin, also
 * shown in the Settings dialog, whose focus starts in the password field and goes back to the button on Esc);
 * the ops `delete-account` dry run warns; with a second active admin the delete is allowed.
 *
 * TEMP FILES: never in /tmp. First, from the repo root: mkdir -p runs/.tmp && export TMPDIR="$PWD/runs/.tmp"
 * SAFETY: only the separate test database `bytereel_test`, ports 3230–3249 and a private Inngest on 8299.
 *   1. in apps/web:  npx next build
 *   2. (in runs/f34-work/inngest) npx --yes inngest-cli@1.49.0 dev --no-discovery -u http://localhost:3238/api/inngest --port 8299 \
 *        --connect-gateway-port 8298 --connect-gateway-grpc-port 50062 --connect-executor-grpc-port 50063
 *   3. in apps/web:  MONGODB_DB=bytereel_test BETTER_AUTH_URL=http://localhost:3238 E2E_FAKE_INSTAGRAM=1 E2E_FAKE_GEMINI=1 \
 *        E2E_FAKE_ELEVENLABS=1 INNGEST_DEV=http://localhost:8299 TOKEN_ENCRYPTION_KEYS='{"1":"<openssl rand -base64 32>"}' \
 *        TOKEN_ENCRYPTION_ACTIVE_VERSION=1 REMOTION_SERVE_PORT=3243 npx next start -p 3238
 *   4. MONGODB_DB=bytereel_test E2E_BASE_URL=http://localhost:3238 npx tsx tools/e2e/f34-admin.ts
 *   5. stop the server and Inngest (by their pids) and drop the bytereel_test database afterwards.
 * Passwords are never printed.
 */

const TEST_DB = "bytereel_test";
const INNGEST = "http://localhost:8299";
process.loadEnvFile(".env");
const base = process.env.E2E_BASE_URL ?? "";
if (!/^http:\/\/localhost:32[34]\d$/.test(base)) throw new Error("Set E2E_BASE_URL to http://localhost:3230–3249 (never port 3000).");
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
if (env.get("E2E_FAKE_INSTAGRAM") !== "1" || env.get("E2E_FAKE_GEMINI") !== "1" || env.get("E2E_FAKE_ELEVENLABS") !== "1" || env.get("MONGODB_DB") !== TEST_DB || env.get("INNGEST_DEV") !== INNGEST) {
  throw new Error("Stopping before any request: the server must run with the three E2E_FAKE_* stand-ins, MONGODB_DB=bytereel_test and INNGEST_DEV=http://localhost:8299.");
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
const key = () => `f34-${randomBytes(12).toString("hex")}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const close = (a: number, b: number) => Math.abs(a - b) < 0.011;

/**
 * A GET, tried once more when the kept-alive connection was closed by the server just as it was reused
 * (undici "other side closed" after a pause, e.g. while a CLI command ran). Only GETs: they change nothing.
 */
async function fetchGet(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code !== "UND_ERR_SOCKET") throw error;
    return fetch(url, init);
  }
}

async function get(cookie: string, path: string): Promise<{ status: number; location: string; text: string }> {
  const r = await fetchGet(`${base}${path}`, { headers: { cookie }, redirect: "manual" });
  return { status: r.status, location: r.headers.get("location") ?? "", text: unescapeHtml(await r.text()) };
}
async function send(cookie: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json }> {
  const r = await (method === "GET" ? fetchGet : fetch)(`${base}${path}`, {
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
  return { status: r.status, json };
}
const api = (cookie: string, path: string) => send(cookie, "GET", path);
const me = async (cookie: string) => (await fetchGet(`${base}/api/v1/me`, { headers: { cookie } })).status;

/** TEST DATABASE ONLY: the shared IP counters of sign-up / log in, and the admin counter (many calls here). */
const clearLimits = () => db.collection<{ _id: string }>("rateLimits").deleteMany({ _id: { $regex: "^(signup-ip|signin-ip|admin):" } });

type Tester = { cookie: string; id: ObjectId; label: string; email: string; password: string };

async function signUpRaw(email: string, name: string, password: string): Promise<{ status: number; code: string; cookie: string }> {
  await clearLimits();
  const r = await fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ name, email, password }) });
  const body = (await r.json().catch(() => ({}))) as { code?: string };
  return { status: r.status, code: body.code ?? "", cookie: cookieOf(r) };
}

async function signUp(label: string, name = `F34 Tester ${label}`): Promise<Tester> {
  const email = `f34-e2e-${label}-${tag}@example.com`;
  const password = `E2e-${randomBytes(9).toString("base64url")}`;
  await addInvite(db, email, { note: "F34 e2e test (bytereel_test)" });
  const r = await signUpRaw(email, name, password);
  check(`test account ${label} created`, r.status === 200, `status ${r.status}`);
  const user = await db.collection("user").findOne({ email });
  return { cookie: r.cookie, id: user!._id as ObjectId, label, email, password };
}

async function logIn(email: string, password: string): Promise<{ status: number; code: string; message: string; cookie: string }> {
  await clearLimits();
  const r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email, password }) });
  const body = (await r.json().catch(() => ({}))) as { code?: string; message?: string };
  return { status: r.status, code: body.code ?? "", message: body.message ?? "", cookie: cookieOf(r) };
}

const MP4 = `sha256:${"d".repeat(64)}`;
const PLAN_HASH = `sha256:${"1".repeat(64)}`;
type Seeded = { projectId: string; renderId: string };

/** One project with a storyboard version and one ready video (as in the F33 e2e). */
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
  await db.collection<RenderDocument>("renders").insertOne(renderDoc(ownerId, projectId, renderId, planVersionId, now));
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
  return { projectId: projectId.toHexString(), renderId: renderId.toHexString() };
}

function renderDoc(ownerId: ObjectId, projectId: ObjectId, renderId: ObjectId, planVersionId: ObjectId, readyAt: Date): RenderDocument {
  const folder = `users/${ownerId.toHexString()}/projects/${projectId.toHexString()}/renders/${renderId.toHexString()}`;
  return {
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
    createdAt: readyAt,
    readyAt,
  };
}

const posts = () => db.collection<PostDocument>("posts");
const postDoc = (id: string) => posts().findOne({ _id: new ObjectId(id) });
const userOf = (t: Tester) => db.collection("user").findOne({ _id: t.id });
const sessionsOf = (t: Tester) => db.collection("session").countDocuments({ userId: t.id });
const fakeIg = () => db.collection<{ _id: string; kind?: string; caption?: string }>("e2eFakeInstagram");

async function connectAs(t: Tester, account: string): Promise<string> {
  const start = await get(t.cookie, `/api/v1/instagram/connect?returnTo=settings`);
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

/** TEST-ONLY time shift (as in F31–F33): the post's time moves to a few seconds from now and its job is handed to Inngest again. */
async function wakeSoon(postId: string): Promise<void> {
  const post = await postDoc(postId);
  if (!post?.jobId) return;
  await posts().updateOne({ _id: post._id }, { $set: { scheduledAt: new Date(Date.now() + 3000) } });
  const job = await db.collection("jobs").findOne({ _id: post.jobId });
  await fetch(`${INNGEST}/e/f34-e2e`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "post.publish.requested",
      id: `f34-shift-${randomBytes(8).toString("hex")}`,
      data: { jobId: post.jobId.toHexString(), projectId: post.projectId.toHexString(), ownerId: post.ownerId.toHexString(), attempt: job?.attempt ?? 1, postId },
    }),
  });
}

/** `npm run db -- <args>` on the TEST database (a separate process). */
function cli(args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync("npx", ["tsx", "tools/cli/db.ts", ...args], { encoding: "utf8", env: { ...process.env, INNGEST_DEV: "", MONGODB_DB: TEST_DB } });
    return { code: 0, out };
  } catch (error) {
    const e = error as { status?: number; stdout?: string };
    return { code: e.status ?? 1, out: e.stdout ?? "" };
  }
}

const audits = (filter: Record<string, unknown>) => db.collection("auditLogs").find(filter).toArray();

async function main(): Promise<void> {
  await ensureIndexes(db, indexesForFeatures(["F07", "F08", "F12", "F14", "F15", "F23", "F28", "F30", "F32"]));

  const admin = await signUp("admin", "Founder Admin");
  const c = await signUp("creator", "Chitra Creator");
  const s = await signUp("suspend", "Sameer Suspend");
  const p = await signUp("publishing", "Pooja Publishing");
  const d = await signUp("deleting", "Deepak Deleting");

  // ---------- make-admin (ops CLI) ----------
  const dry = cli(["make-admin", admin.email]);
  check("make-admin (dry run): prints the plan, changes nothing", dry.code === 0 && dry.out.includes("bytereel_test") && dry.out.includes("Nothing changed") && (await userOf(admin))?.role === "creator", dry.out.split("\n").pop());
  check("before make-admin: /admin is the normal 404 page for this account", (await get(admin.cookie, "/admin")).status === 404);
  const applied = cli(["make-admin", admin.email, "--apply"]);
  const madeAudit = await audits({ action: "user.made_admin", "subject.id": admin.id });
  check("make-admin --apply: role admin + audit user.made_admin via ops_cli", applied.code === 0 && (await userOf(admin))?.role === "admin" && madeAudit.length === 1 && madeAudit[0]?.data?.via === "ops_cli", applied.out.split("\n").pop());
  check("make-admin again → refused (already an admin); unknown email → refused", cli(["make-admin", admin.email]).code === 1 && cli(["make-admin", `nobody-${tag}@example.com`]).code === 1);

  // ---------- access ----------
  const creatorPage = await get(c.cookie, "/admin");
  const signedOutPage = await get("", "/admin");
  check("a creator opening /admin gets the normal 404 page (no redirect, no admin words)", creatorPage.status === 404 && !creatorPage.text.includes("Invite list") && !creatorPage.text.includes("Admin ·"), `${creatorPage.status}`);
  check("a signed-out visitor opening /admin gets 404 too (not /login)", signedOutPage.status === 404 && signedOutPage.location === "" && !signedOutPage.text.includes("Admin ·"), `${signedOutPage.status} ${signedOutPage.location}`);
  const creatorApi = await api(c.cookie, "/api/v1/admin/users");
  const creatorPost = await send(c.cookie, "POST", "/api/v1/admin/allowlist", { email: `x-${tag}@example.com` });
  check(
    "a creator calling /api/v1/admin/* → 403 FORBIDDEN admin_only (reads and writes), nothing added",
    creatorApi.status === 403 && creatorApi.json.error?.details?.reason === "admin_only" && creatorPost.status === 403 && creatorPost.json.error?.details?.reason === "admin_only" && (await db.collection("allowlist").countDocuments({ email: `x-${tag}@example.com` })) === 0,
  );
  check("signed out → 401 from the admin API", (await api("", "/api/v1/admin/costs")).status === 401);
  const creatorDash = await get(c.cookie, "/dashboard");
  const adminDash = await get(admin.cookie, "/dashboard");
  check("top bar: the Admin link only for admins", !creatorDash.text.includes('href="/admin"') && adminDash.text.includes('href="/admin"'));

  // ---------- the page ----------
  const invitesPage = await get(admin.cookie, "/admin");
  const usersPage = await get(admin.cookie, "/admin?tab=users");
  const costsPage = await get(admin.cookie, "/admin?tab=costs");
  const removedWords = ["SYSTEM v2.4", "ACCESS CONTROL", "Access Control", "ACTIVE POOL", "Active Pool", "ADMIN PORTAL", "ADMIN WORKSPACE", " tier"];
  check(
    "/admin (admin): Invite list tab first with the form, the three tabs, Admin current in the top bar",
    invitesPage.status === 200 && ["Invite list", "Users", "API costs", "Invite someone", "Add to invite list", "Search by email"].every((t) => invitesPage.text.includes(t)) && /aria-current="page"[^>]*href="\/admin"|href="\/admin"[^>]*aria-current="page"/.test(invitesPage.text),
  );
  check("?tab=users: the users table and the detail panel", usersPage.status === 200 && ["Search name or email", "Cost this month", "Instagram"].every((t) => usersPage.text.includes(t)));
  check("?tab=costs: the four services, Paid now and On paid plans", costsPage.status === 200 && ["Gemini", "ElevenLabs", "Meta / Instagram", "Video rendering", "Paid now", "On paid plans", "Cost per user", "Call log"].every((t) => costsPage.text.includes(t)));
  check("none of the removed design words on any tab", [invitesPage, usersPage, costsPage].every((pg) => removedWords.every((w) => !pg.text.includes(w))));

  // ---------- I1–I3 invite list ----------
  await clearLimits();
  const newEmail = `F34-Invitee-${tag}@Example.com`;
  const added = await send(admin.cookie, "POST", "/api/v1/admin/allowlist", { email: newEmail, note: "  Physics teacher, Pune  " });
  check(
    "I2 add → 201, email lowercased, note trimmed, invitedBy = the admin, not signed up yet",
    added.status === 201 && added.json.email === newEmail.toLowerCase() && added.json.note === "Physics teacher, Pune" && added.json.invitedBy === admin.id.toHexString() && added.json.signedUpUserId === null,
    `${added.status} ${JSON.stringify(added.json).slice(0, 160)}`,
  );
  const addedAudit = await audits({ action: "allowlist.added", "subject.id": new ObjectId(added.json.id) });
  check("audit allowlist.added by the admin, without the email", addedAudit.length === 1 && addedAudit[0]?.actorId?.equals(admin.id) && !JSON.stringify(addedAudit[0]).includes(newEmail.toLowerCase()));
  const dup = await send(admin.cookie, "POST", "/api/v1/admin/allowlist", { email: newEmail.toUpperCase() });
  check("I2 the same email again → 409 ALREADY_EXISTS", dup.status === 409 && dup.json.error?.code === "ALREADY_EXISTS" && dup.json.error?.message === "This email is already on the invite list.");
  const badEmail = await send(admin.cookie, "POST", "/api/v1/admin/allowlist", { email: "not-an-email" });
  const longNote = await send(admin.cookie, "POST", "/api/v1/admin/allowlist", { email: `n-${tag}@example.com`, note: "x".repeat(201) });
  const extra = await send(admin.cookie, "POST", "/api/v1/admin/allowlist", { email: `e-${tag}@example.com`, invitedBy: "x" });
  check("I2 bad email, 201-character note, unknown field → 400 INVALID_INPUT", [badEmail, longNote, extra].every((r) => r.status === 400 && r.json.error?.code === "INVALID_INPUT"), [badEmail, longNote, extra].map((r) => r.status).join(","));
  const noOrigin = await fetch(`${base}/api/v1/admin/allowlist`, { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json" }, body: JSON.stringify({ email: `o-${tag}@example.com` }) });
  check("I2 without the app's Origin → 403, nothing added", noOrigin.status === 403 && (await db.collection("allowlist").countDocuments({ email: `o-${tag}@example.com` })) === 0);

  const joined = await signUpRaw(newEmail.toLowerCase(), "New Invitee", `E2e-${randomBytes(9).toString("base64url")}`);
  check("the added email can sign up", joined.status === 200, `${joined.status} ${joined.code}`);
  const search = await api(admin.cookie, `/api/v1/admin/allowlist?q=${encodeURIComponent(`f34-invitee-${tag}`)}`);
  check("I1 email-prefix search finds it (case-insensitive) and it now says signed up", search.status === 200 && search.json.items?.length === 1 && search.json.items[0].signedUpUserId !== null);

  const removeEmail = `f34-remove-${tag}@example.com`;
  const toRemove = await send(admin.cookie, "POST", "/api/v1/admin/allowlist", { email: removeEmail });
  const removed = await send(admin.cookie, "DELETE", `/api/v1/admin/allowlist/${toRemove.json.id}`);
  check("I3 remove → 200 { deleted: true }, audit allowlist.removed", removed.status === 200 && removed.json.deleted === true && (await audits({ action: "allowlist.removed", "subject.id": new ObjectId(toRemove.json.id) })).length === 1);
  const refusedSignup = await signUpRaw(removeEmail, "Removed Person", `E2e-${randomBytes(9).toString("base64url")}`);
  check("the removed email can't sign up (403 NOT_ALLOWLISTED)", refusedSignup.status === 403 && refusedSignup.code === "NOT_ALLOWLISTED", `${refusedSignup.status} ${refusedSignup.code}`);
  const again = await send(admin.cookie, "DELETE", `/api/v1/admin/allowlist/${toRemove.json.id}`);
  const badId = await send(admin.cookie, "DELETE", "/api/v1/admin/allowlist/not-an-id");
  check("I3 again or a bad id → 404", again.status === 404 && badId.status === 404);
  const removeSigned = await send(admin.cookie, "DELETE", `/api/v1/admin/allowlist/${added.json.id}`);
  const signedUser = await db.collection("user").findOne({ email: newEmail.toLowerCase() });
  check("removing a signed-up invite leaves the account alone", removeSigned.status === 200 && signedUser?.status === "active" && (await logIn(newEmail.toLowerCase(), "wrong-password-x")).status === 401);

  const page1 = await api(admin.cookie, `/api/v1/admin/allowlist?q=f34-e2e-&limit=2`);
  const page2 = await api(admin.cookie, `/api/v1/admin/allowlist?q=f34-e2e-&limit=2&cursor=${page1.json.nextCursor}`);
  const page3 = page2.json.nextCursor ? await api(admin.cookie, `/api/v1/admin/allowlist?q=f34-e2e-&limit=2&cursor=${page2.json.nextCursor}`) : { json: { items: [], nextCursor: null } };
  const allIds = [...(page1.json.items ?? []), ...(page2.json.items ?? []), ...(page3.json.items ?? [])].map((e: Json) => e.id);
  check("I1 paging: 5 test invites in pages of 2, newest first, no repeats", allIds.length === 5 && new Set(allIds).size === 5 && page3.json.nextCursor === null, `${allIds.length}`);
  const foreign = await api(admin.cookie, `/api/v1/admin/allowlist?q=other&cursor=${page1.json.nextCursor}`);
  check("a cursor used with another search → 400", foreign.status === 400);

  // ---------- I4 / I5 ----------
  const byName = await api(admin.cookie, `/api/v1/admin/users?q=sameer`);
  const byEmail = await api(admin.cookie, `/api/v1/admin/users?q=${encodeURIComponent(`f34-e2e-suspend-${tag}`)}`);
  check("I4 search by name prefix (case-insensitive) and by email prefix", byName.json.items?.some((u: Json) => u.id === s.id.toHexString()) && byEmail.json.items?.length === 1 && byEmail.json.items[0].email === s.email);
  const badStatus = await api(admin.cookie, "/api/v1/admin/users?status=banned");
  check("I4 status must be active, suspended or deleting → else 400", badStatus.status === 400);
  const detailMissing = await api(admin.cookie, `/api/v1/admin/users/${new ObjectId().toHexString()}`);
  check("I5 unknown user or a bad id → 404", detailMissing.status === 404 && (await api(admin.cookie, "/api/v1/admin/users/zzz")).status === 404);

  // ---------- I6 suspend ----------
  const ps = await seedProject(s.id, "Sameer's video / F34 e2e");
  check("S connects Instagram (stand-in)", (await connectAs(s, `s${tag}`)).startsWith("/settings?instagram=connected"));
  const connection = await db.collection("instagramConnections").findOne({ ownerId: s.id });
  const caption = `F34 scheduled ${tag}`;
  const sched = await send(
    s.cookie,
    "POST",
    `/api/v1/projects/${ps.projectId}/posts`,
    { mode: "scheduled", renderId: ps.renderId, mp4Sha256: MP4, connectionId: connection!._id.toHexString(), caption, expectedStateVersion: (await db.collection<ProjectDocument>("projects").findOne({ _id: new ObjectId(ps.projectId) }))!.stateVersion, scheduledAt: allowedTime() },
    { "idempotency-key": key() },
  );
  const postId: string = sched.json.post?.id ?? "";
  check("S schedules a post (H2)", (sched.status === 201 || sched.status === 202) && postId !== "", `${sched.status}`);
  const scheduled = (await postDoc(postId))!;
  const runningJob = new ObjectId();
  await db.collection("jobs").insertOne({ _id: runningJob, ownerId: s.id, projectId: new ObjectId(ps.projectId), type: "plan", state: "running", cancelRequestedAt: null, idempotencyKey: `f34-e2e-${tag}`, attempt: 1, progress: { stage: "plan", percent: 10, message: "" }, stages: [], createdAt: new Date(), updatedAt: new Date() });
  const second = await logIn(s.email, s.password);
  check("S is logged in on two browsers", second.status === 200 && (await sessionsOf(s)) === 2);

  const noReason = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${s.id.toHexString()}`, { status: "suspended" });
  const blankReason = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${s.id.toHexString()}`, { status: "suspended", reason: "   " });
  check("I6 suspend without a reason → 400, nothing changed", noReason.status === 400 && blankReason.status === 400 && (await userOf(s))?.status === "active");
  const reason = "Repeated attempts to generate unsafe content";
  const suspended = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${s.id.toHexString()}`, { status: "suspended", reason });
  check("I6 suspend → 200 AdminUser with status suspended", suspended.status === 200 && suspended.json.status === "suspended" && suspended.json.id === s.id.toHexString(), `${suspended.status} ${JSON.stringify(suspended.json).slice(0, 120)}`);
  check("suspend: every session deleted; both browsers → 401", (await sessionsOf(s)) === 0 && (await me(s.cookie)) === 401 && (await me(second.cookie)) === 401);
  const afterPost = (await postDoc(postId))!;
  const afterJob = await db.collection("jobs").findOne({ _id: scheduled.jobId! });
  check("suspend: the scheduled post → approval_invalidated (account_suspended), its waiting job → cancelled", afterPost.state === "approval_invalidated" && afterPost.invalidatedReason === "account_suspended" && afterJob?.state === "cancelled", `${afterPost.state} ${afterPost.invalidatedReason} ${afterJob?.state}`);
  check("suspend: a running job is asked to stop (cancelRequestedAt)", (await db.collection("jobs").findOne({ _id: runningJob }))?.cancelRequestedAt instanceof Date);
  const suspendAudit = await audits({ action: "user.suspended", "subject.id": s.id });
  check("audit user.suspended by the admin with the reason", suspendAudit.length === 1 && suspendAudit[0]?.actorId?.equals(admin.id) && suspendAudit[0]?.data?.reason === reason);
  const suspendedLogin = await logIn(s.email, s.password);
  check(
    "log in → 403 ACCOUNT_SUSPENDED 'Your account is suspended. Contact us at <contact email>.', no session",
    suspendedLogin.status === 403 && suspendedLogin.code === "ACCOUNT_SUSPENDED" && /^Your account is suspended\. Contact us at [^\s@]+@[^\s@]+\.[a-z]+\.$/.test(suspendedLogin.message) && suspendedLogin.cookie === "" && (await sessionsOf(s)) === 0,
    `${suspendedLogin.status} ${suspendedLogin.code}`,
  );
  const sDetail = await api(admin.cookie, `/api/v1/admin/users/${s.id.toHexString()}`);
  check("I5 shows the suspension reason, usage, login, last jobs", sDetail.status === 200 && sDetail.json.suspension?.reason === reason && sDetail.json.usage?.videosToday?.limit === 3 && sDetail.json.recentJobs?.length >= 2 && sDetail.json.instagramUsername === `e2e_s${tag}`);
  const twice = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${s.id.toHexString()}`, { status: "suspended", reason: "again" });
  check("suspending again → 200, unchanged (no second audit)", twice.status === 200 && (await audits({ action: "user.suspended", "subject.id": s.id })).length === 1);

  // The post is NOT published when its time comes (forced to wake now by the TEST).
  await posts().updateOne({ _id: afterPost._id }, { $set: { scheduledAt: new Date(Date.now() + 3000) } });
  await wakeSoon(postId);
  await sleep(12_000);
  check("at its time the suspended user's post is NOT published, nothing sent to Instagram", (await postDoc(postId))?.state === "approval_invalidated" && (await fakeIg().countDocuments({ kind: { $in: ["container", "media"] }, caption })) === 0, `${(await postDoc(postId))?.state}`);

  // ---------- refused: publishing, self, deleting ----------
  const pp = await seedProject(p.id, "Pooja's video / F34 e2e");
  await posts().insertOne({ _id: new ObjectId(), ownerId: p.id, projectId: new ObjectId(pp.projectId), state: "publishing", publishKey: `f34-e2e-flying-${tag}`, createdAt: new Date(), updatedAt: new Date() } as unknown as PostDocument);
  const busy = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${p.id.toHexString()}`, { status: "suspended", reason: "test" });
  check(
    "suspend while a post is publishing → 409 post_publishing with the plain message; still active and logged in",
    busy.status === 409 && busy.json.error?.details?.reason === "post_publishing" && busy.json.error?.message === "A post is being published to Instagram right now. Please try again in a few minutes." && (await userOf(p))?.status === "active" && (await me(p.cookie)) === 200,
    `${busy.status}`,
  );
  const self = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${admin.id.toHexString()}`, { status: "suspended", reason: "test" });
  check("suspending your own account → 409 self 'You can't suspend your own account.'", self.status === 409 && self.json.error?.details?.reason === "self" && self.json.error?.message === "You can't suspend your own account." && (await userOf(admin))?.status === "active");

  // ---------- reactivate ----------
  await db.collection("user").updateOne({ _id: s.id }, { $set: { lockedUntil: new Date(Date.now() + 10 * 60_000), failedLoginCount: 12 } });
  const reactivated = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${s.id.toHexString()}`, { status: "active" });
  const sAfter = await userOf(s);
  check("I6 reactivate → active, login lock cleared, audit user.reactivated", reactivated.status === 200 && sAfter?.status === "active" && sAfter?.lockedUntil === null && sAfter?.failedLoginCount === 0 && (await audits({ action: "user.reactivated", "subject.id": s.id })).length === 1);
  const sBack = await logIn(s.email, s.password);
  check("after reactivate S can log in; the post stays approval_invalidated (approve again)", sBack.status === 200 && (await postDoc(postId))?.state === "approval_invalidated");

  // ---------- restore a deleting account ----------
  const deleted = await send(d.cookie, "DELETE", "/api/v1/me", { password: d.password, confirm: "DELETE" }, { "idempotency-key": key() });
  check("D deletes the account (B3) → 202, deleting", deleted.status === 202 && (await userOf(d))?.status === "deleting", `${deleted.status}`);
  const suspendDeleting = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${d.id.toHexString()}`, { status: "suspended", reason: "x" });
  check("suspending a deleting account → 409 deleting", suspendDeleting.status === 409 && suspendDeleting.json.error?.details?.reason === "deleting");
  const dDetail = await api(admin.cookie, `/api/v1/admin/users/${d.id.toHexString()}`);
  check("I5 for a deleting account: 30 days left to restore, canRestore", dDetail.json.status === "deleting" && dDetail.json.deletion?.daysLeft === 30 && dDetail.json.deletion?.canRestore === true, JSON.stringify(dDetail.json.deletion));
  const deletingList = await api(admin.cookie, `/api/v1/admin/users?status=deleting`);
  check("I4 status=deleting lists D", deletingList.json.items?.some((u: Json) => u.id === d.id.toHexString()) && deletingList.json.items.every((u: Json) => u.status === "deleting"));
  const request = await db.collection("deletionRequests").findOne({ ownerId: d.id, status: "pending" });
  const restoredD = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${d.id.toHexString()}`, { status: "active" });
  const restoreAudit = await audits({ action: "account.restored", "subject.id": d.id });
  check(
    "I6 restore before eraseAfter → active, request cancelled, audit account.restored via admin by the admin",
    restoredD.status === 200 && (await userOf(d))?.status === "active" && (await db.collection("deletionRequests").findOne({ _id: request!._id }))?.status === "cancelled" && restoreAudit.length === 1 && restoreAudit[0]?.data?.via === "admin" && restoreAudit[0]?.actorId?.equals(admin.id),
    `${restoredD.status}`,
  );
  const dBack = await logIn(d.email, d.password);
  check("after the restore D can log in", dBack.status === 200);
  d.cookie = dBack.cookie;
  const deletedAgain = await send(d.cookie, "DELETE", "/api/v1/me", { password: d.password, confirm: "DELETE" }, { "idempotency-key": key() });
  const pending2 = await db.collection("deletionRequests").findOne({ ownerId: d.id, status: "pending" });
  await db.collection("deletionRequests").updateOne({ _id: pending2!._id }, { $set: { eraseAfter: new Date(Date.now() - 60_000) } });
  const tooLate = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${d.id.toHexString()}`, { status: "active" });
  const lateDetail = await api(admin.cookie, `/api/v1/admin/users/${d.id.toHexString()}`);
  check(
    "after eraseAfter: restore → 409 INVALID_STATE erase_due, still deleting; I5 says 0 days, canRestore false",
    deletedAgain.status === 202 && tooLate.status === 409 && tooLate.json.error?.details?.reason === "erase_due" && (await userOf(d))?.status === "deleting" && lateDetail.json.deletion?.daysLeft === 0 && lateDetail.json.deletion?.canRestore === false,
    `${tooLate.status} ${tooLate.json.error?.details?.reason}`,
  );

  // TEST-ONLY tidy-up: D's request is due again in 30 days, so a later e2e's daily run (F33) doesn't erase D.
  await db.collection("deletionRequests").updateOne({ _id: pending2!._id }, { $set: { eraseAfter: new Date(Date.now() + 30 * 86_400_000) } });

  // ---------- API costs (seeded rows in a past month, June 2026, India time) ----------
  await clearLimits();
  const june = (day: number, hour = 6) => new Date(Date.UTC(2026, 5, day, hour, 0, 0));
  const row = (o: Record<string, unknown>) => ({ schemaVersion: 1, status: "final", outcome: "ok", latencyMs: 1000, estCostInr: 0, units: { promptTokens: 0, outputTokens: 0, characters: 0, renderSeconds: 0 }, ...o });
  await db.collection("providerUsage").insertMany([
    row({ ownerId: c.id, provider: "gemini", operation: "plan", model: "gemini-3.6-flash", units: { promptTokens: 10_000, outputTokens: 2_000, characters: 0, renderSeconds: 0 }, at: june(10) }),
    row({ ownerId: c.id, provider: "gemini", operation: "revise", model: "gemini-3.6-flash", status: "failed", outcome: "busy", errorCode: "transient 503 UNAVAILABLE", at: june(11) }),
    row({ ownerId: admin.id, provider: "gemini", operation: "brainstorm", model: "gemini-3.1-flash-lite", units: { promptTokens: 1_000, outputTokens: 500, characters: 0, renderSeconds: 0 }, at: june(12) }),
    row({ ownerId: c.id, provider: "gemini", operation: "caption", model: "gemini-unknown-9", units: { promptTokens: 100, outputTokens: 100, characters: 0, renderSeconds: 0 }, at: june(13) }),
    row({ ownerId: c.id, provider: "elevenlabs", operation: "tts_with_timestamps", model: "eleven_multilingual_v2", estCostInr: 2.5, units: { promptTokens: 0, outputTokens: 0, characters: 1_500, renderSeconds: 0 }, at: june(14) }),
    row({ ownerId: c.id, provider: "meta", operation: "media_publish", model: "graph", at: june(15) }),
    row({ anonymized: true, provider: "gemini", operation: "plan", model: "gemini-3.6-flash", units: { promptTokens: 20_000, outputTokens: 4_000, characters: 0, renderSeconds: 0 }, at: june(16) }),
    // Outside June (31 May 23:00 IST and 1 July 00:30 IST): never counted for June.
    row({ ownerId: c.id, provider: "gemini", operation: "plan", model: "gemini-3.6-flash", units: { promptTokens: 999_999, outputTokens: 0, characters: 0, renderSeconds: 0 }, at: new Date("2026-05-31T17:30:00Z") }),
    row({ ownerId: c.id, provider: "gemini", operation: "plan", model: "gemini-3.6-flash", units: { promptTokens: 999_999, outputTokens: 0, characters: 0, renderSeconds: 0 }, at: new Date("2026-06-30T19:00:00Z") }),
  ]);
  for (const dayOf of [20, 21]) {
    await db.collection<RenderDocument>("renders").insertOne(renderDoc(c.id, new ObjectId(), new ObjectId(), new ObjectId(), june(dayOf)));
  }
  const RATE = 92.05;
  const flash = (inT: number, outT: number) => ((inT / 1e6) * 0.75 + (outT / 1e6) * 3.75) * RATE;
  const lite = (inT: number, outT: number) => ((inT / 1e6) * 0.25 + (outT / 1e6) * 1.5) * RATE;
  const voice = (chars: number) => chars * (6 / 30_000) * RATE;
  const cGemini = flash(10_000, 2_000);
  const anonGemini = flash(20_000, 4_000);
  const adminGemini = lite(1_000, 500);
  const cVoice = voice(1_500);
  const geminiTotal = cGemini + anonGemini + adminGemini;

  const summary = await api(admin.cookie, "/api/v1/admin/costs?period=2026-06");
  const prov = (name: string) => (summary.json.providers ?? []).find((x: Json) => x.provider === name) as Json | undefined;
  const g = prov("gemini");
  const e = prov("elevenlabs");
  const m = prov("meta");
  const r = prov("vercel-sandbox");
  check("I13 period 2026-06 = the IST month (31 May 18:30 UTC → 30 Jun 18:30 UTC)", summary.status === 200 && summary.json.period?.from === "2026-05-31T18:30:00.000Z" && summary.json.period?.to === "2026-06-30T18:30:00.000Z", `${summary.status}`);
  check(
    "I13 Gemini: 5 calls, 1 failed, tokens summed, paid now ₹0, on paid plans = the price list, 1 call price unknown",
    g?.calls === 5 && g?.failedCalls === 1 && g?.units?.promptTokens === 31_100 && g?.units?.outputTokens === 6_600 && g?.paidNowInr === 0 && close(g?.onPaidPlansInr, Math.round(geminiTotal * 100) / 100) && g?.unpricedCalls === 1,
    JSON.stringify(g).slice(0, 220),
  );
  const op = (name: string) => (g?.byOperation ?? []).find((x: Json) => x.operation === name) as Json | undefined;
  check(
    "I13 Gemini split: storyboard 2 calls (one of a deleted user), changes 1 failed, brainstorm 1, caption 1 price unknown",
    op("plan")?.calls === 2 && close(op("plan")?.onPaidPlansInr, Math.round((cGemini + anonGemini) * 100) / 100) && op("revise")?.failedCalls === 1 && op("brainstorm")?.calls === 1 && op("caption")?.unpricedCalls === 1,
  );
  check("I13 ElevenLabs: 1 call, 1,500 characters, paid now ₹2.50, on paid plans = Starter rate", e?.calls === 1 && e?.units?.characters === 1_500 && e?.paidNowInr === 2.5 && close(e?.onPaidPlansInr, Math.round(cVoice * 100) / 100), JSON.stringify(e).slice(0, 160));
  check("I13 Meta: 1 call, ₹0; rendering: ₹0", m?.calls === 1 && m?.paidNowInr === 0 && m?.onPaidPlansInr === 0 && r?.paidNowInr === 0);
  const expectedTotal = Math.round(geminiTotal * 100) / 100 + Math.round(cVoice * 100) / 100;
  check(
    "I13 totals: 7 calls, paid now ₹2.50, on paid plans = Gemini + voice, 2 videos, per video = total / 2",
    summary.json.totals?.calls === 7 && summary.json.totals?.paidNowInr === 2.5 && close(summary.json.totals?.onPaidPlansInr, expectedTotal) && summary.json.totals?.videos === 2 && close(summary.json.totals?.perVideo?.onPaidPlansInr, Math.round((expectedTotal / 2) * 100) / 100) && summary.json.totals?.unpricedCalls === 1,
    JSON.stringify(summary.json.totals),
  );
  check("I13 the price list facts are shown (checked date, ₹ per $, ElevenLabs Starter)", summary.json.priceList?.usdToInr === RATE && summary.json.priceList?.elevenLabsPlan === "Starter" && /^\d{4}-\d{2}-\d{2}$/.test(summary.json.priceList?.checkedOn ?? ""));

  const perUser = await api(admin.cookie, "/api/v1/admin/costs/users?period=2026-06");
  const items = (perUser.json.items ?? []) as Json[];
  const cRow = items.find((x) => x.userId === c.id.toHexString());
  const deletedRow = items.find((x) => x.deleted === true);
  const adminRow = items.find((x) => x.userId === admin.id.toHexString());
  check(
    "I14 creator: 2 videos, Gemini + voice on paid plans, 1 unknown, paid now ₹2.50, per video = total / 2",
    cRow?.videos === 2 && close(cRow?.gemini?.onPaidPlansInr, Math.round(cGemini * 100) / 100) && cRow?.gemini?.unpricedCalls === 1 && close(cRow?.voice?.onPaidPlansInr, Math.round(cVoice * 100) / 100) && cRow?.total?.paidNowInr === 2.5 && close(cRow?.perVideo?.onPaidPlansInr, Math.round(((cGemini + cVoice) / 2) * 100) / 100),
    JSON.stringify(cRow).slice(0, 240),
  );
  check("I14 the erased account's usage is one 'Deleted user' row (no email), still counted", deletedRow?.email === null && deletedRow?.userId === null && close(deletedRow?.total?.onPaidPlansInr, Math.round(anonGemini * 100) / 100) && deletedRow?.perVideo === null);
  check("I14 admin row (brainstorm), sorted by the total on paid plans", close(adminRow?.gemini?.onPaidPlansInr, Math.round(adminGemini * 100) / 100) && items.every((x, i) => i === 0 || items[i - 1]!.total.onPaidPlansInr >= x.total.onPaidPlansInr) && items.length === 3, `${items.length}`);

  const log1 = await api(admin.cookie, "/api/v1/admin/costs/calls?provider=gemini&period=2026-06&limit=3");
  const log2 = await api(admin.cookie, `/api/v1/admin/costs/calls?provider=gemini&period=2026-06&limit=3&cursor=${log1.json.nextCursor}`);
  const logItems = [...(log1.json.items ?? []), ...(log2.json.items ?? [])] as Json[];
  check("I15 Gemini call log: 5 calls in pages of 3, newest first", logItems.length === 5 && log2.json.nextCursor === null && logItems.every((x, i) => i === 0 || logItems[i - 1]!.at >= x.at), `${logItems.length}`);
  const anonItem = logItems.find((x) => x.user === null);
  const unknownItem = logItems.find((x) => x.model === "gemini-unknown-9");
  const failedItem = logItems.find((x) => x.status === "failed");
  check("I15 rows: the deleted user's row has no user, the unknown model's ₹ is null (price unknown), the failed one has its errorCode", anonItem !== undefined && unknownItem?.onPaidPlansInr === null && failedItem?.errorCode === "transient 503 UNAVAILABLE" && logItems.find((x) => x.user?.email === c.email) !== undefined);
  const allowedKeys = "at,errorCode,id,latencyMs,model,onPaidPlansInr,operation,outcome,paidNowInr,status,units,user";
  check("I15 rows hold metadata only (exactly these fields; never creator text)", logItems.every((x) => Object.keys(x).sort().join() === allowedKeys));
  const metaLog = await api(admin.cookie, "/api/v1/admin/costs/calls?provider=meta&period=2026-06");
  check("I15 Meta log: 1 call", metaLog.json.items?.length === 1 && metaLog.json.items[0].onPaidPlansInr === 0);
  const badProvider = await api(admin.cookie, "/api/v1/admin/costs/calls?provider=openai");
  const badPeriod = await api(admin.cookie, "/api/v1/admin/costs?period=2099-01");
  const foreignCursor = await api(admin.cookie, `/api/v1/admin/costs/calls?provider=elevenlabs&period=2026-06&cursor=${log1.json.nextCursor}`);
  check("bad provider, a future month, a cursor of another log → 400", badProvider.status === 400 && badPeriod.status === 400 && foreignCursor.status === 400);

  // Cost this month on the users list.
  await db.collection("providerUsage").insertOne(row({ ownerId: c.id, provider: "elevenlabs", operation: "tts_with_timestamps", model: "eleven_multilingual_v2", estCostInr: 1, units: { promptTokens: 0, outputTokens: 0, characters: 1_000, renderSeconds: 0 }, at: new Date() }));
  const cList = await api(admin.cookie, `/api/v1/admin/users?q=${encodeURIComponent(c.email)}`);
  const cUser = cList.json.items?.[0] as Json | undefined;
  check(
    "I4 cost this month: paid now ₹1.00, on paid plans = 1,000 characters at the Starter rate; Instagram none; projects 0",
    cUser?.estCostInrThisMonth === 1 && cUser?.costThisMonth?.paidNowInr === 1 && close(cUser?.costThisMonth?.onPaidPlansInr, Math.round(voice(1_000) * 100) / 100) && cUser?.instagramUsername === null && cUser?.projectCount === 0,
    JSON.stringify(cUser).slice(0, 200),
  );

  await roles({ admin, c });

  console.log(`\n${passes} passed, ${failures} failed`);
}

/** Round 2 (founder 2026-12-02): the Manager role, I16, the staff rules, the screens and the S1 race. */
async function roles({ admin, c }: { admin: Tester; c: Tester }): Promise<void> {
  await clearLimits();
  const m = await signUp("manager", "Mira Manager");
  const m2 = await signUp("manager2", "Mohan Second");
  const v = await signUp("victim", "Vikram Creator");
  const roleOf = async (t: Tester) => (await userOf(t))?.role as string | undefined;
  const putRole = (cookie: string, userId: string, role: string) => send(cookie, "PUT", `/api/v1/admin/users/${userId}/role`, { role });
  const idOf = (t: Tester) => t.id.toHexString();
  const STAFF_MESSAGE = "This is an admin or manager account. Change their role to Creator first.";

  // ---------- I16: an admin makes a creator a manager ----------
  check("before: the future manager gets the normal 404 on /admin", (await get(m.cookie, "/admin")).status === 404);
  const promote = await putRole(admin.cookie, idOf(m), "manager");
  const roleAudit = await audits({ action: "user.role_changed", "subject.id": m.id });
  check(
    "I16 admin makes a creator a manager → 200 AdminUser role manager; audit user.role_changed { from creator, to manager } by the admin, without the email",
    promote.status === 200 && promote.json.role === "manager" && (await roleOf(m)) === "manager" && roleAudit.length === 1 && roleAudit[0]?.data?.from === "creator" && roleAudit[0]?.data?.to === "manager" && roleAudit[0]?.actorId?.equals(admin.id) && !JSON.stringify(roleAudit[0]).includes(m.email),
    `${promote.status} ${JSON.stringify(promote.json).slice(0, 120)}`,
  );
  const same = await putRole(admin.cookie, idOf(m), "manager");
  check("I16 the same role again → 200, unchanged, no second audit entry", same.status === 200 && same.json.role === "manager" && (await audits({ action: "user.role_changed", "subject.id": m.id })).length === 1);
  const badRole = await putRole(admin.cookie, idOf(m), "owner");
  const extraField = await send(admin.cookie, "PUT", `/api/v1/admin/users/${idOf(m)}/role`, { role: "admin", status: "active" });
  const missing = await putRole(admin.cookie, new ObjectId().toHexString(), "manager");
  check("I16 unknown role or an extra field → 400; unknown user → 404", badRole.status === 400 && extraField.status === 400 && missing.status === 404 && (await roleOf(m)) === "manager");
  const selfRole = await putRole(admin.cookie, idOf(admin), "creator");
  check("I16 your own role → 409 INVALID_STATE self 'You can't change your own role.', still admin", selfRole.status === 409 && selfRole.json.error?.details?.reason === "self" && selfRole.json.error?.message === "You can't change your own role." && (await roleOf(admin)) === "admin");

  // ---------- the manager, on the next request (same session, no new log in) ----------
  const mPage = await get(m.cookie, "/admin");
  const mDash = await get(m.cookie, "/dashboard");
  check("manager: /admin opens on the next load (same session): heading Admin, the form, the Admin link", mPage.status === 200 && mPage.text.includes("Invite someone") && mPage.text.includes("Admin ·") && mDash.text.includes('href="/admin"'));
  const [mUsersTab, mCostsTab] = [await get(m.cookie, "/admin?tab=users"), await get(m.cookie, "/admin?tab=costs")];
  check("manager: the Users and API costs tabs render", mUsersTab.status === 200 && mUsersTab.text.includes("Cost this month") && mCostsTab.status === 200 && mCostsTab.text.includes("Call log"));

  const mEmail = `f34-mgr-invite-${tag}@example.com`;
  const mAdd = await send(m.cookie, "POST", "/api/v1/admin/allowlist", { email: mEmail, note: "added by a manager" });
  const mFind = await api(m.cookie, `/api/v1/admin/allowlist?q=${encodeURIComponent(mEmail)}`);
  const mRemove = await send(m.cookie, "DELETE", `/api/v1/admin/allowlist/${mAdd.json.id}`);
  check(
    "manager: invite list add (invitedBy = the manager, audit by the manager), search, remove",
    mAdd.status === 201 && mAdd.json.invitedBy === idOf(m) && mFind.json.items?.length === 1 && mRemove.status === 200 && (await audits({ action: "allowlist.added", actorId: m.id })).length === 1,
    `${mAdd.status} ${mRemove.status}`,
  );

  const mUsers = await api(m.cookie, `/api/v1/admin/users?q=${encodeURIComponent(v.email)}`);
  const mDetail = await api(m.cookie, `/api/v1/admin/users/${idOf(v)}`);
  check("manager: users list and detail", mUsers.status === 200 && mUsers.json.items?.[0]?.id === idOf(v) && mDetail.status === 200 && mDetail.json.role === "creator");

  const mSuspend = await send(m.cookie, "PATCH", `/api/v1/admin/users/${idOf(v)}`, { status: "suspended", reason: "Manager e2e test" });
  check(
    "manager: suspend a creator → 200 suspended, audit by the manager, the creator logged out",
    mSuspend.status === 200 && mSuspend.json.status === "suspended" && (await audits({ action: "user.suspended", "subject.id": v.id }))[0]?.actorId?.equals(m.id) && (await me(v.cookie)) === 401,
    `${mSuspend.status}`,
  );
  const promoteSuspended = await putRole(admin.cookie, idOf(v), "manager");
  check(
    "I16 promoting a suspended account → 409 INVALID_STATE not_active, still a creator, no audit entry",
    promoteSuspended.status === 409 &&
      promoteSuspended.json.error?.details?.reason === "not_active" &&
      promoteSuspended.json.error?.message === "Only an active account can be made a manager or admin." &&
      (await roleOf(v)) === "creator" &&
      (await audits({ action: "user.role_changed", "subject.id": v.id })).length === 0,
    `${promoteSuspended.status}`,
  );
  const mReactivate = await send(m.cookie, "PATCH", `/api/v1/admin/users/${idOf(v)}`, { status: "active" });
  const vBack = await logIn(v.email, v.password);
  check("manager: reactivate the creator → 200 active, can log in", mReactivate.status === 200 && (await userOf(v))?.status === "active" && vBack.status === 200);
  v.cookie = vBack.cookie;
  const vDelete = await send(v.cookie, "DELETE", "/api/v1/me", { password: v.password, confirm: "DELETE" }, { "idempotency-key": key() });
  await db.collection("user").updateOne({ _id: v.id }, { $set: { lockedUntil: new Date(Date.now() + 10 * 60_000), failedLoginCount: 7 } });
  const mRestore = await send(m.cookie, "PATCH", `/api/v1/admin/users/${idOf(v)}`, { status: "active" });
  const vAfter = await userOf(v);
  check(
    "manager: restore a deleting creator → 200 active, the login lock cleared too (review N2), audit account.restored by the manager",
    vDelete.status === 202 && mRestore.status === 200 && vAfter?.status === "active" && vAfter?.lockedUntil === null && vAfter?.failedLoginCount === 0 && (await audits({ action: "account.restored", "subject.id": v.id }))[0]?.actorId?.equals(m.id),
    `${vDelete.status} ${mRestore.status}`,
  );

  const [mSummary, mPerUser, mCalls] = [
    await api(m.cookie, "/api/v1/admin/costs?period=2026-06"),
    await api(m.cookie, "/api/v1/admin/costs/users?period=2026-06"),
    await api(m.cookie, "/api/v1/admin/costs/calls?provider=gemini&period=2026-06"),
  ];
  check(
    "manager: API costs: summary (per video carries the 1 unpriced call, review S3), per user (truncated false, N3), call log",
    mSummary.status === 200 && mSummary.json.totals?.calls === 7 && mSummary.json.totals?.perVideo?.unpricedCalls === 1 && mPerUser.status === 200 && mPerUser.json.truncated === false && mCalls.status === 200 && mCalls.json.items?.length === 5,
    JSON.stringify(mSummary.json.totals?.perVideo),
  );

  const mOnRole = await putRole(m.cookie, idOf(c), "manager");
  const mOwnRole = await putRole(m.cookie, idOf(m), "admin");
  check(
    "manager on I16 → 403 FORBIDDEN admin_only 'Only an admin can do this.' (their own role too); nothing changed",
    mOnRole.status === 403 && mOnRole.json.error?.code === "FORBIDDEN" && mOnRole.json.error?.details?.reason === "admin_only" && mOnRole.json.error?.message === "Only an admin can do this." && mOwnRole.status === 403 && (await roleOf(c)) === "creator" && (await roleOf(m)) === "manager",
  );
  const cOnRole = await putRole(c.cookie, idOf(c), "admin");
  check("a creator on I16 → 403 admin_only 'You don't have access to this page.'", cOnRole.status === 403 && cOnRole.json.error?.message === "You don't have access to this page." && (await roleOf(c)) === "creator");

  // ---------- the page itself, in Remotion's headless Chrome ----------
  const browser = await openBrowser("chrome", { logLevel: "error" });
  try {
    const page = await browser.newPage({ context: () => null, logLevel: "error", indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    // Remotion types only the commands it uses itself; these are standard Chrome DevTools commands.
    const cdp = page._client() as unknown as { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> };
    const as = async (t: Tester) => {
      await cdp.send("Network.clearBrowserCookies");
      await cdp.send("Network.setCookie", { name: t.cookie.slice(0, t.cookie.indexOf("=")), value: t.cookie.slice(t.cookie.indexOf("=") + 1), domain: "localhost", path: "/" });
    };
    type BrowserPage = typeof page;
    const js = (p: BrowserPage, expr: string) => p.evaluate(`(() => { try { return ${expr}; } catch { return null; } })()`) as Promise<unknown>;
    const until = async (p: BrowserPage, expr: string, ms = 15_000): Promise<unknown> => {
      const end = Date.now() + ms;
      for (;;) {
        const value = await js(p, expr);
        if (value) return value;
        if (Date.now() > end) return null;
        await sleep(150);
      }
    };
    const press = async (k: "Escape" | "Tab") => {
      const code = k === "Escape" ? 27 : 9;
      for (const type of ["rawKeyDown", "keyUp"] as const) await cdp.send("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
    };
    /** /admin → Users, then the row of this email (clicked again until the page has hydrated). */
    const openUser = async (email: string): Promise<boolean> => {
      await page.goto({ url: `${base}/admin?tab=users`, timeout: 30_000 });
      const q = JSON.stringify(email);
      for (let i = 0; i < 60; i++) {
        await js(page, `(() => { const row = [...document.querySelectorAll('[data-testid="user-row"]')].find((r) => r.textContent.includes(${q})); row?.querySelector("button")?.click(); return true; })()`);
        if (await js(page, `(() => { const d = document.querySelector('[data-testid="user-detail"]'); return !!d && d.textContent.includes(${q}) && !!d.querySelector('[data-testid="user-actions"]'); })()`)) return true;
        await sleep(250);
      }
      return false;
    };
    const testid = `document.activeElement?.dataset?.testid`;

    await as(admin);
    const ownOpen = await openUser(admin.email);
    check(
      "UI (admin): your own row: the Role control is disabled with 'You can't change your own role.'",
      ownOpen && (await js(page, `document.querySelector('[data-testid="role-select"]')?.disabled === true && document.querySelector('[data-testid="user-role"]').textContent.includes("You can't change your own role.")`)) === true,
    );
    const m2Open = await openUser(m2.email);
    await js(page, `(() => { const s = document.querySelector('[data-testid="role-select"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(s, "manager"); s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    await until(page, `document.querySelector('[data-testid="role-open"]')?.disabled === false`);
    await js(page, `(() => { document.querySelector('[data-testid="role-open"]').click(); return true; })()`);
    const dialogText = await until(page, `(() => { const d = document.querySelector('[data-testid="role-dialog"]'); return d?.open && d.matches(":modal") && ${testid} === "role-confirm" ? d.textContent : null; })()`);
    check(
      "UI (admin): Role → Manager → 'Change role' opens a modal confirm dialog, focus on its button: 'Make <name> (<email>) a Manager?' + what managers can do",
      m2Open && typeof dialogText === "string" && dialogText.includes(`Make Mohan Second (${m2.email}) a Manager?`) && dialogText.includes("They can't change roles."),
      typeof dialogText === "string" ? dialogText.slice(0, 140) : String(dialogText),
    );
    for (let i = 0; i < 5; i++) await press("Tab");
    const trapped = await js(page, `document.querySelector('[data-testid="role-dialog"]').contains(document.activeElement)`);
    await press("Escape");
    const escaped = await until(page, `!document.querySelector('[data-testid="role-dialog"]').open && ${testid} === "role-open"`);
    check("UI (admin): Tab stays inside the dialog; Esc closes it and focus goes back to 'Change role'; nothing changed", trapped === true && escaped === true && (await roleOf(m2)) === "creator");
    await js(page, `(() => { document.querySelector('[data-testid="role-open"]').click(); return true; })()`);
    await until(page, `${testid} === "role-confirm"`);
    await js(page, `(() => { document.querySelector('[data-testid="role-confirm"]').click(); return true; })()`);
    const doneText = await until(page, `${testid} === "user-done" ? document.activeElement.textContent : null`);
    const badge = await until(page, `[...document.querySelectorAll('[data-testid="user-row"]')].some((r) => r.textContent.includes(${JSON.stringify(m2.email)}) && r.querySelector('[data-testid="role-badge"]')?.textContent === "Manager")`);
    check(
      "UI (admin): confirm → m2 is a manager, focus on the result message '… is now a Manager.' (review N4), the Manager badge in the table",
      typeof doneText === "string" && doneText.includes(`${m2.email} is now a Manager.`) && badge === true && (await roleOf(m2)) === "manager",
      String(doneText),
    );
    const suspendOpen = await openUser(c.email);
    await js(page, `(() => { document.querySelector('[data-testid="suspend-open"]').click(); return true; })()`);
    const suspendFocus = await until(page, `document.querySelector('[data-testid="suspend-dialog"]')?.open && ${testid} === "suspend-reason"`);
    await press("Escape");
    const suspendBack = await until(page, `!document.querySelector('[data-testid="suspend-dialog"]').open && ${testid} === "suspend-open"`);
    check("UI (admin): the Suspend dialog: focus on the reason, Esc closes it and focus goes back to 'Suspend account'", suspendOpen && suspendFocus === true && suspendBack === true && (await userOf(c))?.status === "active");

    await as(m);
    const mcOpen = await openUser(c.email);
    check(
      "UI (manager): a creator's panel has Suspend but no Role control",
      mcOpen && (await js(page, `!document.querySelector('[data-testid="user-role"]') && !document.querySelector('[data-testid="role-select"]') && !!document.querySelector('[data-testid="suspend-open"]')`)) === true,
    );
    const maOpen = await openUser(admin.email);
    const note = await js(page, `document.querySelector('[data-testid="staff-note"]')?.textContent`);
    const adminBadge = await js(page, `[...document.querySelectorAll('[data-testid="user-row"]')].some((r) => r.textContent.includes(${JSON.stringify(admin.email)}) && r.querySelector('[data-testid="role-badge"]')?.textContent === "Admin")`);
    check(
      "UI (manager): an admin's panel: no Suspend, no Role control, 'Change their role to Creator first.' + 'Only an admin can change roles.'; the Admin badge",
      maOpen && typeof note === "string" && note.includes("Change their role to Creator first.") && note.includes("Only an admin can change roles.") && adminBadge === true && (await js(page, `!document.querySelector('[data-testid="suspend-open"]') && !document.querySelector('[data-testid="role-select"]')`)) === true,
      String(note),
    );

    // ---------- staff can't be suspended (by anyone) ----------
    await clearLimits();
    const mOnM2 = await send(m.cookie, "PATCH", `/api/v1/admin/users/${idOf(m2)}`, { status: "suspended", reason: "test" });
    const mOnAdmin = await send(m.cookie, "PATCH", `/api/v1/admin/users/${idOf(admin)}`, { status: "suspended", reason: "test" });
    const adminOnM2 = await send(admin.cookie, "PATCH", `/api/v1/admin/users/${idOf(m2)}`, { status: "suspended", reason: "test" });
    check(
      "a manager can't suspend another manager or an admin, and an admin can't suspend a manager → 409 INVALID_STATE staff 'Change their role to Creator first.'; nobody changed",
      [mOnM2, mOnAdmin, adminOnM2].every((r) => r.status === 409 && r.json.error?.details?.reason === "staff" && r.json.error?.message === STAFF_MESSAGE) &&
        (await userOf(m2))?.status === "active" &&
        (await userOf(admin))?.status === "active" &&
        (await audits({ action: "user.suspended", "subject.id": { $in: [m2.id, admin.id] } })).length === 0,
      [mOnM2, mOnAdmin, adminOnM2].map((r) => `${r.status} ${r.json.error?.details?.reason}`).join(", "),
    );

    // ---------- the admin demotes the manager → no access on the next request ----------
    const demote = await putRole(admin.cookie, idOf(m), "creator");
    const demoteAudit = await audits({ action: "user.role_changed", "subject.id": m.id });
    check("I16 the admin makes the manager a creator → 200, audit { from manager, to creator }", demote.status === 200 && demote.json.role === "creator" && demoteAudit.length === 2 && demoteAudit.some((a) => a.data?.from === "manager" && a.data?.to === "creator"));
    const afterPage = await get(m.cookie, "/admin");
    const afterApi = await api(m.cookie, "/api/v1/admin/users");
    const afterDash = await get(m.cookie, "/dashboard");
    check(
      "demoted: on the next load /admin is the normal 404 (no Admin title), the API 403 admin_only, still logged in (no logout), no Admin link",
      afterPage.status === 404 && !afterPage.text.includes("Admin ·") && !afterPage.text.includes("Invite list") && afterApi.status === 403 && afterApi.json.error?.details?.reason === "admin_only" && (await me(m.cookie)) === 200 && afterDash.status === 200 && !afterDash.text.includes('href="/admin"'),
      `${afterPage.status} ${afterApi.status}`,
    );

    // ---------- review S1: a slow answer that is no longer the latest is dropped ----------
    const now = new Date();
    await db.collection("providerUsage").insertMany([
      { schemaVersion: 1, ownerId: c.id, provider: "gemini", operation: "plan", model: "gemini-3.6-flash", status: "final", outcome: "ok", latencyMs: 1000, estCostInr: 0, units: { promptTokens: 1000, outputTokens: 100, characters: 0, renderSeconds: 0 }, at: now },
    ]);
    const race = await browser.newPage({ context: () => null, logLevel: "error", indent: false, pageIndex: 1, onBrowserLog: null, onLog: () => undefined });
    await race.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    await as(admin);
    // TEST-ONLY: in this page the Gemini call log answers 3 seconds late.
    await race.evaluateOnNewDocument(
      `(() => { const real = window.fetch; window.fetch = async (...a) => { const u = String(a[0]?.url ?? a[0]); if (u.includes("/api/v1/admin/costs/calls") && u.includes("provider=gemini")) await new Promise((r) => setTimeout(r, 3000)); return real(...a); }; })()`,
    );
    await race.goto({ url: `${base}/admin?tab=costs`, timeout: 30_000 });
    const pressed = await until(
      race,
      `(() => { const b = [...document.querySelectorAll('[aria-label="Service"] button')].find((x) => x.textContent === "ElevenLabs"); b?.click(); return b?.getAttribute("aria-pressed") === "true"; })()`,
    );
    await sleep(4500);
    const models = (await js(race, `[...document.querySelectorAll('[data-testid="call-row"]')].map((r) => r.children[3].textContent)`)) as string[] | null;
    check(
      "S1: the slow Gemini call log (asked first) is dropped after switching to ElevenLabs: only ElevenLabs calls are shown",
      pressed === true && Array.isArray(models) && models.length > 0 && models.every((x) => x.startsWith("eleven_")),
      JSON.stringify(models),
    );
    await race.close();

    // ---------- the last admin can't close their account (round 2 review SHOULD 1) ----------
    const LAST_ADMIN = "You're the only admin. Make someone else an admin first.";
    const dryDelete = cli(["delete-account", admin.email]);
    check(
      "ops delete-account (dry run) on the last admin: prints the warning, changes nothing",
      dryDelete.code === 0 && dryDelete.out.includes(`Warning: ${admin.email} is the only active admin.`) && dryDelete.out.includes("Nothing changed") && (await userOf(admin))?.status === "active",
      dryDelete.out.split("\n").find((l) => l.startsWith("Warning")) ?? "",
    );
    await clearLimits();
    const lastAdmin = await send(admin.cookie, "DELETE", "/api/v1/me", { password: admin.password, confirm: "DELETE" }, { "idempotency-key": key() });
    check(
      "B3 by the only active admin → 409 INVALID_STATE last_admin with the plain message; still active and logged in",
      lastAdmin.status === 409 && lastAdmin.json.error?.details?.reason === "last_admin" && lastAdmin.json.error?.message === LAST_ADMIN && (await userOf(admin))?.status === "active" && (await me(admin.cookie)) === 200,
      `${lastAdmin.status} ${lastAdmin.json.error?.details?.reason}`,
    );

    await as(admin);
    await page.goto({ url: `${base}/settings`, timeout: 30_000 });
    const dialogOpen = `document.querySelector('[data-testid="delete-dialog"]')?.open === true`;
    await until(page, `(() => { document.querySelector('[data-testid="delete-open"]')?.click(); return ${dialogOpen}; })()`);
    const pwFocus = await until(page, `${dialogOpen} && document.activeElement?.id === "delete-password"`);
    await press("Escape");
    const deleteBack = await until(page, `!(${dialogOpen}) && ${testid} === "delete-open"`);
    check("UI Settings → Delete account (review NICE 2): focus starts in the password field; Esc closes and focus goes back to the button", pwFocus === true && deleteBack === true);
    await js(page, `(() => { document.querySelector('[data-testid="delete-open"]').click(); return true; })()`);
    await until(page, `${dialogOpen} && document.activeElement?.id === "delete-password"`);
    await cdp.send("Input.insertText", { text: admin.password });
    await js(page, `(() => { document.getElementById("delete-confirm").focus(); return true; })()`);
    await cdp.send("Input.insertText", { text: "DELETE" });
    await clearLimits();
    await until(page, `document.querySelector('[data-testid="delete-confirm-button"]')?.disabled === false`);
    await js(page, `(() => { document.querySelector('[data-testid="delete-confirm-button"]').click(); return true; })()`);
    const shown = await until(page, `document.querySelector('[data-testid="delete-problem"]')?.textContent`);
    check("UI: the Delete account dialog shows 'You're the only admin. Make someone else an admin first.'; still active", shown === LAST_ADMIN && (await userOf(admin))?.status === "active", String(shown));

    await clearLimits();
    const secondAdmin = await putRole(admin.cookie, idOf(m2), "admin");
    const allowed = await send(admin.cookie, "DELETE", "/api/v1/me", { password: admin.password, confirm: "DELETE" }, { "idempotency-key": key() });
    check(
      "with a second active admin (m2 made an admin) the first admin's delete is allowed → 202 deleting",
      secondAdmin.status === 200 && secondAdmin.json.role === "admin" && allowed.status === 202 && (await userOf(admin))?.status === "deleting",
      `${secondAdmin.status} ${allowed.status}`,
    );
    const nowLast = await send(m2.cookie, "DELETE", "/api/v1/me", { password: m2.password, confirm: "DELETE" }, { "idempotency-key": key() });
    check("…and now m2 is the only active admin (the first one is deleting) → 409 last_admin", nowLast.status === 409 && nowLast.json.error?.details?.reason === "last_admin" && (await userOf(m2))?.status === "active");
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
