/** Display formatting for the dashboard. Every helper returns DASH for missing / non-finite input. */

export const DASH = '—';
const MINUS = '−';

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** 0.523 → "52%"; `digits` decimals. */
export function pct(ratio: number | null | undefined, digits = 0): string {
  return isNum(ratio) ? `${(ratio * 100).toFixed(digits)}%` : DASH;
}

/** Probability with honest extremes: "<1%", ">99%", exact 0% / 100% only when exactly 0 / 1. */
export function chance(p: number | null | undefined): string {
  if (!isNum(p)) return DASH;
  if (p <= 0) return '0%';
  if (p >= 1) return '100%';
  if (p < 0.005) return '<1%';
  if (p > 0.995) return '>99%';
  return `${Math.round(p * 100)}%`;
}

/** Fixed decimals with a typographic minus. */
export function fixed(n: number | null | undefined, digits = 1): string {
  if (!isNum(n)) return DASH;
  const text = n.toFixed(digits);
  if (Number(text) === 0) return (0).toFixed(digits);
  return text.startsWith('-') ? `${MINUS}${text.slice(1)}` : text;
}

/** Always-signed: "+1.3", "−0.4", "0.0". */
export function signed(n: number | null | undefined, digits = 1): string {
  if (!isNum(n)) return DASH;
  const text = fixed(n, digits);
  return n > 0 && Number(n.toFixed(digits)) !== 0 ? `+${text}` : text;
}

/** A difference of two probabilities in percentage points: 0.17 → "+17 pts", −0.01 → "−1 pt". */
export function points(d: number | null | undefined): string {
  if (!isNum(d)) return DASH;
  const v = Math.round(d * 100);
  if (v === 0) return '0 pts';
  return `${v > 0 ? '+' : MINUS}${Math.abs(v)} ${Math.abs(v) === 1 ? 'pt' : 'pts'}`;
}

/** Integer with thousands separators. */
export function int(n: number | null | undefined): string {
  return isNum(n) ? Math.round(n).toLocaleString('en-US') : DASH;
}

/** "3★", "2.5★". */
export function starCount(n: number | null | undefined, digits = 0): string {
  return isNum(n) ? `${n.toFixed(digits)}★` : DASH;
}

/** "★★☆". */
export function starGlyphs(n: number, max = 3): string {
  const filled = isNum(n) ? Math.min(max, Math.max(0, Math.round(n))) : 0;
  return '★'.repeat(filled) + '☆'.repeat(Math.max(0, max - filled));
}

export const thLabel = (th: number | null | undefined): string => (isNum(th) && th > 0 ? `TH${th}` : DASH);
export const rankLabel = (rank: number | null | undefined): string => (isNum(rank) ? `#${rank}` : DASH);

/** 1 → "1st", 2 → "2nd", 11 → "11th". */
export function ordinal(n: number): string {
  const mod100 = Math.abs(n) % 100;
  const suffix = mod100 >= 11 && mod100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][Math.abs(n) % 10] ?? 'th');
  return `${n}${suffix}`;
}

/** "2 attacks", "1 attack". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "A", "A or B", "A, B or C". */
export function orList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

/** Seconds → "2:22". */
export function duration(seconds: number | null | undefined): string {
  if (!isNum(seconds) || seconds <= 0) return DASH;
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Relative time between `iso` and `now` (ms): "just now", "5 min ago", "in 3 h", "2 days ago". */
export function relTime(iso: string | undefined, now: number): string {
  if (!iso) return DASH;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return DASH;
  const diff = t - now;
  const abs = Math.abs(diff);
  const future = diff > 0;
  const fmt = (v: number, unit: string) => (future ? `in ${v} ${unit}` : `${v} ${unit} ago`);
  if (abs < 45_000) return 'just now';
  if (abs < 3_600_000) return fmt(Math.max(1, Math.round(abs / 60_000)), 'min');
  if (abs < 48 * 3_600_000) {
    const h = abs / 3_600_000;
    return fmt(h < 10 ? Math.round(h * 10) / 10 : Math.round(h), 'h');
  }
  const d = Math.round(abs / 86_400_000);
  return fmt(d, d === 1 ? 'day' : 'days');
}

const DATE_TIME = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
});
const DATE_ONLY = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const DAY_TIME = new Intl.DateTimeFormat('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

/** Local weekday + time for deadlines within the week, e.g. "Tue, 7:30 PM EST". */
export function dayTime(iso: string | undefined): string {
  if (!iso) return DASH;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? DAY_TIME.format(t) : DASH;
}

/** Local date + time, e.g. "Dec 8, 2026, 5:45 PM EST". */
export function dateTime(iso: string | undefined): string {
  if (!iso) return DASH;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? DATE_TIME.format(t) : DASH;
}

/** Local date, e.g. "Dec 8, 2026". */
export function dateOnly(iso: string | undefined): string {
  if (!iso) return DASH;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? DATE_ONLY.format(t) : DASH;
}

/** Tag without the leading '#', for URLs. */
export const tagPath = (tag: string): string => tag.replace(/^#/, '');

/** Same rule as scripts/build-snapshot.ts: anything outside [0-9A-Za-z_-] becomes '_'. */
export const fileSafe = (id: string): string => id.replace(/[^0-9A-Za-z_-]/g, '_');

/** Clamp to [lo, hi]. */
export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Up to two initials for a monogram ("Reddit Alpha" → "RA"). */
export function initials(name: string): string {
  const words = name
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const letters = words.length >= 2 ? [words[0]![0], words[1]![0]] : [...(words[0] ?? '?')].slice(0, 2);
  return letters.join('').toUpperCase();
}
