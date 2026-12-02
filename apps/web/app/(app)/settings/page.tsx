import { effectiveConnectionStatus, getDb, getInstagramConnection, readDbConfig } from "@bytereel/db";
import type { Metadata } from "next";
import { DefaultsForm } from "@/components/settings/DefaultsForm";
import { DeleteAccount } from "@/components/settings/DeleteAccount";
import { InstagramSettingsCard, type SettingsConnection } from "@/components/settings/InstagramSettingsCard";
import { PasswordForm } from "@/components/settings/PasswordForm";
import { UsageCard } from "@/components/settings/UsageCard";
import { getUsage } from "@/lib/account/me";
import { requireUser } from "@/lib/auth/session";
import { instagramNotice } from "@/lib/instagram/messages";
import { availableSamples } from "@/lib/voices";

// Settings (F33; Stitch "Settings (Corrected)", docs/design/stitch/settings.html; ARCHITECTURE §11
// `/settings`). Five cards: Instagram (connect / reconnect / disconnect, G1–G4), Your defaults (B2; the
// ① Idea screen starts with them), Today's usage (B1's counts), Password (A5) and Delete account (B3,
// with its dialog). The page reads everything on the server on each load.

export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // The layout checks too, but layouts don't re-run on every navigation (see app/(app)/layout.tsx).
  const user = await requireUser();
  const settings = readDbConfig(process.env);
  if (!settings.ok) throw new Error(settings.problems.join(" "));
  const now = new Date();
  const [usage, doc] = await Promise.all([getUsage(user, now), getInstagramConnection(getDb(settings.config), user.id)]);
  const status = doc ? effectiveConnectionStatus(doc, now) : null;
  const connection: SettingsConnection | null =
    doc && status && status !== "revoked" ? { username: doc.username, profilePictureUrl: doc.profilePictureUrl, accountType: doc.accountType, status } : null;
  const notice = instagramNotice(await searchParams);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col">
      <h1 className="mb-8 font-display text-3xl font-extrabold tracking-tight text-text md:text-4xl">Settings</h1>
      <div className="flex flex-col gap-6">
        <InstagramSettingsCard connection={connection} notice={notice} />
        <DefaultsForm name={user.name} defaultLanguage={user.defaultLanguage} defaultVoiceGender={user.defaultVoiceGender} samplePresets={[...availableSamples()]} />
        <UsageCard usage={usage} />
        <PasswordForm />
        <DeleteAccount />
      </div>
    </div>
  );
}
