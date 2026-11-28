// Provenance: spike/t11-fresh/scripts/prepare.mjs sha256 5f4d797e770bae17f2ecb503c841f9ebd36b6fb5424b5805df20f8e5ee448cb7
//             (CODE_TOKEN, AUTH_TOKEN, KEYWORD_CODE, redactSecrets)
//             spike/t15/scripts/prepare-input.mjs sha256 fb7e0fdcf6bfe223c007fd93b5bd21ebbc262288fb9cfce9a64c1e9d17ff782c
//             (PICKUP_RE, redactPickup)
//             spike/t20/scripts/corpus-t20.mjs sha256 6b4bca858259093a8db5051e18cf333a948c73c4a87e6789b9660cf3023a67ea
//             (LETTER_CODE, redactLetterCodes, PICKUP_CONTEXT, PICKUP_EXTRA, CODE_LINE, propagation, DANGLING_SCHEME)
//             spike/t18/scripts/input-t18.mjs sha256 338d112a48ce9e4c5c75c8b840dcc78f1545801360c8e10d436a8daa338f40a8
//             (protect/unprotect, redactProtected)
// changes: TypeScript; regular expressions unchanged. The T20 per-message sequence is one function (redactField +
//          propagateSecrets); redactPickup runs per field before normalization instead of over the rendered message
//          (same regex, never crosses a line). The private-use digit range is written as escapes. New: AUTH_SUBJECT
//          (local fallback for isAuth when Jev has no result, architecture §8.1). New: KEYWORD_CODE_EXTRA (review O8),
//          applied after the unchanged T11 KEYWORD_CODE.

export const CODE_TOKEN = '[KÓD]';

