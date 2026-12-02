import { type Db, type Document, ObjectId } from "mongodb";
import {
  ADMIN_PAGE,
  AdminActionError,
  afterCursor,
  DAY_MS,
  decodeAdminCursor,
  encodeAdminCursor,
  istDayStart,
  istMonthKey,
  istMonthRange,
} from "./admin-common";
import { USER_COLLECTION } from "./login-guard";
import { paidPlanCostInr, PRICE_LIST_SUMMARY, roundInr } from "./price-list";
import { PROVIDER_USAGE_COLLECTION, type ProviderUsageDocument, type UsageProvider } from "./provider-usage";
import { RENDERS_COLLECTION } from "./renders";

// F34 API costs (read only; API.md I13–I15). Everything comes from `providerUsage` (one row per provider
// request, DATABASE.md §4.15) and, for "videos made", the `renders` that became ready in the period.
// Two amounts everywhere:
//   - Paid now: the stored `estCostInr` (what we actually pay; ₹0 on free plans).
//   - On paid plans: the stored units priced with price-list.ts when read (works for past calls too).
// A row whose model has no price is counted in `unpricedCalls` ("price unknown"), never as ₹0.
// Rows of erased accounts (no `ownerId`: anonymized at the erase, §6.7) still count in every total and
// appear as "Deleted user". Nothing here reads or returns what a creator typed (providerUsage holds none).
// Indexes used: providerUsage `at` (summary, per user), `provider_at` (call log); no new index.

export const COST_PROVIDERS: readonly UsageProvider[] = ["gemini", "elevenlabs", "meta", "vercel-sandbox"];

export type CostPeriod = { key: string; label: string; from: string; to: string };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const monthLabel = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
/** The earliest month the page offers (the app started in 2026). */
export const FIRST_COST_MONTH = "2026-01";

/**
 * `period`: `today` (since midnight IST), `month` (this IST calendar month, the default), `30d` (the last
 * 30 days) or `YYYY-MM` (that IST calendar month, from 2026-01 to this month). Anything else → 400.
 */
export function parseCostPeriod(value: string | null, now: Date = new Date()): { key: string; label: string; from: Date; to: Date } {
  const key = value ?? "month";
  const thisMonth = istMonthKey(now);
  if (key === "today") return { key, label: "Today", from: istDayStart(now), to: now };
  if (key === "30d") return { key, label: "Last 30 days", from: new Date(now.getTime() - 30 * DAY_MS), to: now };
  if (key === "month") return { key, label: `This month (${monthLabel(thisMonth)})`, ...istMonthRange(thisMonth) };
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(key) && key >= FIRST_COST_MONTH && key <= thisMonth) return { key, label: monthLabel(key), ...istMonthRange(key) };
  throw new AdminActionError("INVALID_INPUT", "Please check the highlighted fields.", { issues: [{ path: "period", message: `must be today, month, 30d or a month from ${FIRST_COST_MONTH} to ${thisMonth} (YYYY-MM)` }] });
}

const periodResource = (p: { key: string; label: string; from: Date; to: Date }): CostPeriod => ({ key: p.key, label: p.label, from: p.from.toISOString(), to: p.to.toISOString() });

export type CostUnits = { promptTokens: number; outputTokens: number; characters: number; renderSeconds: number };
export type CostAmounts = { paidNowInr: number; onPaidPlansInr: number; unpricedCalls: number };
export type CostLine = CostAmounts & { calls: number; failedCalls: number; units: CostUnits };
export type ProviderCost = CostLine & { provider: UsageProvider; byOperation: (CostLine & { operation: string })[] };

export type CostSummary = {
  period: CostPeriod;
  priceList: typeof PRICE_LIST_SUMMARY;
  providers: ProviderCost[];
  totals: CostAmounts & { calls: number; failedCalls: number; videos: number; perVideo: CostAmounts | null };
};

