/**
 * Season labels. Season ids come from the data source ("2025-12", "2026-06-16") and are NOT sortable
 * as strings; chronological order is `index` (0 = oldest). Labels are built from the id's year/month
 * (falling back to startTime in UTC); two seasons in the same month get the start day as well.
 */
import type { SeasonSummary } from '../../../core/analytics/types';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface SeasonLabel {
  /** "Dec 2026" (or "16 Jun 2026" when the month is ambiguous). */
  long: string;
  /** "Dec ’26" (or "16 Jun ’26"). */
  short: string;
  /** "Dec 2026 · Champion League III". */
  withLeague: string;
}

type SeasonLike = Pick<SeasonSummary, 'id' | 'startTime'> & { league?: { name: string } };

interface YMD {
  y: number;
  m: number;
  d?: number;
}

function ymdOf(s: Pick<SeasonSummary, 'id' | 'startTime'>): YMD | undefined {
  const start = s.startTime ? new Date(s.startTime) : undefined;
  const startDay = start && !Number.isNaN(start.getTime()) ? start.getUTCDate() : undefined;
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(s.id);
  if (m) {
    const month = Number(m[2]);
    if (month >= 1 && month <= 12) return { y: Number(m[1]), m: month, d: m[3] ? Number(m[3]) : startDay };
  }
  if (start && startDay !== undefined) return { y: start.getUTCFullYear(), m: start.getUTCMonth() + 1, d: startDay };
  return undefined;
}

/** Labels for every season; ambiguous months get the start day. */
export function buildSeasonLabels(seasons: readonly SeasonLike[]): Map<string, SeasonLabel> {
  const ymds = seasons.map((s) => ymdOf(s));
  const monthKey = (x: YMD | undefined) => (x ? `${x.y}-${x.m}` : '');
  const counts = new Map<string, number>();
  for (const x of ymds) if (x) counts.set(monthKey(x), (counts.get(monthKey(x)) ?? 0) + 1);

  const out = new Map<string, SeasonLabel>();
  seasons.forEach((s, i) => {
    const x = ymds[i];
    let long = s.id;
    let short = s.id;
    if (x) {
      const mon = MONTHS[x.m - 1]!;
      const dup = (counts.get(monthKey(x)) ?? 0) > 1 && x.d !== undefined;
      const day = dup ? `${x.d} ` : '';
      long = `${day}${mon} ${x.y}`;
      short = `${day}${mon} ’${String(x.y).slice(-2)}`;
    }
    out.set(s.id, { long, short, withLeague: s.league?.name ? `${long} · ${s.league.name}` : long });
  });
  return out;
}

/** Label lookup with a raw-id fallback for unknown seasons. */
export function labelFor(labels: Map<string, SeasonLabel>, id: string): SeasonLabel {
  return labels.get(id) ?? { long: id, short: id, withLeague: id };
}

/** Newest first (by chronological index). */
export function newestFirst<T extends { index: number }>(seasons: readonly T[]): T[] {
  return [...seasons].sort((a, b) => b.index - a.index);
}

/** The season the Wars page shows when none (or an unknown one) is asked for: the current one, else the newest. */
export function defaultSeasonId(snap: { current?: { season: string }; seasons: readonly { id: string; index: number }[] }): string | undefined {
  return snap.current?.season ?? newestFirst(snap.seasons)[0]?.id;
}

export type LeagueMove = 'up' | 'down' | 'same' | 'pending';

/** League movement after each season, read from the next season's league (last season: pending). */
export function leagueMoves(seasons: readonly SeasonSummary[]): Map<string, LeagueMove> {
  const chrono = [...seasons].sort((a, b) => a.index - b.index);
  const out = new Map<string, LeagueMove>();
  chrono.forEach((s, i) => {
    const next = chrono[i + 1];
    if (!next || !s.league || !next.league) {
      out.set(s.id, 'pending');
      return;
    }
    out.set(s.id, next.league.id > s.league.id ? 'up' : next.league.id < s.league.id ? 'down' : 'same');
  });
  return out;
}

/** Stored vs expected group wars, as SeasonSummary and Standings both carry them (all optional in older snapshots). */
export interface Coverage {
  partial?: boolean;
  warsStored?: number;
  warsExpected?: number;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

/**
 * The caveat for an ENDED season with wars missing from the stored data (`partial`): "Data incomplete: 21 of 28 group
 * wars stored" — its rank and totals count the stored wars only. Undefined for complete or still-running seasons (and
 * older snapshots without the flag).
 */
export function incompleteText(c: Coverage | undefined): string | undefined {
  if (!c?.partial) return undefined;
  const { warsStored: n, warsExpected: of } = c;
  return isCount(n) && isCount(of) && n < of ? `Data incomplete: ${n} of ${of} group wars stored` : 'Data incomplete: some group wars are missing';
}

/** Rounds in the season (a round robin: warsExpected = clans / 2 × rounds); undefined when the snapshot doesn't say. */
export function seasonRounds(st: { rows: readonly unknown[]; warsExpected?: number } | undefined): number | undefined {
  const pairs = Math.floor((st?.rows.length ?? 0) / 2);
  const rounds = st?.warsExpected && pairs > 0 ? st.warsExpected / pairs : Number.NaN;
  return Number.isInteger(rounds) && rounds > 0 ? rounds : undefined;
}

/** Rounds 1..`rounds` with none of our wars stored (for a season known to be incomplete). */
export function missingRounds(stored: readonly { round: number }[], rounds: number | undefined): number[] {
  if (!rounds) return [];
  const have = new Set(stored.map((w) => w.round));
  const out: number[] = [];
  for (let r = 1; r <= rounds; r++) if (!have.has(r)) out.push(r);
  return out;
}
