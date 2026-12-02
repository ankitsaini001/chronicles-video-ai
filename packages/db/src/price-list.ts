import type { ProviderUsageUnits, UsageProvider } from "./provider-usage";

// F34 API costs: the ONE price list for "On paid plans" (founder OKs the numbers before they are used
// for decisions). It prices stored usage (tokens, characters) when the admin page READS it, so past
// calls are priced too and no database field changes. "Paid now" is never computed here: it is the
// stored `providerUsage.estCostInr` (₹0 while we are on free plans).
//
// Checked on 2 December 2026 on the official pricing pages:
// - Gemini API, paid tier, "Standard" (interactive) prices per 1M tokens; the output price includes
//   thinking tokens (we store them in `outputTokens`). Source: https://ai.google.dev/gemini-api/docs/pricing
//   (redirects to https://aistudio.google.com/docs/pricing). Gemini 3.6 Flash and 3.8 Flash cost
//   $0.75 / $3.75 "through December 31, 2026" and $1.50 / $7.50 "starting January 1, 2027". Each call is
//   priced with the price of the day it was made (UTC).
// - ElevenLabs Starter plan (PRD §14 "Cost Plan" names "ElevenLabs Starter (~$6/month)" for commercial rights;
//   ARCHITECTURE §25.3 "Starter/Creator"): $6 per month for 30,000 credits; Multilingual v2 costs 1 credit
//   per character, so $0.0002 per character ($0.20 per 1,000). Sources: https://elevenlabs.io/pricing
//   (plan card + FAQ "Multilingual v2 also cost 1 credit"). For comparison the API page
//   https://elevenlabs.io/pricing/api lists "v2 Multilingual" at $0.08 per 1K characters; we use the
//   higher plan rate (the plan is what we would buy).
// - USD → INR: a fixed ₹92.05, the FBIL reference rate of 1 December 2026 (₹92.0456), rounded.
// - Meta (Instagram API): free. Video rendering runs on our own server: ₹0.
// A model or voice model that is not in this list is "price unknown" (never ₹0).

export const PRICE_LIST_CHECKED_ON = "2026-12-02";
export const USD_TO_INR = 92.05;

type TokenPrice = { inputUsdPerMillion: number; outputUsdPerMillion: number };
/** A price that applies from `from` (UTC) until the next entry's `from`. The first entry has `from: null`. */
type DatedTokenPrice = TokenPrice & { from: string | null };

/** Gemini models used in the code (GEMINI_MODEL, GEMINI_BRAINSTORM_MODEL, GEMINI_CAPTION_MODEL, the pipeline baseline). */
export const GEMINI_PRICES: Readonly<Record<string, readonly DatedTokenPrice[]>> = {
  "gemini-3.6-flash": [
    { from: null, inputUsdPerMillion: 0.75, outputUsdPerMillion: 3.75 },
    { from: "2027-01-01T00:00:00.000Z", inputUsdPerMillion: 1.5, outputUsdPerMillion: 7.5 },
  ],
  "gemini-3.8-flash": [
    { from: null, inputUsdPerMillion: 0.75, outputUsdPerMillion: 3.75 },
    { from: "2027-01-01T00:00:00.000Z", inputUsdPerMillion: 1.5, outputUsdPerMillion: 7.5 },
  ],
  "gemini-3.1-flash-lite": [{ from: null, inputUsdPerMillion: 0.25, outputUsdPerMillion: 1.5 }],
};

/** The ElevenLabs paid plan we price narration with, per character, for the voice models it covers. */
export const ELEVENLABS_PLAN = {
  name: "Starter",
  usdPerMonth: 6,
  creditsPerMonth: 30_000,
  /** Credits per character for each priced model (Multilingual v2: 1). */
  creditsPerCharacter: { eleven_multilingual_v2: 1 } as Readonly<Record<string, number>>,
} as const;

/** What the admin page shows about the price list (no secrets, no per-call data). */
export const PRICE_LIST_SUMMARY = {
  checkedOn: PRICE_LIST_CHECKED_ON,
  usdToInr: USD_TO_INR,
  elevenLabsPlan: ELEVENLABS_PLAN.name,
} as const;

/** The Gemini price for this model on this day, or null when the model is not in the list. */
export function geminiPriceAt(model: string, at: Date): TokenPrice | null {
  const prices = GEMINI_PRICES[model];
  if (!prices) return null;
  let current: DatedTokenPrice | null = null;
  for (const price of prices) if (price.from === null || at.getTime() >= Date.parse(price.from)) current = price;
  return current;
}

/** Rupees rounded to the paisa (0.01). */
export function roundInr(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * "On paid plans" for one call (or a group of calls of the same provider, model and day): what this
 * usage would cost on the paid plans above, in rupees (NOT rounded, so sums stay exact), or null when
 * the price is unknown (a model missing from the list).
 */
export function paidPlanCostInr(input: { provider: UsageProvider | string; model: string; units: Partial<ProviderUsageUnits>; at: Date }): number | null {
  const units = { promptTokens: 0, outputTokens: 0, characters: 0, ...input.units };
  switch (input.provider) {
    case "gemini": {
      const price = geminiPriceAt(input.model, input.at);
      if (!price) return null;
      const usd = (units.promptTokens / 1_000_000) * price.inputUsdPerMillion + (units.outputTokens / 1_000_000) * price.outputUsdPerMillion;
      return usd * USD_TO_INR;
    }
    case "elevenlabs": {
      const credits = ELEVENLABS_PLAN.creditsPerCharacter[input.model];
      if (credits === undefined) return null;
      const usd = units.characters * credits * (ELEVENLABS_PLAN.usdPerMonth / ELEVENLABS_PLAN.creditsPerMonth);
      return usd * USD_TO_INR;
    }
    case "meta":
    case "vercel-sandbox":
      return 0;
    default:
      return null;
  }
}
