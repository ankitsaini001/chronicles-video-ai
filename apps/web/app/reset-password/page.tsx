import { getDb, isResetTokenLive, readDbConfig } from "@bytereel/db";
import type { Metadata } from "next";
import { cache } from "react";
import { ResetPasswordForm } from "@/components/auth/ResetPasswordForm";
import { SITE } from "@/lib/site";

// Set a new password (F35; docs/API.md §3.5, A6). Opened from the reset email or the admin's link:
// /reset-password?token=… The link is checked when the page loads (read only: opening it, or an email app
// previewing it, never uses it up); an unknown, used or expired link shows "This reset link is invalid or has
// expired." with "Send a new link". Not redirected when signed in (the link is for whoever has it).
// Token hygiene: no Referer is ever sent from this page (`referrer: no-referrer`; the form's request too), the
// page loads nothing from other sites, and it is never indexed. The token itself is never logged by our code.
// The tab title names the card shown on load (QA 2026-12-03: an invalid link said "Set a new password"); the
// form updates it after a submit. `cache` makes the metadata and the page share one database read.

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const isLive = cache(async (token: string | null): Promise<boolean> => {
  if (!token) return false;
  const settings = readDbConfig(process.env);
  // The start-up check has already printed what to fix; without a database no link can work.
  if (!settings.ok) return false;
  return isResetTokenLive(getDb(settings.config), token);
});

async function tokenFrom(searchParams: SearchParams): Promise<string | null> {
  const raw = (await searchParams).token;
  return typeof raw === "string" ? raw : null;
}

export async function generateMetadata({ searchParams }: { searchParams: SearchParams }): Promise<Metadata> {
  const live = await isLive(await tokenFrom(searchParams));
  return {
    title: live ? "Set a new password" : "Reset link not valid",
    description: `Choose a new password for your ${SITE.name} account.`,
    referrer: "no-referrer",
    robots: { index: false, follow: false },
  };
}

export default async function ResetPasswordPage({ searchParams }: { searchParams: SearchParams }) {
  const token = await tokenFrom(searchParams);
  const live = await isLive(token);
  return <ResetPasswordForm token={live ? token : null} />;
}
