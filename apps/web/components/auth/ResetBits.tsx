import { Icon } from "@/components/ui";
import { SITE } from "@/lib/site";

// Small pieces shared by the F35 Forgot password and Set a new password cards (Stitch "ByteReel — Reset
// password"): the state icons above the heading and a message whose contact address is a mailto link.

/** Gold envelope ("Check your inbox"). */
export function EnvelopeIcon() {
  return (
    <svg aria-hidden="true" className="size-12 text-amber" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" viewBox="0 0 48 48">
      <rect height="28" rx="4" width="38" x="5" y="10" />
      <path d="M5 14l19 14 19-14" />
    </svg>
  );
}

/** Amber warning (link invalid, reset by email not switched on). */
export function WarningIcon() {
  return <Icon name="warning" className="size-12 text-amber" />;
}

/** Green check ("Password updated"). */
export function DoneIcon() {
  return <Icon name="check" className="size-12 text-success" />;
}

/** The text with SITE.contactEmail turned into a mailto link (the message itself names the address). */
export function WithContactLink({ text }: { text: string }) {
  const at = text.indexOf(SITE.contactEmail);
  if (at === -1) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <a href={`mailto:${SITE.contactEmail}`} className="font-medium break-all text-amber underline-offset-2 hover:underline">
        {SITE.contactEmail}
      </a>
      {text.slice(at + SITE.contactEmail.length)}
    </>
  );
}
