import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { addInvite, closeMongoClient, ensureIndexes, getDb, indexesForFeatures, readDbConfig, resetEmailDay, resetIdentifier } from "@bytereel/db";
import { openBrowser } from "@remotion/renderer";
import type { ObjectId } from "mongodb";
import { SITE } from "../../apps/web/lib/site";

/**
 * F35 end-to-end check over real HTTP ("Forgot password (email) + admin reset link") with the EMAIL STAND-IN:
 * the server runs with E2E_FAKE_EMAIL=1 and EMAIL_OUTBOX_DIR, so every email is written as files into the
 * outbox folder (ZERO calls to Resend; on bytereel_test the real Resend is refused anyway). No AI, no Instagram.
 *
 * It proves: the Log in link to /forgot-password; A7 answers a known and an unknown email the same (status,
 * body), only the known one gets an email (To, subject, the link in the text and HTML parts), audit
 * user.password_reset_email_sent without the token; the link page loads (read only); A6 sets the password,
 * deletes EVERY session, clears the login lock, deletes the link, audits user.password_reset via email; the old
 * password fails, the new one logs in; the link a second time → 400 INVALID_TOKEN (and the page shows the
 * invalid card); an expired link → invalid; one live link per user (a new email cancels the older link and the
 * admin's link); a suspended account can reset but still gets ACCOUNT_SUSPENDED; a deleting account gets no
 * email and no admin link (409), and closing an account (B3) deletes its open link; the limits (3 per email,
 * 10 per IP per hour, A6 5 per 15 minutes) and the daily cap (429 RESET_EMAIL_DAILY_LIMIT, only sent emails
 * count); a second server WITHOUT email settings answers 503 EMAIL_NOT_CONFIGURED and its page says so; I7: the
 * link once (201), a new one cancels the old one, I5 resetLink without the link, audit
 * user.password_reset_link_created, manager / creator 403 admin_only, your own account 409 self, deleting 409.
 * In Remotion's headless Chrome: the forgot → "Check your inbox" flow, the reset page (mismatch error, done,
 * then the invalid card), no sideways scroll at phone width, the admin's Create reset link dialog (focus, the
 * link once, Copy, Esc back to the button, the panel note), disabled on your own row, hidden for managers.
 *
 * TEMP FILES: never in /tmp. First, from the repo root: mkdir -p runs/.tmp && export TMPDIR="$PWD/runs/.tmp"
 * SAFETY: only the separate test database `bytereel_test` and ports 3230–3249.
 *   1. in apps/web:  npx next build
 *   2. in apps/web:  MONGODB_DB=bytereel_test BETTER_AUTH_URL=http://localhost:3238 E2E_FAKE_EMAIL=1 \
 *        EMAIL_OUTBOX_DIR=runs/f35-work/outbox npx next start -p 3238
 *      and (email NOT set up):  MONGODB_DB=bytereel_test BETTER_AUTH_URL=http://localhost:3237 npx next start -p 3237
 *   3. MONGODB_DB=bytereel_test E2E_BASE_URL=http://localhost:3238 E2E_OFF_URL=http://localhost:3237 npx tsx tools/e2e/f35-reset-password.ts
 *   4. stop both servers (by their pids) and drop the bytereel_test database afterwards.
 * Passwords, tokens and reset links are never printed.
 */

const TEST_DB = "bytereel_test";
process.loadEnvFile(".env");
const base = process.env.E2E_BASE_URL ?? "";
const offBase = process.env.E2E_OFF_URL ?? "";
if (!/^http:\/\/localhost:323\d$/.test(base) || !/^http:\/\/localhost:323\d$/.test(offBase)) throw new Error("Set E2E_BASE_URL and E2E_OFF_URL to http://localhost:3230–3239 (never port 3000).");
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
const offEnv = serverEnv(new URL(offBase).port);
if (env.get("E2E_FAKE_EMAIL") !== "1" || env.get("MONGODB_DB") !== TEST_DB || !env.get("EMAIL_OUTBOX_DIR") || env.get("RESEND_API_KEY")) {
  throw new Error("Stopping before any request: the main server must run with E2E_FAKE_EMAIL=1, EMAIL_OUTBOX_DIR, MONGODB_DB=bytereel_test and no RESEND_API_KEY.");
}
if (offEnv.get("MONGODB_DB") !== TEST_DB || offEnv.get("EMAIL_OUTBOX_DIR") || offEnv.get("RESEND_API_KEY") || offEnv.get("E2E_FAKE_EMAIL")) {
  throw new Error("Stopping before any request: the second server must run on bytereel_test with NO email settings.");
}
const outbox = path.resolve(process.cwd(), env.get("EMAIL_OUTBOX_DIR")!);
if (!outbox.startsWith(path.join(process.cwd(), "runs") + path.sep)) throw new Error("The outbox must be inside runs/.");
rmSync(outbox, { recursive: true, force: true });
mkdirSync(outbox, { recursive: true });

const tag = randomBytes(4).toString("hex");
let failures = 0;
let passes = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  else passes++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

type Json = Record<string, any>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
const unescapeHtml = (text: string) => text.replace(/<!-- -->/g, "").replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const newPassword = () => `E2e-${randomBytes(9).toString("base64url")}`;

async function send(at: string, cookie: string, method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json; text: string; headers: Headers }> {
  const r = await fetch(`${at}${pathname}`, {
    method,
    headers: { cookie, origin: at, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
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
  return { status: r.status, json, text, headers: r.headers };
}
const page = async (pathname: string, at = base, cookie = "") => {
  const r = await fetch(`${at}${pathname}`, { headers: { cookie }, redirect: "manual" });
  return { status: r.status, html: unescapeHtml(await r.text()), location: r.headers.get("location") ?? "" };
};
const requestReset = (email: string, at = base) => send(at, "", "POST", "/api/auth/request-password-reset", { email });
const resetWith = (token: string, password: string) => send(base, "", "POST", "/api/auth/reset-password", { token, newPassword: password });

/** TEST DATABASE ONLY: the short-window counters (sign-up / log in / reset share the off-Vercel IP counter). Never the daily one. */
const clearLimits = () => db.collection<{ _id: string }>("rateLimits").deleteMany({ _id: { $regex: "^(signup-ip|signin-ip|signin-email|reset-email-ip|reset-email-email-day|reset-password-ip|admin|me-update|delete-account|v1-read-user):" } });
const dayCounter = async () => ((await db.collection<{ _id: string; count: number }>("rateLimits").findOne({ _id: resetEmailDay(new Date()).key }))?.count ?? 0);

type Tester = { cookie: string; id: ObjectId; email: string; password: string };

async function signUp(label: string, name: string): Promise<Tester> {
  const email = `f35-e2e-${label}-${tag}@example.com`;
  const password = newPassword();
  await addInvite(db, email, { note: "F35 e2e test (bytereel_test)" });
  await clearLimits();
  const r = await fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ name, email, password }) });
  check(`test account ${label} created`, r.status === 200, `status ${r.status}`);
  const user = await db.collection("user").findOne({ email });
  return { cookie: cookieOf(r), id: user!._id as ObjectId, email, password };
}

