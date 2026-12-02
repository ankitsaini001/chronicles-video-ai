import type { ReactNode } from "react";
import { AppShell } from "@/components/app/AppShell";
import { requireStaffOrNotFound } from "@/lib/auth/session";

// F34: the /admin page has its own route group, so a creator (or a signed-out visitor) gets the normal
// "Page not found" instead of the (app) group's redirect to /login: nobody learns the page exists
// (founder decision 2). Staff (managers and admins) get the same shell as every signed-in page. The page
// checks again (layouts don't re-run on navigation).

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const user = await requireStaffOrNotFound();
  return (
    <AppShell user={user} wide>
      {children}
    </AppShell>
  );
}
