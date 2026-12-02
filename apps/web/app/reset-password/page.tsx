import { getDb, isResetTokenLive, readDbConfig } from "@bytereel/db";
import type { Metadata } from "next";
import { ResetPasswordForm } from "@/components/auth/ResetPasswordForm";
import { SITE } from "@/lib/site";

// Set a new password (F35; docs/API.md §3.5, A6). Opened from the reset email or the admin's link:
// /reset-password?token=… The link is checked when the page loads (read only: opening it, or an email app
// previewing it, never uses it up); an unknown, used or expired link shows "This reset link is invalid or has
// expired." with "Send a new link". Not redirected when signed in (the link is for whoever has it).
// Token hygiene: no Referer is ever sent from this page (`referrer: no-referrer`; the form's request too), the
// page loads nothing from other sites, and it is never indexed. The token itself is never logged by our code.

export const metadata: Metadata = {
  title: "Set a new password",
  description: `Choose a new password for your ${SITE.name} account.`,
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : null;
  let live = false;
  if (token) {
    const settings = readDbConfig(process.env);
    // The start-up check has already printed what to fix; without a database no link can work.
    if (settings.ok) live = await isResetTokenLive(getDb(settings.config), token);
  }
  return <ResetPasswordForm token={live ? token : null} />;
}
