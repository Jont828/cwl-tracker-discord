/**
 * Normalized CWL data model. Everything downstream (analytics, Discord bot, website)
 * consumes these types — never the raw API payloads.
 *
 * Conventions
 * - Tags are normalized with `normalizeTag()` (uppercase, leading '#', letter O -> digit 0).
 * - Times are ISO-8601 strings (UTC), e.g. "2026-12-02T23:23:20.000Z".
 * - `mapPosition` is the raw API value. In CWL it is the clan-wide roster position (e.g. 24, 38),
 *   NOT 1..teamSize, so always use `rank` (1 = top of the in-war lineup) for "#N" style positions.
 */

export type Tag = string;

export type WarState = 'preparation' | 'inWar' | 'warEnded' | 'notInWar' | 'unknown';
export type GroupState = 'preparation' | 'inWar' | 'ended' | 'notInWar' | 'unknown';

export interface Attack {
  attackerTag: Tag;
  defenderTag: Tag;
  /** 0..3 */
  stars: number;
  /** 0..100 */
  destruction: number;
  /** 1-based global attack order within the war (both clans interleaved). */
  order: number;
  /** Seconds used (0..180). 0 when unknown. */
  duration: number;
}

export interface WarMember {
  tag: Tag;
  name: string;
  th: number;
  /** Raw API mapPosition (clan roster position in CWL). */
  mapPosition: number;
  /** 1..teamSize: rank of mapPosition within this side's in-war lineup (1 = top/strongest). */
  rank: number;
  /** 0 or 1 in CWL. Sorted by order. */
  attacks: Attack[];
}

export interface WarSide {
  tag: Tag;
  name: string;
  badgeUrl?: string;
  stars: number;
  /** Side's overall destruction % (0..100) as reported by the API. */
  destruction: number;
  attacksUsed: number;
  /** Sorted by rank ascending. */
  members: WarMember[];
}

export interface War {
  warTag: Tag;
  season: string;
  /** 1..7 */
  round: number;
  state: WarState;
  teamSize: number;
  /** 1 for CWL. */
  attacksPerMember: number;
  preparationStartTime?: string;
  startTime?: string;
  endTime?: string;
  battleModifier?: string;
  /** [clan, opponent] exactly as returned by the API. Use `sideOf()` helpers to find "us". */
  sides: [WarSide, WarSide];
}

export interface LeagueGroupClan {
  tag: Tag;
  name: string;
  badgeUrl?: string;
  clanLevel?: number;
  /** Season roster (everyone registered for the CWL season). */
  roster: { tag: Tag; name: string; th: number }[];
}

export interface Season {
  /** Season id exactly as provided by the source, e.g. "2025-12" or "2026-12-01". Not chronologically sortable as a string — use `startTime`. */
  id: string;
  state: GroupState;
  league?: { id: number; name: string };
  /** 15 or 30 (derived from wars; 0 if unknown). */
  warSize: number;
  /** Earliest war preparationStartTime in the season (ISO), used for chronological ordering. */
  startTime?: string;
  clans: LeagueGroupClan[];
  /** Round schedule: war tags per round ("#0" = not scheduled yet). Always 7 rounds once known. */
  rounds: { warTags: Tag[] }[];
  /** All stored wars in the group (any clan pair). May be missing some (in-progress or not captured). */
  wars: War[];
  source: 'clashking' | 'official' | 'merged';
  fetchedAt: string;
}

/** data/index.json — the list of stored seasons, newest first. */
export interface SeasonIndexEntry {
  id: string;
  startTime?: string;
  state: GroupState;
  league?: { id: number; name: string };
  warSize: number;
  warsStored: number;
  ourWarsStored: number;
  file: string; // relative path, e.g. "seasons/2026-12-01.json"
  fetchedAt: string;
}

export interface SeasonIndex {
  clanTag: Tag;
  updatedAt: string;
  seasons: SeasonIndexEntry[];
}