async function logIn(email: string, password: string): Promise<{ status: number; code: string; cookie: string }> {
  await clearLimits();
  const r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ email, password }) });
  const body = (await r.json().catch(() => ({}))) as { code?: string };
  return { status: r.status, code: body.code ?? "", cookie: cookieOf(r) };
}

// ---------- the outbox ----------

type Mail = { file: string; to: string; subject: string; text: string; html: string; token: string | null };
const seen = new Set<string>();
const LINK = new RegExp(`${base.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/reset-password\\?token=([A-Za-z0-9_-]{43})`);

function readMail(file: string): Mail {
  const raw = readFileSync(path.join(outbox, file), "utf8");
  const [head, ...rest] = raw.split("\n\n");
  const header = (name: string) => new RegExp(`^${name}: (.*)$`, "m").exec(head ?? "")?.[1] ?? "";
  const text = rest.join("\n\n");
  const html = readFileSync(path.join(outbox, file.replace(/\.txt$/, ".html")), "utf8");
  return { file, to: header("To"), subject: header("Subject"), text, html, token: LINK.exec(text)?.[1] ?? null };
}

/** New emails since the last call (waits up to `ms` for at least `want` of them). */
async function newMails(want = 1, ms = 10_000): Promise<Mail[]> {
  const end = Date.now() + ms;
  for (;;) {
    const fresh = readdirSync(outbox).filter((f) => f.endsWith(".txt") && !seen.has(f));
    if (fresh.length >= want || Date.now() > end) {
      fresh.sort();
      for (const f of fresh) seen.add(f);
      return fresh.map(readMail);
    }
    await sleep(200);
  }
}

const userOf = (t: Tester) => db.collection("user").findOne({ _id: t.id });
const sessionsOf = (t: Tester) => db.collection("session").countDocuments({ userId: t.id });
const linksOf = (t: Tester) => db.collection("verification").find({ value: t.id.toHexString(), identifier: { $regex: "^reset-password:" } }).toArray();
const audits = (filter: Record<string, unknown>) => db.collection("auditLogs").find(filter).toArray();
const passwordOf = async (t: Tester) => (await db.collection("account").findOne({ userId: t.id, providerId: "credential" }))?.password as string | undefined;
const livePage = async (token: string) => (await page(`/reset-password?token=${token}`)).html.includes('data-testid="reset-form"');
const invalidPage = async (token: string) => (await page(`/reset-password?token=${token}`)).html.includes("This reset link is invalid or has expired.");

/** One reset email for this account (the request + the outbox file). */
async function emailLinkFor(t: Tester): Promise<string | null> {
  await clearLimits();
  const r = await requestReset(t.email);
  const mails = await newMails(1);
  const mine = mails.find((m) => m.to === t.email);
  return r.status === 200 && mine?.token ? mine.token : null;
}

