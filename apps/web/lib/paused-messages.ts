// F36 (Stitch "Creator paused + maintenance", approved 2026-12-07): what the creator reads when new AI /
// video work is paused. Shared by the server (the storyboard's pre-check) and the browser (the answers of
// C2, D5, D8, E2, C7, H1). No imports, so client components can use it.
// - 503 SPEND_CEILING for a DAILY app limit (`details.ceiling` gemini_requests_day / spend_inr_day): the
//   API's message "Video generation is paused for today" + one line saying where the work is and when to
//   come back. The monthly voice ceiling (`voice_characters_per_month`) keeps its own F27 sentence.
// - 503 MAINTENANCE: the API's message as it is.
// QA N1: these sentences are shown in the amber "paused" box (components/app/PausedBox.tsx), not the red
// error box; `pausedParts` tells a pause sentence from any other message and splits off its bold title.

export const PAUSED_TITLE = "Video generation is paused for today";
/** The first words of the 503 MAINTENANCE message (AI_PAUSE_MESSAGES.MAINTENANCE; a unit test checks they match). */
export const MAINTENANCE_TITLE = "Maintenance in progress.";

/** A pause sentence (from `pausedText`) → its bold title and the rest; any other text → null. */
export function pausedParts(text: string | null | undefined): { title: string; rest: string } | null {
  if (!text) return null;
  for (const title of [`${PAUSED_TITLE}.`, MAINTENANCE_TITLE]) {
    if (text.startsWith(title)) return { title, rest: text.slice(title.length).trim() };
  }
  return null;
}

/** Where the refused action lives (the line after the title). */
export type PausedStep = "idea" | "plan" | "storyboard" | "change" | "video" | "brainstorm" | "caption";

const LINES: Record<PausedStep, string> = {
  idea: "Your idea is still here: try again after midnight (India time).",
  plan: "Your idea is saved. Try again after midnight (India time).",
  storyboard: "The app reached its daily limit. Your storyboard is saved: come back after midnight (India time) to make the video.",
  change: "The app reached its daily limit. Your storyboard is saved: come back after midnight (India time) to ask for changes.",
  video: "The app reached its daily limit. Your storyboard is saved: come back after midnight (India time) to make the video.",
  brainstorm: "The app reached its daily limit. Try again after midnight (India time).",
  caption: "You can still write your own caption, or try again after midnight (India time).",
};

const DAILY_CEILINGS = ["gemini_requests_day", "spend_inr_day"];

/** The full sentence for a daily-limit pause at this step. */
export function pausedTodayText(step: PausedStep): string {
  return `${PAUSED_TITLE}. ${LINES[step]}`;
}

/** A refused answer → the text to show when new work is paused, else null (show the answer as usual). */
export function pausedText(answer: { code?: string | null | undefined; message?: string | null | undefined; details?: Record<string, unknown> | null | undefined }, step: PausedStep): string | null {
  if (answer.code === "MAINTENANCE") return answer.message ?? null;
  if (answer.code === "SPEND_CEILING" && DAILY_CEILINGS.includes(String(answer.details?.ceiling ?? ""))) return pausedTodayText(step);
  return null;
}