/** One aggregated group: same owner, provider, operation, model and UTC day. */
type UsageGroup = {
  _id: { ownerId: ObjectId | null; provider: string; operation: string; model: string; day: string };
  calls: number;
  failedCalls: number;
  promptTokens: number;
  outputTokens: number;
  characters: number;
  renderSeconds: number;
  estCostInr: number;
};

/**
 * Grouped by owner, provider, operation, model and UTC day, so each group is priced with the price of
 * its day (price-list.ts) without reading every row into the server.
 */
async function usageGroups(db: Db, match: Document): Promise<UsageGroup[]> {
  return db
    .collection<ProviderUsageDocument>(PROVIDER_USAGE_COLLECTION)
    .aggregate<UsageGroup>([
      { $match: match },
      {
        $group: {
          _id: { ownerId: { $ifNull: ["$ownerId", null] }, provider: "$provider", operation: "$operation", model: "$model", day: { $dateToString: { date: "$at", format: "%Y-%m-%d", timezone: "UTC" } } },
          calls: { $sum: 1 },
          failedCalls: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
          promptTokens: { $sum: { $ifNull: ["$units.promptTokens", 0] } },
          outputTokens: { $sum: { $ifNull: ["$units.outputTokens", 0] } },
          characters: { $sum: { $ifNull: ["$units.characters", 0] } },
          renderSeconds: { $sum: { $ifNull: ["$units.renderSeconds", 0] } },
          estCostInr: { $sum: { $ifNull: ["$estCostInr", 0] } },
        },
      },
    ])
    .toArray();
}

/** "On paid plans" for a group (null = price unknown). No usage costs nothing, whatever the model. */
function groupPaidPlanInr(g: UsageGroup): number | null {
  if (g.promptTokens + g.outputTokens + g.characters + g.renderSeconds === 0) return 0;
  return paidPlanCostInr({ provider: g._id.provider, model: g._id.model, units: g, at: new Date(`${g._id.day}T00:00:00.000Z`) });
}

const emptyLine = (): CostLine => ({ calls: 0, failedCalls: 0, units: { promptTokens: 0, outputTokens: 0, characters: 0, renderSeconds: 0 }, paidNowInr: 0, onPaidPlansInr: 0, unpricedCalls: 0 });

function addGroup(line: CostLine, g: UsageGroup): void {
  line.calls += g.calls;
  line.failedCalls += g.failedCalls;
  line.units.promptTokens += g.promptTokens;
  line.units.outputTokens += g.outputTokens;
  line.units.characters += g.characters;
  line.units.renderSeconds += g.renderSeconds;
  line.paidNowInr += g.estCostInr;
  const paid = groupPaidPlanInr(g);
  if (paid === null) line.unpricedCalls += g.calls;
  else line.onPaidPlansInr += paid;
}

function roundLine<T extends CostAmounts>(line: T): T {
  return { ...line, paidNowInr: roundInr(line.paidNowInr), onPaidPlansInr: roundInr(line.onPaidPlansInr) };
}

const inPeriod = (p: { from: Date; to: Date }) => ({ at: { $gte: p.from, $lt: p.to } });

/** Videos made in the period: renders that became ready in it (all owners). */
async function videosMade(db: Db, p: { from: Date; to: Date }, ownerIds?: ObjectId[]): Promise<Map<string, number>> {
  const rows = await db
    .collection(RENDERS_COLLECTION)
    .aggregate<{ _id: ObjectId; n: number }>([{ $match: { status: "ready", readyAt: { $gte: p.from, $lt: p.to }, ...(ownerIds ? { ownerId: { $in: ownerIds } } : {}) } }, { $group: { _id: "$ownerId", n: { $sum: 1 } } }])
    .toArray();
  return new Map(rows.map((r) => [r._id.toHexString(), r.n]));
}

/**
 * ₹ per video (null with no video). F34 review S3: `unpricedCalls` comes along, so "on paid plans" per video
 * shows the same "+ N calls: price unknown" note as the total it is divided from (never a silent ₹0).
 */
