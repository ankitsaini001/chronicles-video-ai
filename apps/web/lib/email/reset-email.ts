import { SITE } from "../site";

// The password-reset email (F35; Stitch "ByteReel — Reset password", the email frame). A plain-text part and
// a simple HTML part with inline styles only (email apps ignore style sheets): a dark header with the product
// name, "Reset your password", a gold Reset password button, the link written out too, and the one-time /
// 1 hour note. Nothing else about the person (no name, no email address), no images, no tracking.

export const RESET_EMAIL_SUBJECT = `Reset your ${SITE.name} password`;
export const RESET_EMAIL_NOTE = "Works once, for 1 hour. If you didn't ask for this, ignore this email.";

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function passwordResetEmail(url: string): { subject: string; text: string; html: string } {
  const text = [
    "Reset your password",
    "",
    `Someone asked to reset the password of your ${SITE.name} account. Open this link to choose a new password:`,
    "",
    url,
    "",
    RESET_EMAIL_NOTE,
    "",
    `— ${SITE.name}`,
  ].join("\n");

  const link = escapeHtml(url);
  const name = escapeHtml(SITE.name);
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(RESET_EMAIL_SUBJECT)}</title></head>
<body style="margin:0;padding:0;background:#f4efe8;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4efe8;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
<tr><td style="background:#15100b;padding:20px 28px;color:#f7efe6;font-size:20px;font-weight:bold;letter-spacing:0.2px;">${name}</td></tr>
<tr><td style="padding:28px 28px 8px 28px;color:#1a1005;">
<h1 style="margin:0 0 12px 0;font-size:24px;line-height:1.3;color:#1a1005;">Reset your password</h1>
<p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#3d3326;">Someone asked to reset the password of your ${name} account. Use the button to choose a new password.</p>
<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:999px;background:#f5a524;">
<a href="${link}" rel="noreferrer" style="display:inline-block;padding:14px 28px;font-size:16px;font-weight:bold;color:#1a1005;text-decoration:none;border-radius:999px;">Reset password</a>
</td></tr></table>
<p style="margin:24px 0 6px 0;font-size:13px;line-height:1.5;color:#5c5040;">Or copy this link into your browser:</p>
<p style="margin:0 0 24px 0;font-size:13px;line-height:1.5;word-break:break-all;"><a href="${link}" rel="noreferrer" style="color:#8a5a00;">${link}</a></p>
<p style="margin:0 0 24px 0;font-size:13px;line-height:1.5;color:#5c5040;">${escapeHtml(RESET_EMAIL_NOTE)}</p>
</td></tr>
<tr><td style="padding:16px 28px 24px 28px;border-top:1px solid #eee3d3;font-size:12px;color:#8a7d6b;">${name}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
  return { subject: RESET_EMAIL_SUBJECT, text, html };
}
