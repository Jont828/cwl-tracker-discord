/** Leaderboard rows: scope selection, filters and sorting (pure; rendered by pages/Leaderboard.tsx). */
import type { SnapshotPlayer, StatBlock } from '../../../core/analytics/types';

export type Scope = 'current' | 'recent' | 'all';
export type SortDir = 'asc' | 'desc';
export type SortKey =
  | 'name'
  | 'th'
  | 'xTriple'
  | 'attacks'
  | 'tripleRate'
  | 'avgStars'
  | 'soePerAttack'
  | 'lowHits'
  | 'missed'
  | 'avgReach'
  | 'avgOrderPct';

export const SORT_KEYS: readonly SortKey[] = [
  'name',
  'th',
  'xTriple',
  'attacks',
  'tripleRate',
  'avgStars',
  'soePerAttack',
  'lowHits',
  'missed',
  'avgReach',
  'avgOrderPct',
];

/** Natural first direction when a column is clicked (bad-is-high columns still start with the largest). */
export const DEFAULT_DIR: Record<SortKey, SortDir> = {
  name: 'asc',
  th: 'desc',
  xTriple: 'desc',
  attacks: 'desc',
  tripleRate: 'desc',
  avgStars: 'desc',
  soePerAttack: 'desc',
  lowHits: 'desc',
  missed: 'desc',
  avgReach: 'desc',
  avgOrderPct: 'asc',
};

export interface LeaderRow {
  player: SnapshotPlayer;
  /** Stats for the chosen scope (undefined when the player has no lineup appearances in it). */
  stats?: StatBlock;
  eligible: boolean;
}

export interface RowFilter {
  scope: Scope;
  rosterOnly: boolean;
  eligibleOnly: boolean;
  minTH: number;
  /** Hide players known to have left the clan (inClan === false; unknown membership is kept). */
  hideFormer?: boolean;
  /** Case-insensitive name or tag search. */
  query?: string;
}

/** Default for the "hide former members" filter: hide them for the current / recent windows, show them all-time. */
export const hideFormerByDefault = (scope: Scope): boolean => scope !== 'all';

export function statsFor(p: SnapshotPlayer, scope: Scope): StatBlock | undefined {
  if (scope === 'current') return p.windows.current;
  if (scope === 'recent') return p.windows.recent;
  return p.windows.all;
}

/** True when a scope has anything to show for the player (attacks or missed hits). */
const hasActivity = (s: StatBlock | undefined): boolean => !!s && (s.attacks > 0 || s.missed > 0 || s.wars > 0);

export function buildRows(players: readonly SnapshotPlayer[], f: RowFilter): LeaderRow[] {
  const q = f.query?.trim().toLowerCase() ?? '';
  const tagQ = q.replace(/^#/, '');
  return players
    .filter((p) => !f.rosterOnly || p.inCurrentRoster)
    .filter((p) => !f.eligibleOnly || p.th >= f.minTH)
    .filter((p) => !f.hideFormer || p.inClan !== false)
    .filter((p) => !q || p.name.toLowerCase().includes(q) || (tagQ.length >= 3 && p.tag.toLowerCase().includes(tagQ)))
    .map((p) => {
      const stats = statsFor(p, f.scope);
      return { player: p, stats: hasActivity(stats) ? stats : undefined, eligible: p.th >= f.minTH };
    });
}

/** Rate-style values need at least one attack; counts need any activity in scope. */
export function sortValue(row: LeaderRow, key: SortKey): number | string | null {
  const s = row.stats;
  const attacks = s?.attacks ?? 0;
  const perAttack = (v: number | undefined) => (s && attacks > 0 && typeof v === 'number' ? v : null);
  switch (key) {
    case 'name':
      return row.player.name.toLowerCase();
    case 'th':
      return row.player.th;
    case 'xTriple':
      return row.player.rating.xTriple;
    case 'attacks':
      return s ? s.attacks : null;
    case 'tripleRate':
      return perAttack(s?.tripleRate);
    case 'avgStars':
      return perAttack(s?.avgStars);
    case 'soePerAttack':
      return s && attacks > 0 ? s.starsOverExpected / attacks : null;
    case 'lowHits':
      return s && attacks > 0 ? s.ones + s.zeros : null;
    case 'missed':
      return s ? s.missed : null;
    case 'avgReach':
      return perAttack(s?.avgReach);
    case 'avgOrderPct':
      return perAttack(s?.avgOrderPct);
  }
}

/** Stable sort; empty values always last; ties broken by rating, then name. */
export function sortRows(rows: readonly LeaderRow[], key: SortKey, dir: SortDir): LeaderRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    if (va === null && vb !== null) return 1;
    if (vb === null && va !== null) return -1;
    if (va !== null && vb !== null && va !== vb) {
      if (typeof va === 'string' || typeof vb === 'string') return sign * String(va).localeCompare(String(vb));
      return sign * (va - vb);
    }
    return b.player.rating.xTriple - a.player.rating.xTriple || a.player.name.localeCompare(b.player.name);
  });
}

/** Valid sort keys (an old link's sort=xTop — a column that duplicated the rating — falls back to the rating). */
export const isSortKey = (x: string | null | undefined): x is SortKey => !!x && (SORT_KEYS as readonly string[]).includes(x);
export const isScope = (x: string | null | undefined): x is Scope => x === 'current' || x === 'recent' || x === 'all';