async function main(): Promise<void> {
  await ensureIndexes(db, indexesForFeatures(["F07", "F08"]));
  await db.collection<{ _id: string }>("rateLimits").deleteMany({ _id: { $regex: "^reset-email-day:" } });

  const c = await signUp("creator", "Chitra Creator");
  const admin = await signUp("admin", "Founder Admin");
  const m = await signUp("manager", "Mohan Manager");
  const s = await signUp("suspended", "Sameer Suspended");
  const d = await signUp("deleting", "Deepak Deleting");
  const e = await signUp("closing", "Esha Closing");
  await db.collection("user").updateOne({ _id: admin.id }, { $set: { role: "admin" } });
  await db.collection("user").updateOne({ _id: m.id }, { $set: { role: "manager" } });

  // ---------- pages ----------
  const login = await page("/login");
  check("/login: 'Forgot your password?' links to /forgot-password (no more /contact for it)", /href="\/forgot-password"[^>]*>Forgot your password\?/.test(login.html));
  const forgot = await page("/forgot-password");
  check("/forgot-password: the form ('Forgot your password?', the explanation, Email, Send reset link, Back to log in)", forgot.status === 200 && forgot.html.includes("Forgot your password?") && forgot.html.includes("Type the email of your account. We'll send you a link to set a new password.") && forgot.html.includes("Send reset link") && forgot.html.includes("Back to log in"));
  const noToken = await page("/reset-password");
  check(
    "/reset-password without a token: the invalid card with 'Send a new link'; no Referer (meta no-referrer), not indexed, nothing from other sites",
    noToken.html.includes("This reset link is invalid or has expired.") && noToken.html.includes('href="/forgot-password"') && /<meta name="referrer" content="no-referrer"/.test(noToken.html) && /<meta name="robots" content="noindex, nofollow"/.test(noToken.html) && !/(src|href)="https?:\/\/(?!localhost)/.test(noToken.html),
  );
  const signedInForgot = await page("/forgot-password", base, c.cookie);
  check("/forgot-password while signed in → My videos (like Log in)", [303, 307, 308].includes(signedInForgot.status) && signedInForgot.location.endsWith("/dashboard"), `${signedInForgot.status}`);

  // ---------- A7 same answer, only the known email gets one ----------
  const second = await logIn(c.email, c.password);
  check("the creator has two sessions (sign-up + a log in)", second.status === 200 && (await sessionsOf(c)) === 2);
  await db.collection("user").updateOne({ _id: c.id }, { $set: { failedLoginCount: 10, lockedUntil: new Date(Date.now() + 15 * 60_000) } });
  check("the creator is locked (10 wrong passwords)", (await logIn(c.email, c.password)).code === "TOO_MANY_ATTEMPTS");

  await clearLimits();
  const before = await dayCounter();
  const known = await requestReset(c.email.toUpperCase());
  const unknown = await requestReset(`nobody-${tag}@example.com`);
  check(
    "A7: a known email (any case) and an unknown one get the SAME answer: 200 { status: true }",
    known.status === 200 && unknown.status === 200 && known.text === unknown.text && known.text === JSON.stringify({ status: true }) && known.headers.get("cache-control") === unknown.headers.get("cache-control"),
    `${known.status} ${unknown.status}`,
  );
  const mails = await newMails(1);
  await sleep(1500);
  const extra = await newMails(0, 0);
  const mail = mails[0];
  check("only the known email gets an email (one file in the outbox, none for the unknown email)", mails.length === 1 && extra.length === 0 && mail?.to === c.email, `${mails.length} + ${extra.length}`);
  check(
    `the email: subject 'Reset your ${SITE.name} password', the link (this server's /reset-password?token=…) in the text and the HTML, the button, the 1 hour note`,
    !!mail &&
      mail.subject === `Reset your ${SITE.name} password` &&
      mail.token !== null &&
      mail.html.includes(`/reset-password?token=${mail.token}`) &&
      mail.html.includes(">Reset password</a>") &&
      mail.text.includes("Works once, for 1 hour. If you didn't ask for this, ignore this email.") &&
      !mail.html.includes(c.email),
  );
  const token = mail?.token ?? "";
  const rows = await linksOf(c);
  check(
    "one verification row for the creator: value = user id, via email, expires in 1 hour; only the token's SHA-256 is stored (review NICE 7)",
    rows.length === 1 && rows[0]?.via === "email" && Math.abs(rows[0]!.expiresAt.getTime() - Date.now() - 3_600_000) < 60_000 && rows[0]?.identifier === resetIdentifier(token) && !String(rows[0]?.identifier).includes(token),
  );
  const sentAudit = await audits({ action: "user.password_reset_email_sent", "subject.id": c.id });
  check("audit user.password_reset_email_sent (no address, no token); the daily counter +1 (the unknown email didn't count)", sentAudit.length === 1 && !JSON.stringify(sentAudit).includes(token) && !JSON.stringify(sentAudit).includes(c.email) && (await dayCounter()) === before + 1);

  // ---------- A6 ----------
  check("the link page loads the form (and loading it doesn't use the link up)", (await livePage(token)) && (await linksOf(c)).length === 1);
  const oldHash = await passwordOf(c);
  const fresh = newPassword();
  await clearLimits();
  const done = await resetWith(token, fresh);
  check("A6: 200 { status: true }", done.status === 200 && done.text === JSON.stringify({ status: true }), String(done.status));
  const after = await userOf(c);
  check(
    "A6: the password changed, EVERY session deleted (the old cookie gets 401), the lock cleared, the link deleted",
    (await passwordOf(c)) !== oldHash && (await sessionsOf(c)) === 0 && (await send(base, c.cookie, "GET", "/api/v1/me")).status === 401 && after?.failedLoginCount === 0 && after?.lockedUntil === null && (await linksOf(c)).length === 0,
  );
  const resetAudit = await audits({ action: "user.password_reset", "subject.id": c.id });
  check("audit user.password_reset { via: email } without the token", resetAudit.length === 1 && resetAudit[0]?.data?.via === "email" && !JSON.stringify(resetAudit).includes(token));
  check("the old password no longer works (401); the new one logs in", (await logIn(c.email, c.password)).status === 401 && (await logIn(c.email, fresh)).status === 200);
  c.password = fresh;
  await clearLimits();
  const again = await resetWith(token, newPassword());
  check("the same link a second time → 400 INVALID_TOKEN 'This reset link is invalid or has expired.'; its page shows the invalid card", again.status === 400 && again.json.code === "INVALID_TOKEN" && again.json.message === "This reset link is invalid or has expired." && (await invalidPage(token)));

  // ---------- expired, one live link ----------
  const t2 = await emailLinkFor(c);
  await db.collection("verification").updateOne({ value: c.id.toHexString() }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  check("an expired link: the page shows the invalid card", t2 !== null && (await invalidPage(t2)));
  await clearLimits();
  const expired = await resetWith(t2 ?? "", newPassword());
  check("an expired link → 400 INVALID_TOKEN; the password is unchanged; the row is gone", expired.status === 400 && expired.json.code === "INVALID_TOKEN" && (await logIn(c.email, c.password)).status === 200 && (await linksOf(c)).length === 0);

  const t3 = await emailLinkFor(c);
  const t4 = await emailLinkFor(c);
  check("one live link per user: a second email cancels the first link (one row, the first link's page is invalid, the second works)", t3 !== null && t4 !== null && (await linksOf(c)).length === 1 && (await invalidPage(t3!)) && (await livePage(t4!)));

  // ---------- I7 admin link ----------
  await clearLimits();
  const i7 = await send(base, admin.cookie, "POST", `/api/v1/admin/users/${c.id.toHexString()}/password-reset-links`, {});
  const adminToken = LINK.exec(String(i7.json.url ?? ""))?.[1] ?? "";
  check(
    "I7 (admin): 201 { url, expiresAt }: the app's own address /reset-password?token=…, expires in 1 hour",
    i7.status === 201 && adminToken.length === 43 && Object.keys(i7.json).sort().join() === "expiresAt,url" && Math.abs(new Date(i7.json.expiresAt).getTime() - Date.now() - 3_600_000) < 60_000,
    String(i7.status),
  );
  check("…the admin link cancelled the emailed one (one live link)", (await invalidPage(t4 ?? "")) && (await livePage(adminToken)) && (await linksOf(c)).length === 1);
  const created = await audits({ action: "user.password_reset_link_created", "subject.id": c.id });
  check("audit user.password_reset_link_created (the admin as actor, no token)", created.length === 1 && String(created[0]?.actorId) === admin.id.toHexString() && !JSON.stringify(created).includes(adminToken));
  const detail = await send(base, admin.cookie, "GET", `/api/v1/admin/users/${c.id.toHexString()}`);
  check("I5: resetLink { expiresAt } (the same time), never the link", detail.status === 200 && detail.json.resetLink?.expiresAt === i7.json.expiresAt && !detail.text.includes(adminToken) && Object.keys(detail.json.resetLink ?? {}).join() === "expiresAt");
  const i7b = await send(base, admin.cookie, "POST", `/api/v1/admin/users/${c.id.toHexString()}/password-reset-links`, {});
  const adminToken2 = LINK.exec(String(i7b.json.url ?? ""))?.[1] ?? "";
  check("I7 again: a new link, the old admin link stops working", i7b.status === 201 && adminToken2 !== adminToken && (await invalidPage(adminToken)) && (await livePage(adminToken2)));
  const viaAdmin = newPassword();
  await clearLimits();
  const usedAdmin = await resetWith(adminToken2, viaAdmin);
  const adminAudit = await audits({ action: "user.password_reset", "subject.id": c.id });
  check("the admin's link sets the password: audit user.password_reset { via: admin }; logs in with it", usedAdmin.status === 200 && adminAudit.some((a) => a.data?.via === "admin") && (await logIn(c.email, viaAdmin)).status === 200);
  c.password = viaAdmin;
  const cLogin = await logIn(c.email, c.password);
  c.cookie = cLogin.cookie;

  await clearLimits();
  const byManager = await send(base, m.cookie, "POST", `/api/v1/admin/users/${c.id.toHexString()}/password-reset-links`, {});
  const byCreator = await send(base, c.cookie, "POST", `/api/v1/admin/users/${s.id.toHexString()}/password-reset-links`, {});
  check(
    "a manager → 403 admin_only 'Only an admin can do this.'; a creator → 403 admin_only; no link made",
    byManager.status === 403 && byManager.json.error?.details?.reason === "admin_only" && byManager.json.error?.message === "Only an admin can do this." && byCreator.status === 403 && byCreator.json.error?.details?.reason === "admin_only" && (await linksOf(c)).length === 0,
    `${byManager.status} ${byCreator.status}`,
  );
  const self = await send(base, admin.cookie, "POST", `/api/v1/admin/users/${admin.id.toHexString()}/password-reset-links`, {});
  check("your own account → 409 INVALID_STATE self 'Use Settings → Change password.'", self.status === 409 && self.json.error?.details?.reason === "self" && self.json.error?.message === "Use Settings → Change password.");
  const badId = await send(base, admin.cookie, "POST", "/api/v1/admin/users/nope/password-reset-links", {});
  const extraField = await send(base, admin.cookie, "POST", `/api/v1/admin/users/${c.id.toHexString()}/password-reset-links`, { userId: "x" });
  const noOrigin = await fetch(`${base}/api/v1/admin/users/${c.id.toHexString()}/password-reset-links`, { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json" }, body: "{}" });
  check("a bad id → 404; a body with a field → 400; no Origin → 403", badId.status === 404 && extraField.status === 400 && noOrigin.status === 403, `${badId.status} ${extraField.status} ${noOrigin.status}`);

  // ---------- suspended, deleting, closing ----------
  await db.collection("user").updateOne({ _id: s.id }, { $set: { status: "suspended" } });
  const sToken = await emailLinkFor(s);
  const sPassword = newPassword();
  await clearLimits();
  const sReset = sToken ? await resetWith(sToken, sPassword) : { status: 0 };
  const sLogin = await logIn(s.email, sPassword);
  check("a suspended account gets the email and can set a password, but log in still says ACCOUNT_SUSPENDED", sToken !== null && sReset.status === 200 && sLogin.status === 403 && sLogin.code === "ACCOUNT_SUSPENDED", `${sReset.status} ${sLogin.code}`);

  await db.collection("user").updateOne({ _id: d.id }, { $set: { status: "deleting" } });
  await clearLimits();
  const dReq = await requestReset(d.email);
  await sleep(1500);
  const dMails = await newMails(0, 0);
  const dI7 = await send(base, admin.cookie, "POST", `/api/v1/admin/users/${d.id.toHexString()}/password-reset-links`, {});
  check("a deleting account: A7 answers 200 but no email; I7 → 409 deleting; no link", dReq.status === 200 && dMails.length === 0 && dI7.status === 409 && dI7.json.error?.details?.reason === "deleting" && (await linksOf(d)).length === 0, `${dMails.length} ${dI7.status}`);

  await clearLimits();
  const eLink = await send(base, admin.cookie, "POST", `/api/v1/admin/users/${e.id.toHexString()}/password-reset-links`, {});
  const eToken = LINK.exec(String(eLink.json.url ?? ""))?.[1] ?? "";
  const closed = await send(base, e.cookie, "DELETE", "/api/v1/me", { password: e.password, confirm: "DELETE" }, { "idempotency-key": `f35-${randomBytes(12).toString("hex")}` });
  await clearLimits();
  const eReset = await resetWith(eToken, newPassword());
  check("closing an account (B3) deletes its open reset link: the link → 400 INVALID_TOKEN", eLink.status === 201 && closed.status === 202 && (await linksOf(e)).length === 0 && eReset.status === 400 && eReset.json.code === "INVALID_TOKEN", `${eLink.status} ${closed.status} ${eReset.status}`);

  // ---------- limits ----------
  await clearLimits();
  const target = `limit-${tag}@example.com`;
  const perEmail = [];
  for (let i = 0; i < 4; i++) perEmail.push(await requestReset(target));
  check(
    "per email (default): 3 per India day, the 4th → 429 TOO_MANY_ATTEMPTS 'Too many reset requests for this email. Please try again tomorrow.' + Retry-After to midnight IST; the day counter",
    perEmail.slice(0, 3).every((r) => r.status === 200) &&
      perEmail[3]!.status === 429 &&
      perEmail[3]!.json.code === "TOO_MANY_ATTEMPTS" &&
      perEmail[3]!.json.message === "Too many reset requests for this email. Please try again tomorrow." &&
      Math.abs(Number(perEmail[3]!.headers.get("retry-after")) - (resetEmailDay(new Date()).endsAt.getTime() - Date.now()) / 1000) < 60 &&
      (await db.collection<{ _id: string; count: number }>("rateLimits").countDocuments({ _id: { $regex: "^reset-email-email-day:" }, count: 4 })) === 1,
    perEmail.map((r) => r.status).join(","),
  );
  await clearLimits();
  const perIp = [];
  for (let i = 0; i < 11; i++) perIp.push(await requestReset(`ip-${i}-${tag}@example.com`));
  check("per IP: 10 per hour, the 11th → 429 TOO_MANY_ATTEMPTS", perIp.slice(0, 10).every((r) => r.status === 200) && perIp[10]!.status === 429 && perIp[10]!.json.code === "TOO_MANY_ATTEMPTS", perIp.map((r) => r.status).join(","));
  await clearLimits();
  const a6 = [];
  for (let i = 0; i < 6; i++) a6.push(await resetWith(randomBytes(32).toString("base64url"), newPassword()));
  check("A6: 5 tries per 15 minutes per IP, the 6th → 429 TOO_MANY_ATTEMPTS + Retry-After", a6.slice(0, 5).every((r) => r.status === 400 && r.json.code === "INVALID_TOKEN") && a6[5]!.status === 429 && a6[5]!.json.code === "TOO_MANY_ATTEMPTS" && Number(a6[5]!.headers.get("retry-after")) > 0, a6.map((r) => r.status).join(","));

  const { key } = resetEmailDay(new Date());
  await db.collection<{ _id: string; count: number }>("rateLimits").updateOne({ _id: key }, { $set: { count: 49 } }, { upsert: true });
  const lastPlace = await emailLinkFor(c);
  check("the daily cap: at 49, a known email still gets an email (count 50)", lastPlace !== null && (await dayCounter()) === 50);
  await clearLimits();
  const capped = await requestReset(c.email);
  const cappedUnknown = await requestReset(`capped-${tag}@example.com`);
  await sleep(1500);
  check(
    `at 50: 429 RESET_EMAIL_DAILY_LIMIT 'Too many reset emails today. Try again tomorrow or contact us at ${SITE.contactEmail}.' for every email, nothing sent`,
    [capped, cappedUnknown].every((r) => r.status === 429 && r.json.code === "RESET_EMAIL_DAILY_LIMIT" && r.json.message === `Too many reset emails today. Try again tomorrow or contact us at ${SITE.contactEmail}.`) && (await newMails(0, 0)).length === 0 && (await dayCounter()) === 50,
  );
  await db.collection<{ _id: string }>("rateLimits").deleteOne({ _id: key });

  // ---------- Admin → Settings: the email limits (founder 2026-12-02) ----------
  await clearLimits();
  const settingsPath = "/api/v1/admin/settings";
  const mGet = await send(base, m.cookie, "GET", settingsPath);
  const mPut = await send(base, m.cookie, "PUT", settingsPath, { expectedVersion: 0, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 20 } });
  check("I11/I12: a manager → 403 admin_only (read and save)", mGet.status === 403 && mGet.json.error?.details?.reason === "admin_only" && mPut.status === 403 && mPut.json.error?.details?.reason === "admin_only", `${mGet.status} ${mPut.status}`);
  const s0 = await send(base, admin.cookie, "GET", settingsPath);
  check(
    "I11 (admin): never saved → version 0 with the defaults (3 per address per India day, 50 per day) and today's count",
    s0.status === 200 && s0.json.version === 0 && s0.json.emails?.resetPerAddressPerDay === 3 && s0.json.emails?.resetPerDayApp === 50 && s0.json.resetEmailsToday?.sent === (await dayCounter()),
    JSON.stringify(s0.json.emails),
  );
  const badRange = await send(base, admin.cookie, "PUT", settingsPath, { expectedVersion: 0, emails: { resetPerAddressPerDay: 11, resetPerDayApp: 101 } });
  check(
    "I12 out of range → 400 INVALID_INPUT with both fields; nothing saved",
    badRange.status === 400 && JSON.stringify(badRange.json.error?.details?.issues ?? []).includes("emails.resetPerAddressPerDay") && JSON.stringify(badRange.json.error?.details?.issues ?? []).includes("emails.resetPerDayApp") && (await db.collection("settings").countDocuments({})) === 0,
    String(badRange.status),
  );
  const s1 = await send(base, admin.cookie, "PUT", settingsPath, { expectedVersion: 0, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 20 } });
  const settingsAudit = await audits({ action: "settings.updated" });
  check(
    "I12 (admin): both values saved → version 1; audit settings.updated { from, to } with the admin as actor",
    s1.status === 200 && s1.json.version === 1 && s1.json.emails?.resetPerAddressPerDay === 5 && s1.json.emails?.resetPerDayApp === 20 && settingsAudit.length === 1 && String(settingsAudit[0]?.actorId) === admin.id.toHexString() && JSON.stringify(settingsAudit[0]?.data) === JSON.stringify({ from: { emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } }, to: { emails: { resetPerAddressPerDay: 5, resetPerDayApp: 20 } } }),
    String(s1.status),
  );
  const stale = await send(base, admin.cookie, "PUT", settingsPath, { expectedVersion: 0, emails: { resetPerAddressPerDay: 4, resetPerDayApp: 20 } });
  check(
    "I12 with an old version → 409 STALE_VERSION 'Settings were changed by someone else. Reload and try again.' (expected 0, current 1); nothing changed",
    stale.status === 409 && stale.json.error?.code === "STALE_VERSION" && stale.json.error?.message === "Settings were changed by someone else. Reload and try again." && stale.json.error?.details?.currentVersion === 1 && (await send(base, admin.cookie, "GET", settingsPath)).json.emails?.resetPerAddressPerDay === 5,
    String(stale.status),
  );
  await clearLimits();
  const five = `five-${tag}@example.com`;
  const perFive = [];
  for (let i = 0; i < 6; i++) perFive.push(await requestReset(five));
  check("the new per-address limit applies at once: 5 per India day, the 6th → 429", perFive.slice(0, 5).every((r) => r.status === 200) && perFive[5]!.status === 429 && perFive[5]!.json.code === "TOO_MANY_ATTEMPTS", perFive.map((r) => r.status).join(","));
  await db.collection<{ _id: string; count: number }>("rateLimits").updateOne({ _id: key }, { $set: { count: 19 } }, { upsert: true });
  const place20 = await emailLinkFor(c);
  await clearLimits();
  const over20 = await requestReset(c.email);
  check("the daily cap at the new value (20): at 19 a known email is sent (count 20), then 429 RESET_EMAIL_DAILY_LIMIT", place20 !== null && (await dayCounter()) === 20 && over20.status === 429 && over20.json.code === "RESET_EMAIL_DAILY_LIMIT", String(over20.status));
  const s2 = await send(base, admin.cookie, "PUT", settingsPath, { expectedVersion: 1, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 10 } });
  await clearLimits();
  const lowered = await requestReset(`lowered-${tag}@example.com`);
  check("lowered below today's count (10 < 20): no more emails today → 429 RESET_EMAIL_DAILY_LIMIT", s2.status === 200 && s2.json.version === 2 && lowered.status === 429 && lowered.json.code === "RESET_EMAIL_DAILY_LIMIT", `${s2.status} ${lowered.status}`);
  const s3 = await send(base, admin.cookie, "PUT", settingsPath, { expectedVersion: 2, emails: { resetPerAddressPerDay: 5, resetPerDayApp: 0 } });
  await clearLimits();
  const offKnown = await requestReset(c.email);
  const offUnknown = await requestReset(`switched-off-${tag}@example.com`);
  const offForgot = await page("/forgot-password");
  check(
    `0 switches reset by email off: 503 EMAIL_RESET_OFF "Password reset by email is switched off for now. Contact us at ${SITE.contactEmail}." for every email; the page says so, no form`,
    s3.status === 200 &&
      [offKnown, offUnknown].every((r) => r.status === 503 && r.json.code === "EMAIL_RESET_OFF" && r.json.message === `Password reset by email is switched off for now. Contact us at ${SITE.contactEmail}.`) &&
      offKnown.text === offUnknown.text &&
      offForgot.html.includes("Password reset by email is switched off for now.") &&
      !offForgot.html.includes("Send reset link"),
    `${offKnown.status} ${offUnknown.status}`,
  );
  const s4 = await send(base, admin.cookie, "PUT", settingsPath, { expectedVersion: 3, emails: { resetPerAddressPerDay: 3, resetPerDayApp: 50 } });
  await db.collection<{ _id: string }>("rateLimits").deleteOne({ _id: key });
  check("back to the defaults (3, 50): version 4; four settings.updated audit entries", s4.status === 200 && s4.json.version === 4 && (await audits({ action: "settings.updated" })).length === 4);

  // ---------- the Privacy page (founder OK 2026-12-02) ----------
  const privacy = await page("/privacy");
  check(
    "/privacy: the Resend bullet after ElevenLabs, updated 2 December 2026",
    privacy.html.includes("<strong>Resend</strong> (email): your email address and a one-time link to set a new password, only when you ask to reset your password.") &&
      privacy.html.indexOf("<strong>ElevenLabs</strong>") < privacy.html.indexOf("<strong>Resend</strong>") &&
      privacy.html.indexOf("<strong>Resend</strong>") < privacy.html.indexOf("<strong>Cloudflare R2</strong>") &&
      privacy.html.includes("2 December 2026"),
  );

  // ---------- not switched on (the second server) ----------
  const off = await requestReset(c.email, offBase);
  const offPage = await page("/forgot-password", offBase);
  check(
    `email not set up: A7 → 503 EMAIL_NOT_CONFIGURED; the page says "Password reset by email isn't switched on yet. Contact us at ${SITE.contactEmail}."`,
    off.status === 503 && off.json.code === "EMAIL_NOT_CONFIGURED" && off.json.message === `Password reset by email isn't switched on yet. Contact us at ${SITE.contactEmail}.` && offPage.html.includes("Password reset by email isn't switched on yet.") && !offPage.html.includes("Send reset link"),
    String(off.status),
  );

  // ---------- the pages in the browser ----------
  try {
    await browserChecks(c, admin, m);
  } finally {
    // Later suites on the same test database (e.g. F34's "the last active admin") must not see extra staff,
    // and must find the default settings.
    await db.collection("user").updateMany({ _id: { $in: [admin.id, m.id] } }, { $set: { role: "creator" } });
    await db.collection<{ _id: string }>("settings").deleteMany({});
  }
  console.log(`\n${passes} passed, ${failures} failed`);
}

