import type { Metadata } from "next";
import { ForgotPasswordForm } from "@/components/auth/ForgotPasswordForm";
import { redirectIfSignedIn } from "@/lib/auth/session";
import { readEmailConfig } from "@/lib/email/config";
import { SITE } from "@/lib/site";

// Forgot password (F35; docs/API.md A7). The Log in card with an email field → "Check your inbox". When
// password reset by email isn't switched on (no RESEND_API_KEY and no local outbox), the card says so straight
// away with the contact address. Already signed in → My videos (like Log in).

export const metadata: Metadata = {
  title: "Forgot password",
  description: `Get a link to set a new ${SITE.name} password.`,
};

export default async function ForgotPasswordPage() {
  await redirectIfSignedIn();
  return <ForgotPasswordForm emailOn={readEmailConfig(process.env).config.mode !== "off"} />;
}
