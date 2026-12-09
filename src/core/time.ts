/**
 * Clash API timestamps look like "20261202T232320.000Z". Convert to ISO-8601
 * ("2026-12-02T23:23:20.000Z"). Already-ISO strings pass through. Returns undefined if unparseable.
 */
export function parseCocTime(input: string | null | undefined): string | undefined {
  if (!input) return undefined;
  const s = String(input).trim();
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3}))?Z$/.exec(s);
  if (m) {
    const [, y, mo, d, h, mi, se, ms = '0'] = m;
    const iso = `${y}-${mo}-${d}T${h}:${mi}:${se}.${ms.padEnd(3, '0')}Z`;
    return Number.isNaN(Date.parse(iso)) ? undefined : iso;
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

/** Milliseconds since epoch for an ISO string, or NaN. */
export function toMs(iso: string | undefined): number {
  return iso ? Date.parse(iso) : Number.NaN;
}
