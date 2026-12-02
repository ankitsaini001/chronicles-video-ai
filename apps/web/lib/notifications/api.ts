import { z } from "zod";
import { API_MESSAGES, ApiProblem } from "../api/v1";
import { pageQuery } from "../storyboard/api";

// B5 / B6 request checks (F32; API.md §14.2). No database here, so the tests run them directly.

/** B5 query: `unreadOnly` (true | false, default false), `limit` 1–50 (20), `cursor`. */
export function notificationsQuery(url: URL): { unreadOnly: boolean; limit: number; cursor: string | null } {
  const page = pageQuery(url, ["unreadOnly"]);
  const raw = url.searchParams.get("unreadOnly");
  if (raw !== null && raw !== "true" && raw !== "false") {
    throw new ApiProblem(400, "INVALID_INPUT", API_MESSAGES.INVALID_INPUT, { issues: [{ path: "unreadOnly", message: "must be true or false" }] });
  }
  return { unreadOnly: raw === "true", limit: page.limit, cursor: page.cursor };
}

const NotificationId = z.string().regex(/^[0-9a-f]{24}$/, "must be a notification id");

/** B6 body: exactly one of `ids` (1–100 notification ids) or `all: true`. */
export const MarkReadBodySchema = z
  .strictObject({
    ids: z.array(NotificationId).min(1).max(100).optional(),
    all: z.literal(true).optional(),
  })
  .refine((body) => (body.ids !== undefined) !== (body.all !== undefined), { message: "exactly one of ids or all is required", path: [] });

export type MarkReadBody = z.infer<typeof MarkReadBodySchema>;