// T11: every 4–12 char token of digits/uppercase/dashes with a digit (auth messages only), except years 19xx/20xx.
const AUTH_TOKEN = /(?<![\p{L}\p{N}])(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,11}(?![\p{L}\p{N}])/gu;
// T11: a code following an explicit authentication keyword (all messages).
const KEYWORD_CODE = /((?:ověřovací|verifikační|jednorázov\p{L}*|přihlašovací|bezpečnostní|potvrzovací)\s+kód|verification code|security code|one-time (?:code|password)|login code|passcode|OTP|PIN|heslo|password)([^\n]{0,25}?)(?<![\p{L}\p{N}])((?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{4,12})(?![\p{L}\p{N}])/giu;

// Engine extension (review O8, not in T11): bare phrases that announce a code without one of the T11 keywords —
// "your code", "váš/tvůj kód", "code is", "kód je/zní", "confirmation/authentication/access/activation/2FA/SMS code",
// "SMS/aktivační/autentizační/autorizační kód". A bare "kód"/"code" (product, promo, order codes) does not trigger.
// Same code shape as KEYWORD_CODE (4–12 chars with a digit, same line, ≤ 25 chars after the phrase).
const KEYWORD_CODE_EXTRA = /(?<![\p{L}\p{N}])((?:váš|tvůj|your|the)\s+(?:kód|code)|(?:kód|code)\s+(?:je|zní|is)|(?:confirmation|authentication|access|activation|2fa|sms)\s+code|(?:sms|aktivační|autentizační|autorizační)\s+kód)(?![\p{L}\p{N}])([^\n]{0,25}?)(?<![\p{L}\p{N}])((?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{4,12})(?![\p{L}\p{N}])/giu;

export function redactSecrets(text: string, isAuth: boolean): { text: string; secrets: string[] } {
  const secrets: string[] = [];
  let out = String(text ?? '').replace(KEYWORD_CODE, (_all, kw: string, mid: string, code: string) => { secrets.push(code); return `${kw}${mid}${CODE_TOKEN}`; });
  out = out.replace(KEYWORD_CODE_EXTRA, (_all, kw: string, mid: string, code: string) => { secrets.push(code); return `${kw}${mid}${CODE_TOKEN}`; });
  if (isAuth) out = out.replace(AUTH_TOKEN, (code) => { if (/^(19|20)\d{2}$/.test(code)) return code; secrets.push(code); return CODE_TOKEN; });
  return { text: out, secrets };
}

// T20: letter-only verification codes after an explicit keyword.
const LETTER_CODE = /((?:ověřovací|verifikační|jednorázov\p{L}*|přihlašovací|bezpečnostní|potvrzovací)\s+kód|verification code|security code|one-time code|login code|sign-?in code)([^\n]{0,25}?)(?<![\p{L}\p{N}])([A-Za-z]{5,12})(?![\p{L}\p{N}])/giu;
export function redactLetterCodes(text: string): { text: string; secrets: string[] } {
  const secrets: string[] = [];
  const out = String(text ?? '').replace(LETTER_CODE, (all, kw: string, mid: string, code: string) => {
    if (code !== code.toUpperCase() || /^(KÓD|CODE|BELOW|ABOVE|EMAIL)$/.test(code)) return all;
    secrets.push(code); return `${kw}${mid}${CODE_TOKEN}`;
  });
  return { text: out, secrets };
}

// T15: pickup codes ("kód pro vyzvednutí 123456").
export const PICKUP_RE = /((?:kód|PIN)\s+(?:pro|k)\s+vyzvednutí|vyzvedávací\s+kód)([^\n]*?)(?<![\d.,:/-])(\d{4,10})(?![\d.,:/-])/giu;
export function redactPickup(text: string): { text: string; codes: string[] } {
  const codes: string[] = [];
  const out = text.replace(PICKUP_RE, (_all, label: string, mid: string, code: string) => { codes.push(code); return `${label}${mid}${CODE_TOKEN}`; });
  return { text: out, codes };
}

// T20: malformed scheme glued to a substituted URL ("hhttps://[URL5]").
export const DANGLING_SCHEME = /(?<![\p{L}\p{N}])[a-z][a-z0-9+.-]*:\/\/(?=\[URL\d+\])/giu;
export const PICKUP_CONTEXT = /vyzved|výdejní|parcel ?box|alzabox|z-box|balíkovna/iu;
const PICKUP_EXTRA = /((?:^[ \t]*|zadejte\s+(?:váš\s+|svůj\s+)?)(?:kód|PIN)\s*:?\s*)(\d{4,10})(?![\d.,:/-])/gimu;
const CODE_LINE = /^([ \t]*)([A-Z0-9][A-Z0-9-]{3,11})([ \t]*)$/gmu;
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (s: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])` + escRe(s) + String.raw`(?![\p{L}\p{N}])`, 'gu');

// T18: during redaction every [URLn] becomes private-use digits (no letters/digits), so "URL12" is never a code.
const PUA_DIGIT = (d: string) => String.fromCharCode(0xE010 + Number(d));
const protect = (t: string) => t.replace(/\[URL(\d+)\]/g, (_all, n: string) => [...n].map(PUA_DIGIT).join(''));
const unprotect = (t: string) => t.replace(/[\u{E010}-\u{E019}]+/gu, (s) => `[URL${[...s].map((c) => c.charCodeAt(0) - 0xE010).join('')}]`);
export function redactProtected<R extends { text: string }>(text: string, fn: (t: string) => R): R {
  const r = fn(protect(text));
  return { ...r, text: unprotect(r.text) };
}

// Local fallback for isAuth while Jev has no result (architecture §8.1). Word-start anchored so that "shopping" or
// "spinning" do not turn a newsletter into an authentication message (which would redact every number with a digit);
// the short English words also need a word end.
const AUTH_SUBJECT = /(?<![\p{L}\p{N}])(?:ověř|verif|kód|přihlá|sign.?in|log.?in|hesl|password|registrac|aktivac|(?:otp|pin|code)(?![\p{L}\p{N}]))/iu;
export const isAuthSubject = (subject: string): boolean => AUTH_SUBJECT.test(String(subject ?? ''));

export interface FieldRedaction { text: string; secrets: string[] }

// All T11/T15/T18/T20 rules on one field (subject or body) after URL substitution; placeholders are protected.
// `pickupContext` is decided over the whole message (subject + body), as in T20.
export function redactField(text: string, o: { isAuth: boolean; pickupContext: boolean }): FieldRedaction {
  const secrets: string[] = [];
  const out = redactProtected(text, (t) => redactSecrets(t, o.isAuth));
  secrets.push(...out.secrets);
  const lc = redactProtected(out.text, (t) => redactLetterCodes(t));
  secrets.push(...lc.secrets);
  let s = lc.text;
  if (o.pickupContext) s = s.replace(PICKUP_EXTRA, (_all, label: string, code: string) => { secrets.push(code); return `${label}${CODE_TOKEN}`; });
  if (o.isAuth) s = s.replace(CODE_LINE, (all, a: string, code: string, b: string) => { if (/^(19|20)\d{2}$/.test(code)) return all; secrets.push(code); return `${a}${CODE_TOKEN}${b}`; });
  const pk = redactProtected(s, (t) => { const r = redactPickup(t); return { text: r.text, secrets: r.codes }; });
  secrets.push(...pk.secrets);
  return { text: pk.text, secrets };
}

// T20 propagation: every secret of ≥ 4 characters found anywhere in the message is removed from every field.
export function propagateSecrets(text: string, secrets: string[]): string {
  return [...new Set(secrets)].filter((sec) => sec.length >= 4)
    .reduce((acc, sec) => redactProtected(acc, (t) => ({ text: t.replace(wordRe(sec), () => CODE_TOKEN) })).text, text);
}
