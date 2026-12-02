import type { Metadata } from "next";
import Link from "next/link";
import { AuthShell } from "@/components/auth/AuthShell";
import { LoginForm } from "@/components/auth/LoginForm";
import { redirectIfSignedIn } from "@/lib/auth/session";
import { SITE } from "@/lib/site";

// Log in (F09, Stitch "Log in", docs/design/stitch/login.html; docs/API.md A2).
// Already signed in → My videos. F35: "Forgot your password?" opens /forgot-password (reset by email; always shown).
// F33: after "Delete my account" the Settings page comes here with ?closed=1, and a short note says the
// account is closed and how to undo it within the 30 days.

export const metadata: Metadata = {
  title: "Log in",
  description: `Log in to ${SITE.name}.`,
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await redirectIfSignedIn();
  const closed = (await searchParams).closed === "1";
  return (
    <AuthShell
      title="Welcome back"
      subtitle="Log in to keep creating."
      below={
        <p>
          New here?{" "}
          <Link href="/signup" className="ml-1 font-medium text-amber hover:text-gold-cream hover:underline">
            Create an account
          </Link>
        </p>
      }
    >
      {closed && (
        <div role="status" data-testid="account-closed" className="mb-5 rounded-2xl border border-line bg-surface-2 px-4 py-3 text-sm leading-relaxed text-text">
          <strong className="font-bold">Your account is closed.</strong> You&apos;re signed out everywhere. Everything is erased after 30 days.
          Changed your mind?{" "}
          <Link href="/contact" className="font-medium text-amber underline-offset-2 hover:underline">
            Contact the {SITE.name} team
          </Link>{" "}
          within those 30 days.
        </div>
      )}
      <LoginForm />
      <p className="mt-5 text-center text-[13px] text-muted">
        <Link href="/forgot-password" data-testid="forgot-link" className="font-medium text-amber transition-colors hover:text-gold-cream hover:underline">
          Forgot your password?
        </Link>
      </p>
    </AuthShell>
  );
}