const perVideo = (amounts: CostAmounts, videos: number): CostAmounts | null =>
  videos > 0 ? { paidNowInr: roundInr(amounts.paidNowInr / videos), onPaidPlansInr: roundInr(amounts.onPaidPlansInr / videos), unpricedCalls: amounts.unpricedCalls } : null;

/** I13: one card per service, Gemini split by operation, totals and the cost per video. */
export async function costSummary(db: Db, periodKey: string | null, now: Date = new Date()): Promise<CostSummary> {
  const period = parseCostPeriod(periodKey, now);
  const [groups, videos] = await Promise.all([usageGroups(db, inPeriod(period)), videosMade(db, period)]);
  const providers = new Map<string, ProviderCost>(COST_PROVIDERS.map((p) => [p, { provider: p, ...emptyLine(), byOperation: [] }]));
  const operations = new Map<string, CostLine & { operation: string }>();
  for (const g of groups) {
    let provider = providers.get(g._id.provider);
    if (!provider) providers.set(g._id.provider, (provider = { provider: g._id.provider as UsageProvider, ...emptyLine(), byOperation: [] }));
    addGroup(provider, g);
    const opKey = `${g._id.provider}:${g._id.operation}`;
    let op = operations.get(opKey);
    if (!op) {
      op = { operation: g._id.operation, ...emptyLine() };
      operations.set(opKey, op);
      provider.byOperation.push(op);
    }
    addGroup(op, g);
  }
  const list = [...providers.values()].map((p) => ({ ...roundLine(p), byOperation: p.byOperation.map(roundLine).sort((a, b) => b.calls - a.calls) }));
  const totals = list.reduce<CostAmounts & { calls: number; failedCalls: number }>(
    (sum, p) => ({ calls: sum.calls + p.calls, failedCalls: sum.failedCalls + p.failedCalls, paidNowInr: sum.paidNowInr + p.paidNowInr, onPaidPlansInr: sum.onPaidPlansInr + p.onPaidPlansInr, unpricedCalls: sum.unpricedCalls + p.unpricedCalls }),
    { calls: 0, failedCalls: 0, paidNowInr: 0, onPaidPlansInr: 0, unpricedCalls: 0 },
  );
  const videoCount = [...videos.values()].reduce((a, b) => a + b, 0);
  const rounded = roundLine(totals);
  return { period: periodResource(period), priceList: PRICE_LIST_SUMMARY, providers: list, totals: { ...rounded, videos: videoCount, perVideo: perVideo(rounded, videoCount) } };
}

export type UserCostRow = {
  /** null = rows of erased accounts ("Deleted user"). */
  userId: string | null;
  name: string | null;
  email: string | null;
  deleted: boolean;
  videos: number;
  gemini: CostAmounts;
  voice: CostAmounts;
  total: CostAmounts;
  perVideo: CostAmounts | null;
};

const zero = (): CostAmounts => ({ paidNowInr: 0, onPaidPlansInr: 0, unpricedCalls: 0 });
const add = (a: CostAmounts, b: CostAmounts): CostAmounts => ({ paidNowInr: a.paidNowInr + b.paidNowInr, onPaidPlansInr: a.onPaidPlansInr + b.onPaidPlansInr, unpricedCalls: a.unpricedCalls + b.unpricedCalls });

/** At most this many users in the cost-per-user table (the beta has a handful; the biggest come first). */
export const USER_COST_ROWS_MAX = 200;

/**
 * I14: videos made, Gemini ₹, voice ₹, total and ₹ per video for every user with usage or videos in the
 * period, sorted by the total on paid plans (then paid now), biggest first. Rows of erased accounts are
 * one "Deleted user" row (their videos are gone, so its per-video cost is empty). At most 200 rows, the
 * biggest first; `truncated` (F34 review N3) says more users had usage ("Top 200 users").
 */
