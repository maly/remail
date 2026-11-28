// Only http(s) links restored by the server become clickable. Anything else (javascript:, data:, mailto:, relative,
// user:pass@, control characters) is rendered as plain text. The server already filters (doc §10.5); this is the
// client-side second line of defence.
export function safeHref(href: unknown): string | null {
  if (typeof href !== 'string' || href.length > 8192) return null;
  // Control characters or whitespace anywhere in the URL: not a link.
  if (/[\u0000- \u007f-\u009f]/.test(href)) return null;
  let u: URL;
  try { u = new URL(href); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  return u.href;
}

/** Gmail deep links come from the server; accept only https://mail.google.com/. */
export function safeGmailHref(href: unknown): string | null {
  const h = safeHref(href);
  return h && h.startsWith('https://mail.google.com/') ? h : null;
}

export const LINK_REL = 'noopener noreferrer nofollow';
