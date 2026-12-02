import { findAccountsDueForErase, findConnectionsDueForRenewal, getDb, readDbConfig } from "@bytereel/db";
import type { Inngest } from "inngest";
import { cleanUpPendingDeletions, eraseAccountSafely } from "@/lib/account/erase-server";
import { renewConnectionById } from "@/lib/instagram/renewal-server";
import { DAILY_MAINTENANCE_REQUESTED, INSTAGRAM_TOKENS_REFRESH_CRON, INSTAGRAM_TOKENS_REFRESH_REQUESTED } from "../client";

// The ONE daily job, shown as "Daily maintenance" (its id stays `refresh-instagram-tokens`: changing an
// id makes Inngest see a new function). In this order:
// 1. F33: any Instagram connection still left for a pending account deletion is deleted (Meta's rule; B3
//    normally did it already). First, so a deleted account's token is never renewed (code review NICE 4).
// 2. F32 (ARCHITECTURE §17.6): every `active` Instagram connection whose token has fewer than 10 days
//    left (and is older than 24 hours) gets a new ~60-day token. A token Instagram refuses (or one past its
//    end) turns the connection `expired` with ONE "Instagram needs reconnecting" notification; anything
//    temporary changes nothing and is tried again the next day (lib/instagram/token-renewal.ts).
// 3. F33 (DATABASE.md §6.7): accounts deleted 30 days ago are erased, one step each (safe to repeat:
//    lib/account/erase-server.ts → packages/db account.ts `eraseAccount`). A failed erase is recorded and
//    counted as `failed`, and the run goes on with the next account (code review SHOULD 1).
// - Triggers: the daily cron (10:30 AM India time), and the events `instagram.tokens.refresh.requested`
//   (F32) and `daily.maintenance.requested` (F33): tests, or "Send event" in the Inngest Dev Server.
// - Inngest allows 1,000 steps per run: 1 clean-up + at most 900 renewals + 1 look-up + 50 erases + 1.
// - One run at a time.

function database() {
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(`Database settings problem: ${settings.problems.join(" ")}`);
  return getDb(settings.config);
}

export function createRefreshInstagramTokensFunction(inngest: Inngest) {
  return inngest.createFunction(
    {
      id: "refresh-instagram-tokens",
      name: "Daily maintenance",
      triggers: [{ cron: INSTAGRAM_TOKENS_REFRESH_CRON }, { event: INSTAGRAM_TOKENS_REFRESH_REQUESTED }, { event: DAILY_MAINTENANCE_REQUESTED }],
      concurrency: [{ limit: 1 }],
      retries: 2,
    },
    async ({ step }) => {
      const db = database();
      const instagramCleaned = await step.run("deletion-cleanup", () => cleanUpPendingDeletions(db));

      const due = await step.run("find-due", () => findConnectionsDueForRenewal(db, new Date()));
      const outcomes: Record<string, number> = {};
      for (const connection of due) {
        const outcome = await step.run(`renew-${connection.id}`, () => renewConnectionById(db, connection));
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }

      const toErase = await step.run("find-erase-due", () => findAccountsDueForErase(db, new Date()));
      const erased: Record<string, number> = {};
      for (const request of toErase) {
        const result = await step.run(`erase-${request.id}`, () => eraseAccountSafely(db, request.id));
        erased[result.outcome] = (erased[result.outcome] ?? 0) + 1;
      }
      return { instagramCleaned, checked: due.length, outcomes, eraseDue: toErase.length, erased };
    },
  );
}