export async function costPerUser(db: Db, periodKey: string | null, now: Date = new Date()): Promise<{ period: CostPeriod; items: UserCostRow[]; truncated: boolean }> {
  const period = parseCostPeriod(periodKey, now);
  const [groups, videos] = await Promise.all([usageGroups(db, inPeriod(period)), videosMade(db, period)]);
  const rows = new Map<string, { gemini: CostAmounts; voice: CostAmounts; total: CostAmounts }>();
  const rowOf = (id: string) => {
    let row = rows.get(id);
    if (!row) rows.set(id, (row = { gemini: zero(), voice: zero(), total: zero() }));
    return row;
  };
  for (const g of groups) {
    const row = rowOf(g._id.ownerId ? g._id.ownerId.toHexString() : "deleted");
    const paid = groupPaidPlanInr(g);
    const amounts: CostAmounts = { paidNowInr: g.estCostInr, onPaidPlansInr: paid ?? 0, unpricedCalls: paid === null ? g.calls : 0 };
    if (g._id.provider === "gemini") row.gemini = add(row.gemini, amounts);
    if (g._id.provider === "elevenlabs") row.voice = add(row.voice, amounts);
    row.total = add(row.total, amounts);
  }
  for (const id of videos.keys()) rowOf(id);
  const ids = [...rows.keys()].filter((id) => id !== "deleted").map((id) => new ObjectId(id));
  const users = new Map(
    (await db.collection<{ _id: ObjectId; name: string; email: string }>(USER_COLLECTION).find({ _id: { $in: ids } }, { projection: { name: 1, email: 1 } }).toArray()).map((u) => [u._id.toHexString(), u]),
  );
  // An owner id whose user is gone (erased between the reads) joins the "Deleted user" row.
  for (const id of [...rows.keys()]) {
    if (id === "deleted" || users.has(id)) continue;
    const gone = rows.get(id)!;
    rows.delete(id);
    const deleted = rowOf("deleted");
    deleted.gemini = add(deleted.gemini, gone.gemini);
    deleted.voice = add(deleted.voice, gone.voice);
    deleted.total = add(deleted.total, gone.total);
  }
  const round = (a: CostAmounts): CostAmounts => ({ ...a, paidNowInr: roundInr(a.paidNowInr), onPaidPlansInr: roundInr(a.onPaidPlansInr) });
  const items: UserCostRow[] = [...rows.entries()].map(([id, row]) => {
    const user = id === "deleted" ? null : users.get(id)!;
    const count = id === "deleted" ? 0 : (videos.get(id) ?? 0);
    const total = round(row.total);
    return { userId: user ? id : null, name: user?.name ?? null, email: user?.email ?? null, deleted: !user, videos: count, gemini: round(row.gemini), voice: round(row.voice), total, perVideo: perVideo(total, count) };
  });
  items.sort((a, b) => b.total.onPaidPlansInr - a.total.onPaidPlansInr || b.total.paidNowInr - a.total.paidNowInr || b.videos - a.videos || (a.email ?? "~").localeCompare(b.email ?? "~"));
  return { period: periodResource(period), items: items.slice(0, USER_COST_ROWS_MAX), truncated: items.length > USER_COST_ROWS_MAX };
}

export type CallLogItem = {
  id: string;
  at: string;
  /** null = an erased account ("Deleted user"). */
  user: { id: string; email: string } | null;
  operation: string;
  model: string;
  units: CostUnits;
  status: ProviderUsageDocument["status"];
  outcome: string | null;
  errorCode: string | null;
  latencyMs: number | null;
  paidNowInr: number;
  /** null = price unknown. */
  onPaidPlansInr: number | null;
};

export function isCostProvider(value: string): value is UsageProvider {
  return (COST_PROVIDERS as readonly string[]).includes(value);
}

/**
 * I15: one service's calls in the period, newest first (`at` desc, `_id` desc), in cursor pages. Only
 * metadata: time, user email, operation, model, units, result, ₹ (never any creator text).
 */
