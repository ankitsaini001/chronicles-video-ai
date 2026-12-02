import { getDb, readDbConfig, readSettingsOrDefaults } from "@bytereel/db";
import type { Metadata } from "next";
import { ForgotPasswordForm, type ResetEmailOff } from "@/components/auth/ForgotPasswordForm";
import { redirectIfSignedIn } from "@/lib/auth/session";
import { readEmailConfig } from "@/lib/email/config";
import { SITE } from "@/lib/site";

// Forgot password (F35; docs/API.md A7). The Log in card with an email field → "Check your inbox". When
// password reset by email isn't switched on (no RESEND_API_KEY and no local outbox), or an admin switched it
// off (Admin → Settings, daily limit 0), the card says so straight away with the contact address. Neither
// depends on an email. Already signed in → My videos (like Log in).

export const metadata: Metadata = {
  title: "Forgot password",
  description: `Get a link to set a new ${SITE.name} password.`,
};

async function resetEmailOff(): Promise<ResetEmailOff> {
  if (readEmailConfig(process.env).config.mode === "off") return "not_configured";
  const settings = readDbConfig(process.env);
  if (!settings.ok) return null;
  return (await readSettingsOrDefaults(getDb(settings.config))).emails.resetPerDayApp <= 0 ? "switched_off" : null;
}

export default async function ForgotPasswordPage() {
  await redirectIfSignedIn();
  return <ForgotPasswordForm off={await resetEmailOff()} />;
}
