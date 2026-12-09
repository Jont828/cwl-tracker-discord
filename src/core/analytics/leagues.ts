/**
 * CWL league table, versioned by CWL edition: league ids/names and how many clans of the 8-clan group
 * promote / demote at the end of the season (the same for 15v15 and 30v30 groups).
 *
 * The edition is the group's first preparation start (`Season.startTime`; a 'YYYY-MM' / 'YYYY-MM-DD' season id
 * works too). Three eras:
 *
 *  - 'pre-2026-05'  editions before May 2026 (the long-standing table): Bronze III 3/0, Bronze II–I 3/1,
 *                   Silver III 2/1, Silver II … Crystal II 2/2, Crystal I, Master III–I, Champion III–II 1/2,
 *                   Champion I 0/3 (it was the top league).
 *  - '2026-05..09'  May … September 2026, a transitional table that was never announced: as 'current', except
 *                   Master I, Champion III and Champion II 2 up / 2 down, and Champion I, Titan III (and Titan II)
 *                   4 up / 1 down.
 *  - 'current'      from October 2026: Bronze III 3/0, Bronze II–I 3/1, Silver III 2/1, Silver II … Master II 2/2,
 *                   Master I, Champion III–I, Titan III–I 1/2, Legend 0/2.
 *
 * Titan League III/II/I (48000019..48000021) and Legend League (48000022) sit above Champion League I; they
 * were added in April 2026, so the 'pre-2026-05' table has no rows for them (lookups fall forward to the
 * transitional table).
 *
 * Our own history agrees (tests/analytics/leagues.test.ts replays every stored season): 2nd place did NOT
 * promote from ML I 2024-01, ML I 2025-10 or CL III 2026-03 (1 spot), but DID promote from CL III 2026-07-01 and
 * CL II 2026-08-02 (2 spots); 8th dropped from CL I 2026-09-02 (1 down) and 7th from CL II 2026-11-02 (2 down).
 *
 * `verified` is true for rows of the announced tables ('pre-2026-05', 'current') and for the transitional rows the
 * research pinned down (Master I, Champion III–I, Titan III); rows of the transitional table that are only assumed
 * to match the current table, Titan II there, and Unranked (placement, no promotion table) are false.
 */

export type LeagueEra = 'pre-2026-05' | '2026-05..09' | 'current';

/** Eras in chronological order. */
export const LEAGUE_ERAS: readonly LeagueEra[] = Object.freeze(['pre-2026-05', '2026-05..09', 'current'] as const);

/** First edition month ('YYYY-MM') of the transitional table. */
export const TRANSITIONAL_ERA_START = '2026-05';
/** First edition month ('YYYY-MM') of the current table. */
export const CURRENT_ERA_START = '2026-10';

export interface LeagueRule {
  /** Official war league id (48000000 = Unranked, 48000001 = Bronze League III, ...). */
  id: number;
  name: string;
  /** Clans promoted at the end of the season (top N of the group). */
  promote: number;
  /** Clans demoted at the end of the season (bottom N of the group). */
  demote: number;
  /** True when the spots come from an announced table or were pinned down by research (see the file comment). */
  verified: boolean;
  /** Which edition table the spots come from. */
  era: LeagueEra;
}

/** War league ids and official names, ascending (= ascending strength). */
export const LEAGUES: readonly { id: number; name: string }[] = Object.freeze(
  [
    'Unranked',
    'Bronze League III',
    'Bronze League II',
    'Bronze League I',
    'Silver League III',
    'Silver League II',
    'Silver League I',
    'Gold League III',
    'Gold League II',
    'Gold League I',
    'Crystal League III',
    'Crystal League II',
    'Crystal League I',
    'Master League III',
    'Master League II',
    'Master League I',
    'Champion League III',
    'Champion League II',
    'Champion League I',
    'Titan League III',
    'Titan League II',
    'Titan League I',
    'Legend League',
  ].map((name, i) => Object.freeze({ id: 48000000 + i, name })),
);

const ID = {
  unranked: 48000000,
  bronze3: 48000001,
  bronze2: 48000002,
  bronze1: 48000003,
  silver3: 48000004,
  silver2: 48000005,
  crystal2: 48000011,
  crystal1: 48000012,
  master2: 48000014,
  master1: 48000015,
  champion3: 48000016,
  champion2: 48000017,
  champion1: 48000018,
  titan3: 48000019,
  titan2: 48000020,
  titan1: 48000021,
  legend: 48000022,
} as const;

type Spots = { promote: number; demote: number; verified: boolean };
/** [first id, last id (inclusive), promote, demote, verified] */
type SpotRange = [from: number, to: number, promote: number, demote: number, verified: boolean];

function table(ranges: SpotRange[]): ReadonlyMap<number, Spots> {
  const out = new Map<number, Spots>();
  for (const [from, to, promote, demote, verified] of ranges) {
    for (let id = from; id <= to; id++) out.set(id, Object.freeze({ promote, demote, verified }));
  }
  return out;
}

