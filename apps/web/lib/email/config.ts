import { existsSync } from "node:fs";
import path from "node:path";
import { SITE } from "../site";

// Which way emails leave the app (F35; only password-reset emails exist in V1, ARCHITECTURE D3). Server only.
//   - "resend": RESEND_API_KEY + EMAIL_FROM set → a plain HTTPS call to Resend (lib/email/send.ts).
//   - "outbox": EMAIL_OUTBOX_DIR set → each email is written as files into that folder inside the project
//     (e.g. runs/email-outbox, git-ignored), nothing is sent. For your own test with `npm run dev`. Refused in
//     production (`next start`, Vercel), except on the automated test server with E2E_FAKE_EMAIL=1 (test
//     database `bytereel_test`, http://localhost:3230–3239, never on Vercel). When set, it wins over Resend.
//   - "off": neither → the Forgot password page says reset by email isn't switched on yet; nothing is sent.
// On the test database the REAL Resend is always refused, so a test can never send a real email.
// `problems` are plain sentences for the start-up check; they never contain the key.

export type EmailConfig = { mode: "resend"; apiKey: string; from: string } | { mode: "outbox"; dir: string; from: string } | { mode: "off" };

export const FAKE_EMAIL_ENV = "E2E_FAKE_EMAIL";
const TEST_DB = "bytereel_test";
const TEST_ORIGIN = /^http:\/\/localhost:323\d$/;

/** "you@domain.com" or "Name <you@domain.com>" (no line breaks, no quotes). */
const BARE_EMAIL = /^[^\s<>@"]+@[^\s<>@"]+\.[^\s<>@"]+$/;
const NAMED_EMAIL = /^([^<>"\r\n]{1,80}) <([^\s<>@"]+@[^\s<>@"]+\.[^\s<>@"]+)>$/;

/** The sender as Resend wants it: a bare address gets the product name in front. Null when it isn't valid. */
export function formatFrom(raw: string): string | null {
  const value = raw.trim();
  if (BARE_EMAIL.test(value)) return `${SITE.name} <${value}>`;
  const named = NAMED_EMAIL.exec(value);
  if (named && named[1]!.trim() !== "") return `${named[1]!.trim()} <${named[2]}>`;
  return null;
}

/** The repository root: the folder that holds packages/db (the web app runs in apps/web). */
export function emailProjectRoot(start: string = process.cwd()): string {
  let dir = path.resolve(/*turbopackIgnore: true*/ start);
  for (;;) {
    if (existsSync(path.join(/*turbopackIgnore: true*/ dir, "packages", "db", "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("Couldn't find the project folder (packages/db) from the current folder.");
    dir = parent;
  }
}

function isInside(root: string, dir: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(dir));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function databaseName(env: NodeJS.ProcessEnv): string {
  return env.MONGODB_DB?.trim() || "bytereel";
}

/** Why the test switch can't be used here, or null when it is off or allowed. */
export function fakeEmailProblem(env: NodeJS.ProcessEnv): string | null {
  const flag = env[FAKE_EMAIL_ENV];
  if (flag === undefined || flag === "") return null;
  if (flag !== "1") return `${FAKE_EMAIL_ENV} must be "1" or unset.`;
  if (env.VERCEL || env.VERCEL_ENV) return `${FAKE_EMAIL_ENV} is set on Vercel. Remove it from the project's environment variables.`;
  if (databaseName(env) !== TEST_DB) return `${FAKE_EMAIL_ENV} is only allowed with MONGODB_DB=${TEST_DB}.`;
  if (!TEST_ORIGIN.test(env.BETTER_AUTH_URL ?? "")) return `${FAKE_EMAIL_ENV} is only allowed on a local test server (http://localhost:3230–3239).`;
  if (!env.EMAIL_OUTBOX_DIR?.trim()) return `${FAKE_EMAIL_ENV} needs EMAIL_OUTBOX_DIR (the folder the test reads the emails from).`;
  return null;
}

export function isProduction(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.VERCEL || env.VERCEL_ENV) || env.NODE_ENV === "production";
}

export function readEmailConfig(env: NodeJS.ProcessEnv = process.env, root?: string): { config: EmailConfig; problems: string[] } {
  const problems: string[] = [];
  const fakeProblem = fakeEmailProblem(env);
  if (fakeProblem) problems.push(fakeProblem);
  const fakeOn = env[FAKE_EMAIL_ENV] === "1" && fakeProblem === null;

  const rawFrom = env.EMAIL_FROM?.trim() ?? "";
  const from = rawFrom ? formatFrom(rawFrom) : null;
  if (rawFrom && !from) problems.push('EMAIL_FROM must be an email address, like "onboarding@resend.dev" or "ByteReel <no-reply@your-domain>".');

  const outbox = env.EMAIL_OUTBOX_DIR?.trim() ?? "";
  if (outbox) {
    if (isProduction(env) && !fakeOn) {
      problems.push("EMAIL_OUTBOX_DIR is only for your own computer (npm run dev) and the automated tests. It is ignored here: remove it.");
    } else {
      let projectRoot: string | null = root ?? null;
      try {
        projectRoot ??= emailProjectRoot();
      } catch {
        projectRoot = null;
      }
      const dir = projectRoot ? path.resolve(/*turbopackIgnore: true*/ projectRoot, outbox) : null;
      if (!projectRoot || !dir || !isInside(projectRoot, dir)) {
        problems.push('EMAIL_OUTBOX_DIR must be a folder inside the project, like "runs/email-outbox".');
      } else {
        return { config: { mode: "outbox", dir, from: from ?? `${SITE.name} <onboarding@resend.dev>` }, problems };
      }
    }
  }

  if (databaseName(env) === TEST_DB) {
    if (env.RESEND_API_KEY?.trim()) problems.push(`The real Resend is never used with MONGODB_DB=${TEST_DB}. Use EMAIL_OUTBOX_DIR (and ${FAKE_EMAIL_ENV}=1 on the test server).`);
    return { config: { mode: "off" }, problems };
  }

  const apiKey = env.RESEND_API_KEY?.trim() ?? "";
  if (!apiKey) return { config: { mode: "off" }, problems };
  if (!apiKey.startsWith("re_")) {
    problems.push("RESEND_API_KEY doesn't look like a Resend API key (they start with re_). Password reset by email stays off.");
    return { config: { mode: "off" }, problems };
  }
  if (!from) {
    if (!rawFrom) problems.push('EMAIL_FROM is missing. Set it next to RESEND_API_KEY, e.g. "onboarding@resend.dev" until your domain is set up. Password reset by email stays off.');
    return { config: { mode: "off" }, problems };
  }
  return { config: { mode: "resend", apiKey, from }, problems };
}
