import { findConnectionsDueForRenewal, getDb, readDbConfig } from "@bytereel/db";
import type { Inngest } from "inngest";
import { renewConnectionById } from "@/lib/instagram/renewal-server";
import { INSTAGRAM_TOKENS_REFRESH_CRON, INSTAGRAM_TOKENS_REFRESH_REQUESTED } from "../client";

// `refresh-instagram-tokens` (F32; ARCHITECTURE §17.6): once a day, every `active` Instagram connection
// whose token has fewer than 10 days left (and is older than 24 hours) gets a new ~60-day token. A token
// Instagram refuses (or one already past its end) turns the connection `expired` with ONE "Instagram needs
// reconnecting" notification; anything temporary changes nothing and is tried again the next day. The
// work is lib/instagram/token-renewal.ts (shared with the publish job, which renews before posting).
// - Triggers: the daily cron, and the event `instagram.tokens.refresh.requested` (tests, or "Send event"
//   in the Inngest Dev Server).
// - One step per connection (each re-reads its connection; a retried step is safe: the save is
//   conditional on the token it started from). One run at a time.

function database() {
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(`Database settings problem: ${settings.problems.join(" ")}`);
  return getDb(settings.config);
}

export function createRefreshInstagramTokensFunction(inngest: Inngest) {
  return inngest.createFunction(
    {
      id: "refresh-instagram-tokens",
      name: "Renew Instagram tokens",
      triggers: [{ cron: INSTAGRAM_TOKENS_REFRESH_CRON }, { event: INSTAGRAM_TOKENS_REFRESH_REQUESTED }],
      concurrency: [{ limit: 1 }],
      retries: 2,
    },
    async ({ step }) => {
      const db = database();
      const due = await step.run("find-due", () => findConnectionsDueForRenewal(db, new Date()));
      const outcomes: Record<string, number> = {};
      for (const connection of due) {
        const outcome = await step.run(`renew-${connection.id}`, () => renewConnectionById(db, connection));
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }
      return { checked: due.length, outcomes };
    },
  );
}
