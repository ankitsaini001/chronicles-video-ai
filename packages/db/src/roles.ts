// User roles (DATABASE.md §4.1; F34, founder decisions 2026-12-02). One fixed set, no per-person ticks:
//   - creator: the normal app (every new account starts here).
//   - manager: the normal app + /admin (invite list, users, suspend / reactivate / restore CREATOR accounts,
//     API costs). Can't change roles.
//   - admin:   everything a manager can + change roles (I16). The first admin comes from the ops command
//     `npm run db -- make-admin`.
// "Staff" = manager or admin. Future admin features (F35, F36) are admin-only unless the founder decides
// otherwise per feature. No database code here: client components import it as `@bytereel/db/roles`.

export const USER_ROLES = ["creator", "manager", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

/** The roles that may open /admin. */
export const STAFF_ROLES: readonly UserRole[] = ["manager", "admin"];

/** A stored value → a known role; anything unexpected (missing, misspelled) reads as "creator", never staff. */
export function toUserRole(value: unknown): UserRole {
  return value === "admin" || value === "manager" ? value : "creator";
}

/** Manager or admin: the one definition of "staff" (the API pipeline and the admin page both use it). */
export function isStaffRole(role: UserRole): boolean {
  return role === "admin" || role === "manager";
}
