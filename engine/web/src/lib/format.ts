// Dates in Europe/Prague and Czech wording. Pure functions, no dependency on the browser time zone.
import type { BuildPhase, FailReason, SectionKey } from '../../../src/types.ts';

export const TZ = 'Europe/Prague';

const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('cs-CZ', { timeZone: TZ, ...o });
const weekdayLong = fmt({ weekday: 'long' });
const dayMonthLong = fmt({ day: 'numeric', month: 'long' });
const partsFmt = fmt({ year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export function pragueParts(ms: number): { y: number; mo: number; d: number; h: number; mi: number } {
  const p = Object.fromEntries(partsFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute) };
}

const pad = (n: number) => String(n).padStart(2, '0');
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "17. 11. 2026 07:00" */
export function formatDateTime(ms: number): string {
  const p = pragueParts(ms);
  return `${p.d}. ${p.mo}. ${p.y} ${pad(p.h)}:${pad(p.mi)}`;
}
/** "07:00" */
export function formatTime(ms: number): string {
  const p = pragueParts(ms);
  return `${pad(p.h)}:${pad(p.mi)}`;
}
/** "17. 11. 07:00" (no year) */
export function formatShort(ms: number): string {
  const p = pragueParts(ms);
  return `${p.d}. ${p.mo}. ${pad(p.h)}:${pad(p.mi)}`;
}
/** H1 of an edition, as in K3/4: "Úterý 17. listopadu · ranní vydání". */
export function editionHeadline(ms: number, label: string): string {
  // No-break space before the dot: a wrapped headline never starts its second line with the separator.
  return `${cap(weekdayLong.format(new Date(ms)))} ${dayMonthLong.format(new Date(ms))}\u00a0· ${label} vydání`;
}

/** Czech plural: 1 zpráva, 2–4 zprávy, 0 / 5+ zpráv. */
export function plural(n: number, one: string, few: string, many: string): string {
  const w = n === 1 ? one : n >= 2 && n <= 4 ? few : many;
  return `${n.toLocaleString('cs-CZ')} ${w}`;
}

/** Prague wall-clock time → UTC ms (for the bootstrap boundary form). Exact also around DST changes. */
export function pragueLocalToUtc(y: number, mo: number, d: number, h: number, mi: number): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let t = wall;
  for (let i = 0; i < 3; i++) {
    const p = pragueParts(t);
    const diff = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - wall;
    if (diff === 0) break;
    t -= diff;
  }
  return t;
}
/** UTC ms → value for <input type="datetime-local"> in Prague time. */
export function toPragueInput(ms: number): string {
  const p = pragueParts(ms);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}
export function fromPragueInput(v: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(v);
  return m ? pragueLocalToUtc(+m[1], +m[2], +m[3], +m[4], +m[5]) : null;
}

export const SECTION_TITLES: Record<SectionKey, string> = {
  stalo_se: 'Co se stalo a měl bych o tom vědět?',
  potrebuje: 'Co ode mě někdo potřebuje?',
  zajimave: 'Co by mě mohlo zajímat?',
  dalsi: 'Co dalšího přišlo?',
};
export const SECTION_ORDER: SectionKey[] = ['stalo_se', 'potrebuje', 'zajimave', 'dalsi'];

export const PHASES: Array<{ key: BuildPhase; label: string }> = [
  { key: 'sync', label: 'Synchronizace' }, { key: 'snapshot', label: 'Uzávěrka' },
  { key: 'preprocess', label: 'Předzpracování' }, { key: 'freeze', label: 'Příprava podkladů' },
  { key: 'editor', label: 'Redakce' }, { key: 'validate', label: 'Kontrola' }, { key: 'assemble', label: 'Sazba' },
  { key: 'publish', label: 'Vydání' },
];
export const phaseLabel = (p: BuildPhase): string => PHASES.find((x) => x.key === p)?.label ?? 'Hotovo';

export const FAIL_REASONS: Record<FailReason, string> = {
  timeout: 'redakce nestihla limit 600 s',
  editor_error: 'chyba redakčního modelu',
  truncated: 'výstup redaktora byl useknutý',
  invalid_output: 'výstup redaktora neprošel kontrolou',
  input_too_large: 'podklady jsou příliš velké pro jednu redakci',
  budget_exhausted: 'vyčerpaný denní rozpočet',
  policy_denied: 'podmínky poskytovatele modelu nejsou splněné',
  interrupted: 'přerušeno restartem',
  integrity_error: 'chyba integrity dat',
  internal: 'vnitřní chyba',
};

export const usd = (v: number): string =>
  v.toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' USD';