export async function costCallLog(
  db: Db,
  input: { provider: UsageProvider; period: string | null; limit?: number; cursor?: string | null; now?: Date },
): Promise<{ period: CostPeriod; items: CallLogItem[]; nextCursor: string | null }> {
  const period = parseCostPeriod(input.period, input.now ?? new Date());
  const limit = input.limit ?? ADMIN_PAGE.defaultLimit;
  const filterKey = `${input.provider}|${period.key}`;
  const filter: Document = { provider: input.provider, ...inPeriod(period) };
  if (input.cursor) Object.assign(filter, afterCursor("at", decodeAdminCursor(input.cursor, "calls", filterKey)));
  const docs = await db
    .collection<ProviderUsageDocument>(PROVIDER_USAGE_COLLECTION)
    .find(filter, {
      sort: { at: -1, _id: -1 },
      limit: limit + 1,
      projection: { _id: 1, ownerId: 1, provider: 1, operation: 1, model: 1, units: 1, status: 1, outcome: 1, errorCode: 1, latencyMs: 1, estCostInr: 1, at: 1 },
    })
    .toArray();
  const page = docs.slice(0, limit);
  const ownerIds = [...new Set(page.filter((d) => d.ownerId).map((d) => d.ownerId!.toHexString()))].map((id) => new ObjectId(id));
  const emails = new Map(
    (await db.collection<{ _id: ObjectId; email: string }>(USER_COLLECTION).find({ _id: { $in: ownerIds } }, { projection: { email: 1 } }).toArray()).map((u) => [u._id.toHexString(), u.email]),
  );
  const items = page.map((d): CallLogItem => {
    const units: CostUnits = { promptTokens: d.units?.promptTokens ?? 0, outputTokens: d.units?.outputTokens ?? 0, characters: d.units?.characters ?? 0, renderSeconds: d.units?.renderSeconds ?? 0 };
    const owner = d.ownerId ? d.ownerId.toHexString() : null;
    const email = owner ? emails.get(owner) : undefined;
    const used = units.promptTokens + units.outputTokens + units.characters + units.renderSeconds;
    const paid = used === 0 ? 0 : paidPlanCostInr({ provider: d.provider, model: d.model, units, at: d.at });
    return {
      id: d._id.toHexString(),
      at: d.at.toISOString(),
      user: owner && email ? { id: owner, email } : null,
      operation: d.operation,
      model: d.model,
      units,
      status: d.status,
      outcome: d.outcome ?? null,
      errorCode: d.errorCode ?? null,
      latencyMs: d.latencyMs ?? null,
      paidNowInr: roundInr(d.estCostInr ?? 0),
      onPaidPlansInr: paid === null ? null : roundInr(paid),
    };
  });
  const last = page[page.length - 1];
  return { period: periodResource(period), items, nextCursor: docs.length > limit && last ? encodeAdminCursor("calls", filterKey, last.at, last._id) : null };
}

/**
 * For the users list (I4/I5): each user's cost this IST month, paid now and on paid plans (with the
 * calls whose price is unknown), and videos made this month.
 */
export async function monthCostsOf(db: Db, ownerIds: ObjectId[], now: Date = new Date()): Promise<Map<string, CostAmounts & { videos: number }>> {
  const out = new Map<string, CostAmounts & { videos: number }>(ownerIds.map((id) => [id.toHexString(), { ...zero(), videos: 0 }]));
  if (ownerIds.length === 0) return out;
  const month = istMonthRange(istMonthKey(now));
  const [groups, videos] = await Promise.all([usageGroups(db, { ownerId: { $in: ownerIds }, ...inPeriod(month) }), videosMade(db, month, ownerIds)]);
  for (const g of groups) {
    const row = g._id.ownerId ? out.get(g._id.ownerId.toHexString()) : undefined;
    if (!row) continue;
    const paid = groupPaidPlanInr(g);
    row.paidNowInr += g.estCostInr;
    if (paid === null) row.unpricedCalls += g.calls;
    else row.onPaidPlansInr += paid;
  }
  for (const [id, row] of out) {
    row.videos = videos.get(id) ?? 0;
    row.paidNowInr = roundInr(row.paidNowInr);
    row.onPaidPlansInr = roundInr(row.onPaidPlansInr);
  }
  return out;
}
