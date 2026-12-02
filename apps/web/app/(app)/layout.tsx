import type { ReactNode } from "react";
import { AppShell } from "@/components/app/AppShell";
import { requireUser } from "@/lib/auth/session";

// Every signed-in page lives in this (app) folder (a "route group": the name in brackets is not
// part of the address, so /dashboard stays /dashboard). They all get the app top bar (AppShell, shared
// with the F34 admin page in the (admin) group).
//
// Signed out (or a not-active account) → /login. Layouts don't re-run when you move between pages
// inside the app, so EVERY page in this folder must also call requireUser() itself (Next.js docs:
// "Layouts and auth checks"). Both reads share one database lookup per request (React cache).

export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await requireUser();
  return <AppShell user={user}>{children}</AppShell>;
}