const TABLES: Readonly<Record<LeagueEra, ReadonlyMap<number, Spots>>> = Object.freeze({
  'pre-2026-05': table([
    [ID.unranked, ID.unranked, 0, 0, false],
    [ID.bronze3, ID.bronze3, 3, 0, true],
    [ID.bronze2, ID.bronze1, 3, 1, true],
    [ID.silver3, ID.silver3, 2, 1, true],
    [ID.silver2, ID.crystal2, 2, 2, true],
    [ID.crystal1, ID.champion2, 1, 2, true],
    [ID.champion1, ID.champion1, 0, 3, true],
  ]),
  '2026-05..09': table([
    [ID.unranked, ID.unranked, 0, 0, false],
    // Assumed unchanged from the current table (never announced).
    [ID.bronze3, ID.bronze3, 3, 0, false],
    [ID.bronze2, ID.bronze1, 3, 1, false],
    [ID.silver3, ID.silver3, 2, 1, false],
    [ID.silver2, ID.master2, 2, 2, false],
    // Pinned down by research + our history (2nd promoted from CL III 2026-07-01 and CL II 2026-08-02).
    [ID.master1, ID.champion2, 2, 2, true],
    // 8th dropped from CL I 2026-09-02 (1 down).
    [ID.champion1, ID.titan3, 4, 1, true],
    [ID.titan2, ID.titan2, 4, 1, false],
    [ID.titan1, ID.titan1, 1, 2, false],
    [ID.legend, ID.legend, 0, 2, false],
  ]),
  current: table([
    [ID.unranked, ID.unranked, 0, 0, false],
    [ID.bronze3, ID.bronze3, 3, 0, true],
    [ID.bronze2, ID.bronze1, 3, 1, true],
    [ID.silver3, ID.silver3, 2, 1, true],
    [ID.silver2, ID.master2, 2, 2, true],
    [ID.master1, ID.titan1, 1, 2, true],
    [ID.legend, ID.legend, 0, 2, true],
  ]),
});

const leagueById = new Map(LEAGUES.map((l) => [l.id, l]));
/** Case/whitespace-insensitive name key that also accepts the short form ("Champion III", "Legend"). */
const nameKey = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\bleague\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const leagueByName = new Map(LEAGUES.map((l) => [nameKey(l.name), l]));

/**
 * Edition table for an edition date: an ISO timestamp (`Season.startTime`), a 'YYYY-MM' / 'YYYY-MM-DD' season id,
 * or a Clash API timestamp ('20261202T...'). Missing or unparseable input means the current table.
 */
export function leagueEra(editionDate?: string | null): LeagueEra {
  const m = /^(\d{4})-?(\d{2})/.exec(editionDate?.trim() ?? '');
  if (!m) return 'current';
  const month = `${m[1]}-${m[2]}`;
  if (month < TRANSITIONAL_ERA_START) return 'pre-2026-05';
  if (month < CURRENT_ERA_START) return '2026-05..09';
  return 'current';
}

/** Resolve a league id (number or numeric string), name, or `{ id, name }` object (id first) to its id + name. */
export function resolveLeague(
  league: number | string | { id?: number; name?: string } | null | undefined,
): { id: number; name: string } | undefined {
  if (league == null) return undefined;
  if (typeof league === 'number') return leagueById.get(league);
  if (typeof league === 'string') {
    const s = league.trim();
    return /^\d+$/.test(s) ? leagueById.get(Number(s)) : leagueByName.get(nameKey(s));
  }
  return (
    (league.id !== undefined ? leagueById.get(league.id) : undefined) ??
    (league.name ? leagueByName.get(nameKey(league.name)) : undefined)
  );
}

/**
 * Promotion / demotion rule of a league for a CWL edition.
 * @param league id (number or numeric string), name ("Champion League III" or "Champion III"), or `Season.league`
 * @param editionDate the group's first preparation start (`Season.startTime`) or season id; default: current table
 * @returns undefined for an unknown league
 */
export function leagueRule(
  league: number | string | { id?: number; name?: string } | null | undefined,
  editionDate?: string | null,
): LeagueRule | undefined {
  const info = resolveLeague(league);
  if (!info) return undefined;
  const wanted = leagueEra(editionDate);
  // Leagues that did not exist yet in that era (Titan/Legend before May 2026) use the next table that has them.
  for (const era of LEAGUE_ERAS.slice(LEAGUE_ERAS.indexOf(wanted))) {
    const spots = TABLES[era].get(info.id);
    if (spots) return { id: info.id, name: info.name, ...spots, era };
  }
  return undefined;
}

/** Every league's rule for one era (ascending by id). */
export function leagueRules(era: LeagueEra = 'current'): readonly LeagueRule[] {
  const out: LeagueRule[] = [];
  for (const l of LEAGUES) {
    const spots = TABLES[era].get(l.id);
    if (spots) out.push({ id: l.id, name: l.name, ...spots, era });
  }
  return out;
}

/** The current table (ascending by id). */
export const LEAGUE_RULES: readonly LeagueRule[] = Object.freeze(leagueRules('current').map((r) => Object.freeze(r)));

/**
 * Where a final group rank sends the clan under a rule: +1 (promoted), -1 (demoted) or 0.
 * Promotion wins if the zones overlap (they never do for 8-clan groups).
 */
export function leagueMove(rule: Pick<LeagueRule, 'promote' | 'demote'>, rank: number, groupSize = 8): -1 | 0 | 1 {
  if (rank >= 1 && rank <= rule.promote) return 1;
  if (rule.demote > 0 && rank > groupSize - rule.demote) return -1;
  return 0;
}