async function browserChecks(c: Tester, admin: Tester, m: Tester): Promise<void> {
  const browser = await openBrowser("chrome", { logLevel: "error" });
  try {
    const p = await browser.newPage({ context: () => null, logLevel: "error", indent: false, pageIndex: 0, onBrowserLog: null, onLog: () => undefined });
    await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    const cdp = p._client() as unknown as { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> };
    // A read during a navigation ("Execution context was destroyed") counts as "not yet": `until` tries again.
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
    const press = async (k: "Escape" | "Tab") => {
      const code = k === "Escape" ? 27 : 9;
      for (const type of ["rawKeyDown", "keyUp"] as const) await cdp.send("Input.dispatchKeyEvent", { type, key: k, code: k, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code });
    };
    const typeInto = async (selector: string, text: string) => {
      await until(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el?.focus(); return document.activeElement === el; })()`);
      await cdp.send("Input.insertText", { text });
    };
    const as = async (t: Tester | null) => {
      await cdp.send("Network.clearBrowserCookies");
      if (t) await cdp.send("Network.setCookie", { name: t.cookie.slice(0, t.cookie.indexOf("=")), value: t.cookie.slice(t.cookie.indexOf("=") + 1), domain: "localhost", path: "/" });
    };
    const testid = `document.activeElement?.dataset?.testid`;
    const noSideways = `document.documentElement.scrollWidth <= window.innerWidth`;

    // Forgot password → Check your inbox.
    await as(null);
    await p.goto({ url: `${base}/login`, timeout: 30_000 });
    await until(`(() => { const a = document.querySelector('[data-testid="forgot-link"]'); a?.click(); return location.pathname === "/forgot-password"; })()`);
    await until(`!!document.querySelector('[data-testid="forgot-form"]')`);
    await clearLimits();
    await typeInto("#forgot-email", "not-an-email");
    await js(`(() => { document.querySelector('[data-testid="forgot-submit"]').click(); return true; })()`);
    const fieldError = await until(`document.getElementById("forgot-email-message")?.textContent`);
    check("UI: Log in → 'Forgot your password?' → /forgot-password; a bad email shows 'Enter a valid email address.' under the field", fieldError === "Enter a valid email address." && (await js(`document.activeElement?.id`)) === "forgot-email", String(fieldError));
    await js(`(() => { const el = document.getElementById("forgot-email"); el.select(); return true; })()`);
    await cdp.send("Input.insertText", { text: c.email });
    await js(`(() => { document.querySelector('[data-testid="forgot-submit"]').click(); return true; })()`);
    const sentText = await until(`${testid} === "forgot-sent" ? document.activeElement.textContent : null`);
    const uiMail = await newMails(1);
    check(
      "UI: Send reset link → gold envelope, 'Check your inbox', 'If an account exists for <email>, we've sent a link. It works once, for 1 hour. Check your spam folder too.' (focused), Back to log in; the email arrives",
      typeof sentText === "string" && sentText.includes(`If an account exists for ${c.email}, we've sent a link. It works once, for 1 hour. Check your spam folder too.`) && (await js(`document.querySelector("h1")?.textContent`)) === "Check your inbox" && (await js(`[...document.querySelectorAll("a")].some((a) => a.textContent.includes("Back to log in") && a.getAttribute("href") === "/login")`)) === true && uiMail.some((x) => x.to === c.email),
      typeof sentText === "string" ? "" : String(sentText),
    );
    await p.setViewport({ width: 360, height: 760, deviceScaleFactor: 1 });
    check("UI: phone width (360 px): /forgot-password has no sideways scroll", (await js(noSideways)) === true);

    // Set a new password.
    const uiToken = uiMail.find((x) => x.to === c.email)?.token ?? "";
    await p.goto({ url: `${base}/reset-password?token=${uiToken}`, timeout: 30_000 });
    await until(`!!document.querySelector('[data-testid="reset-form"]')`);
    check("UI: phone width: the reset page has no sideways scroll; the helper '8 to 128 characters'; show/hide buttons", (await js(noSideways)) === true && (await js(`document.getElementById("reset-new-password-message")?.textContent`)) === "8 to 128 characters" && (await js(`document.querySelectorAll('button[aria-label^="Show "]').length`)) === 2);
    await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
    const uiPassword = newPassword();
    await typeInto("#reset-new-password", uiPassword);
    await typeInto("#reset-confirm-password", `${uiPassword}x`);
    await js(`(() => { document.querySelector('[data-testid="reset-submit"]').click(); return true; })()`);
    const mismatch = await until(`document.getElementById("reset-confirm-password-message")?.textContent`);
    check("UI: different passwords → 'The two passwords don't match.' on the confirm field (focused), nothing sent", mismatch === "The two passwords don't match." && (await js(`document.activeElement?.id`)) === "reset-confirm-password" && (await linksOf(c)).length === 1, String(mismatch));
    await js(`(() => { const el = document.getElementById("reset-confirm-password"); el.select(); return true; })()`);
    await cdp.send("Input.insertText", { text: uiPassword });
    await clearLimits();
    await js(`(() => { document.querySelector('[data-testid="reset-submit"]').click(); return true; })()`);
    const doneText = await until(`${testid} === "reset-done" ? document.activeElement.textContent : null`);
    check(
      "UI: Set new password → green check 'Password updated', 'You're logged out on all your devices. Log in with your new password.' (focused), Log in; the new password works",
      typeof doneText === "string" && doneText.includes("You're logged out on all your devices. Log in with your new password.") && (await js(`document.querySelector("h1")?.textContent`)) === "Password updated" && (await logIn(c.email, uiPassword)).status === 200,
    );
    c.password = uiPassword;
    await p.goto({ url: `${base}/reset-password?token=${uiToken}`, timeout: 30_000 });
    const invalidText = await until(`document.querySelector('[data-testid="reset-invalid"]')?.textContent`);
    check("UI: the used link again → amber warning card 'This reset link is invalid or has expired.' + Send a new link (→ /forgot-password)", typeof invalidText === "string" && invalidText.includes("This reset link is invalid or has expired.") && (await js(`[...document.querySelectorAll("a")].some((a) => a.textContent.includes("Send a new link") && a.getAttribute("href") === "/forgot-password")`)) === true);
    await until(`document.title.startsWith("Reset link not valid") ? document.title : null`);
    await sleep(1500); // the title must stay (the page's metadata must not put "Set a new password" back)
    const invalidTitle = String(await js(`document.title`));
    check("UI: the browser tab says 'Reset link not valid' on the invalid card and keeps it (QA 2026-12-03)", invalidTitle.startsWith("Reset link not valid"), invalidTitle);

    // Admin: Create reset link.
    const freshAdmin = await logIn(admin.email, admin.password);
    admin.cookie = freshAdmin.cookie;
    await as(admin);
    const openUser = async (email: string): Promise<boolean> => {
      await p.goto({ url: `${base}/admin?tab=users`, timeout: 30_000 });
      const q = JSON.stringify(email);
      for (let i = 0; i < 60; i++) {
        await js(`(() => { const row = [...document.querySelectorAll('[data-testid="user-row"]')].find((r) => r.textContent.includes(${q})); row?.querySelector("button")?.click(); return true; })()`);
        if (await js(`(() => { const d = document.querySelector('[data-testid="user-detail"]'); return !!d && d.textContent.includes(${q}) && !!d.querySelector('[data-testid="user-actions"]'); })()`)) return true;
        await sleep(250);
      }
      return false;
    };
    await clearLimits();
    const ownOpen = await openUser(admin.email);
    check("UI (admin): your own row: 'Create reset link' is disabled with 'use Settings → Change password'", ownOpen && (await js(`document.querySelector('[data-testid="reset-open"]')?.disabled === true && document.querySelector('[data-testid="user-reset"]').textContent.includes("Settings → Change password")`)) === true);
    const cOpen = await openUser(c.email);
    await js(`(() => { document.querySelector('[data-testid="reset-open"]').click(); return true; })()`);
    const confirmFocus = await until(`(() => { const d = document.querySelector('[data-testid="reset-dialog"]'); return d?.open && d.matches(":modal") && ${testid} === "reset-cancel"; })()`);
    for (let i = 0; i < 4; i++) await press("Tab");
    const trapped = await js(`document.querySelector('[data-testid="reset-dialog"]').contains(document.activeElement)`);
    await press("Escape");
    const back = await until(`!document.querySelector('[data-testid="reset-dialog"]').open && ${testid} === "reset-open"`);
    check("UI (admin): Create reset link opens a modal confirm dialog (focus on 'Cancel', so Enter creates nothing), Tab stays inside, Esc closes it and focus goes back; no link made", cOpen && confirmFocus === true && trapped === true && back === true && (await linksOf(c)).length === 0);
    await js(`(() => { document.querySelector('[data-testid="reset-open"]').click(); return true; })()`);
    await until(`${testid} === "reset-cancel"`);
    await js(`(() => { document.querySelector('[data-testid="reset-confirm"]').click(); return true; })()`);
    const shownUrl = await until(`${testid} === "reset-copy" ? document.querySelector('[data-testid="reset-link"]')?.value : null`);
    const shownToken = LINK.exec(String(shownUrl ?? ""))?.[1] ?? "";
    const dialogText = String(await js(`document.querySelector('[data-testid="reset-dialog"]').textContent`));
    check(
      "UI (admin): Create link → the link in a read-only box (focus on Copy), 'Expires at … IST', 'Share it only with this person. It's shown once.'; it is the live link",
      shownToken.length === 43 && (await js(`document.querySelector('[data-testid="reset-link"]').readOnly`)) === true && /Expires at \d{1,2} \w{3} \d{4}, \d{1,2}:\d{2} (AM|PM) IST\./.test(dialogText) && dialogText.includes("Share it only with this person. It's shown once.") && (await livePage(shownToken)),
    );
    await cdp.send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"], origin: base }).catch(() => undefined);
    await js(`(() => { document.querySelector('[data-testid="reset-copy"]').click(); return true; })()`);
    const copied = await until(`document.querySelector('[data-testid="reset-copied"]')?.textContent`);
    check("UI (admin): Copy → 'Copied.' (or, where the browser refuses, the link is selected with a plain note)", copied === "Copied." || (typeof copied === "string" && copied.includes("the link is selected")), String(copied));
    await press("Escape");
    const closedBack = await until(`!document.querySelector('[data-testid="reset-dialog"]').open && ${testid} === "reset-open"`);
    const note = await until(`document.querySelector('[data-testid="reset-link-open"]')?.textContent`);
    check(
      "UI (admin): Esc closes it (focus back on the button), the link is gone from the page, the panel notes 'A reset link is open, expires … IST.'",
      closedBack === true && typeof note === "string" && /^A reset link is open, expires .+ IST\.$/.test(note) && (await js(`document.body.innerHTML.includes(${JSON.stringify(shownToken)})`)) === false,
      String(note),
    );

    const mLogin = await logIn(m.email, m.password);
    m.cookie = mLogin.cookie;
    await as(m);
    const mOpen = await openUser(c.email);
    check("UI (manager): no Password section / Create reset link (admins only); the 'link is open' note is still shown", mOpen && (await js(`!document.querySelector('[data-testid="user-reset"]') && !document.querySelector('[data-testid="reset-open"]') && !!document.querySelector('[data-testid="reset-link-open"]')`)) === true);
    const tabsAsManager = await js(`[...document.querySelectorAll('nav[aria-label="Admin sections"] a')].map((a) => a.textContent).join("|")`);
    await p.goto({ url: `${base}/admin?tab=settings`, timeout: 30_000 });
    const managerLanded = await until(`location.search === "?tab=invites" && !document.querySelector('[data-testid="settings-form"]')`);
    check("UI (manager): no Settings tab; /admin?tab=settings sends a manager to the Invite list", tabsAsManager === "Invite list|Users|API costs" && managerLanded === true, String(tabsAsManager));

    // Admin → Settings.
    await as(admin);
    await p.goto({ url: `${base}/admin?tab=settings`, timeout: 30_000 });
    const form = await until(`!!document.querySelector('[data-testid="settings-form"]') && document.querySelector('nav[aria-label="Admin sections"] a[aria-current="page"]')?.textContent === "Settings"`);
    // F36: the form has more cards now (maintenance, limits); these are the "Password reset emails" card's labels.
    const labels = String(await js(`[...document.querySelectorAll('[data-testid="settings-emails"] label')].map((l) => l.textContent).join("|")`));
    const sentLine = await js(`document.querySelector('[data-testid="settings-sent-today"]')?.textContent`);
    check(
      "UI (admin): the Settings tab: 'Password reset emails', the two labelled fields with their ranges, 'Sent today: N of 50 (India day).'",
      form === true &&
        labels === "Reset emails per email address, per day (India time) (1–10)|Reset emails per day for the whole app (0–100; 0 switches reset by email off; 100 is Resend's free daily limit)" &&
        typeof sentLine === "string" &&
        /^Sent today: \d+ of 50 \(India day\)\.$/.test(sentLine) &&
        (await js(`document.getElementById("settings-resetPerAddressPerDay").value`)) === "3",
      String(sentLine),
    );
    const setField = async (id: string, value: string) => {
      await js(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.focus(); el.select(); return true; })()`);
      await cdp.send("Input.insertText", { text: value });
    };
    await setField("settings-resetPerAddressPerDay", "11");
    await js(`(() => { document.querySelector('[data-testid="settings-save"]').click(); return true; })()`);
    const settingsError = await until(`document.querySelector('[data-testid="settings-resetPerAddressPerDay-error"]')?.textContent`);
    check("UI (admin): 11 → 'Enter a whole number from 1 to 10.' under the field (focused), nothing saved", settingsError === "Enter a whole number from 1 to 10." && (await js(`document.activeElement?.id`)) === "settings-resetPerAddressPerDay" && (await db.collection("settings").findOne({}))?.version === 4, String(settingsError));
    await setField("settings-resetPerAddressPerDay", "4");
    await js(`(() => { document.querySelector('[data-testid="settings-save"]').click(); return true; })()`);
    const saved = await until(`${testid} === "settings-done" ? document.activeElement.textContent : null`);
    check("UI (admin): Save → 'Saved.' (focused); version 5 with 4 per address", saved === "Saved." && (await db.collection("settings").findOne({}))?.emails?.resetPerAddressPerDay === 4, String(saved));
    // Another admin (here: the API with the same account) saves meanwhile → the page's version is old.
    await send(base, admin.cookie, "PUT", "/api/v1/admin/settings", { expectedVersion: 5, emails: { resetPerAddressPerDay: 6, resetPerDayApp: 50 } });
    await setField("settings-resetPerDayApp", "40");
    await js(`(() => { document.querySelector('[data-testid="settings-save"]').click(); return true; })()`);
    const staleText = await until(`document.querySelector('[data-testid="settings-problem"]')?.textContent`);
    const staleFocus = await until(`${testid} === "settings-reload"`);
    await js(`(() => { document.querySelector('[data-testid="settings-reload"]').click(); return true; })()`);
    const reloaded = await until(`document.getElementById("settings-resetPerAddressPerDay").value === "6" && document.getElementById("settings-resetPerDayApp").value === "50"`);
    check(
      "UI (admin): saving over another admin's change → 'Settings were changed by someone else. Reload and try again.' + Reload settings (focused, review N2), which shows the saved values",
      typeof staleText === "string" && staleText.includes("Settings were changed by someone else. Reload and try again.") && staleFocus === true && reloaded === true && (await db.collection("settings").findOne({}))?.emails?.resetPerDayApp === 50,
      String(staleText),
    );
    await p.setViewport({ width: 360, height: 760, deviceScaleFactor: 1 });
    check("UI (admin): phone width (360 px): the Settings tab has no sideways scroll", (await js(noSideways)) === true);
    await p.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });

    // Email not switched on: the page itself.
    await as(null);
    await p.goto({ url: `${offBase}/forgot-password`, timeout: 30_000 });
    const offText = await until(`document.querySelector('[data-testid="forgot-off"]')?.textContent`);
    check(
      `UI (email not set up): amber warning and "Password reset by email isn't switched on yet. Contact us at ${SITE.contactEmail}." with a mailto link, Back to log in; no form`,
      offText === `Password reset by email isn't switched on yet. Contact us at ${SITE.contactEmail}.` && (await js(`!!document.querySelector('[data-testid="forgot-off"] a[href="mailto:${SITE.contactEmail}"]') && !document.querySelector('[data-testid="forgot-form"]')`)) === true,
      String(offText),
    );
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
