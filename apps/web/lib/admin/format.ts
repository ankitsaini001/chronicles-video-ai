// F34 admin page: words and numbers, India time everywhere (founder). Safe in the browser: no server code.

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const number = new Intl.NumberFormat("en-IN");
const rupees = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const formatNumber = (n: number) => number.format(n);
/** "₹1,234.50" */
export const formatInr = (n: number) => `₹${rupees.format(n)}`;

function istParts(iso: string) {
  const d = new Date(new Date(iso).getTime() + IST_OFFSET_MS);
  const hours = d.getUTCHours();
  return {
    day: d.getUTCDate(),
    month: MONTHS[d.getUTCMonth()]!,
    year: d.getUTCFullYear(),
    time: `${hours % 12 === 0 ? 12 : hours % 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`,
    key: d.toISOString().slice(0, 10),
  };
}

/** "12 Nov 2026" (IST). */
export function istDate(iso: string): string {
  const p = istParts(iso);
  return `${String(p.day).padStart(2, "0")} ${p.month} ${p.year}`;
}

/** "Today, 9:40 AM" / "Yesterday, 6:05 PM" / "12 Nov 2026, 9:40 AM" (IST). */
export function istWhen(iso: string, now: Date = new Date()): string {
  const p = istParts(iso);
  const today = istParts(now.toISOString()).key;
  const yesterday = istParts(new Date(now.getTime() - 86_400_000).toISOString()).key;
  if (p.key === today) return `Today, ${p.time}`;
  if (p.key === yesterday) return `Yesterday, ${p.time}`;
  return `${istDate(iso)}, ${p.time}`;
}

/** "12 Nov, 9:40 AM IST" for one-line details. */
export function istDateTime(iso: string): string {
  const p = istParts(iso);
  return `${p.day} ${p.month} ${p.year}, ${p.time} IST`;
}

/**
 * F36 QA Q3: "12 Dec 2026, 7:00 PM IST" in the viewer's own timezone (the admin's account setting); India time
 * when the zone is unknown. Built from the number parts, so the server and the browser print the same text.
 */
export function zonedDateTime(iso: string, timeZone: string): string {
  let parts: Intl.DateTimeFormatPart[];
  let zone = timeZone;
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso));
  } catch {
    return istDateTime(iso);
  }
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const hours = part("hour") % 24;
  const time = `${hours % 12 === 0 ? 12 : hours % 12}:${String(part("minute")).padStart(2, "0")} ${hours < 12 ? "AM" : "PM"}`;
  if (zone === "Asia/Kolkata" || zone === "Asia/Calcutta") zone = "IST";
  return `${part("day")} ${MONTHS[part("month") - 1]} ${part("year")}, ${time} ${zone}`;
}

/** "Nov 2026" for a `YYYY-MM`. */
export function monthName(month: string): string {
  return `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
}

/** The last `count` IST months, newest first, as `YYYY-MM` (from 2026-01). */
export function recentMonths(now: Date = new Date(), count = 12): string[] {
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() - i, 1));
    const key = d.toISOString().slice(0, 7);
    if (key < "2026-01") break;
    out.push(key);
  }
  return out;
}

/** What each Gemini / ElevenLabs operation is for, in plain words. */
export const OPERATION_LABELS: Record<string, string> = {
  plan: "Storyboard",
  revise: "Changes",
  brainstorm: "Brainstorm",
  caption: "Caption",
  tts_with_timestamps: "Narration",
};
export const operationLabel = (op: string) => OPERATION_LABELS[op] ?? op;

export const JOB_TYPE_LABELS: Record<string, string> = { plan: "Storyboard", revise: "Changes", generate: "Video", caption: "Captions", publish: "Publish" };
export const JOB_STATE_LABELS: Record<string, string> = { queued: "Waiting", running: "Running", succeeded: "Done", failed: "Failed", needs_input: "Needs input", cancelled: "Cancelled" };

export const STATUS_LABELS: Record<string, string> = { active: "Active", suspended: "Suspended", deleting: "Deleting" };

/** "1 day" / "12 days" */
export const plural = (n: number, one: string, many = `${one}s`) => `${formatNumber(n)} ${n === 1 ? one : many}`;
