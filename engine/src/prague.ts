import type { Ms } from './types.ts';

// Europe/Prague calendar helpers (budget day, schedule slots, display). Pure Intl, DST-aware.
export const TIME_ZONE = 'Europe/Prague';

const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

const offsetFmt = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, timeZoneName: 'longOffset' });

interface LocalParts { year: number; month: number; day: number; hour: number; minute: number }

function localParts(ms: Ms): LocalParts {
  const p: Record<string, number> = {};
  for (const { type, value } of partsFmt.formatToParts(ms)) {
    if (type !== 'literal') p[type] = Number(value);
  }
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute };
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

// Offset of Prague local time from UTC at instant `ms`, in milliseconds ("GMT+01:00" → 3 600 000).
export function offsetMs(ms: Ms): number {
  const name = offsetFmt.formatToParts(ms).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(name);
  if (!m) throw new Error(`unexpected time zone name: ${name}`);
  if (!m[1]) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3])) * 60_000;
}

// Calendar day in Prague at instant `ms`, as "YYYY-MM-DD".
export function dayKey(ms: Ms): string {
  const p = localParts(ms);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

function parseYmd(ymd: string): { y: number; m: number; d: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) throw new Error(`invalid day key: ${ymd}`);
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new Error(`invalid day key: ${ymd}`);
  }
  return { y, m, d };
}

// UTC instant of Prague local wall time `ymd hh:mm`. Unambiguous for times outside the DST
// switch hour (02:00–03:00), which covers the 07:00 and 15:00 slots. A skipped local time
// resolves after the gap, a repeated one to its first occurrence.
export function localToUtc(ymd: string, hh: number, mm = 0): Ms {
  const { y, m, d } = parseYmd(ymd);
  if (!Number.isInteger(hh) || hh < 0 || hh > 23 || !Number.isInteger(mm) || mm < 0 || mm > 59) {
    throw new Error(`invalid local time: ${hh}:${mm}`);
  }
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  // Try both candidate offsets around the wall time; prefer the earliest one that maps back exactly.
  const offsets = [...new Set([offsetMs(wall - 86_400_000), offsetMs(wall), offsetMs(wall + 86_400_000)])];
  const candidates = offsets.map((off) => wall - off).sort((a, b) => a - b);
  for (const utc of candidates) {
    if (utc + offsetMs(utc) === wall) return utc;
  }
  // Skipped wall time (spring-forward gap): apply the pre-gap offset, which lands after the gap.
  return wall - Math.min(...offsets);
}

// UTC instant of the schedule slot at hour `hh` (minute 0) of Prague day `ymd`.
export function slotUtc(ymd: string, hh: number): Ms {
  return localToUtc(ymd, hh, 0);
}

// Day key `n` calendar days after `ymd` (n may be negative).
export function addDays(ymd: string, n: number): string {
  const { y, m, d } = parseYmd(ymd);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

// Czech display form "d. m. yyyy hh:mm" in Prague time (editor context, input headers).
export function formatLocal(ms: Ms): string {
  const p = localParts(ms);
  return `${p.day}. ${p.month}. ${p.year} ${pad(p.hour)}:${pad(p.minute)}`;
}
