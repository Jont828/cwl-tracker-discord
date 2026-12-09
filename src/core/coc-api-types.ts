/**
 * Raw response shapes from the official Clash of Clans API (developer.clashofclans.com)
 * and the ClashKing API (api.clashk.ing), which stores official payloads verbatim.
 *
 * Only the fields we use are typed; everything else is ignored. Treat all of it as
 * untrusted input: the normalizer validates/coerces before anything downstream sees it.
 */

export interface RawBadgeUrls {
  small?: string;
  medium?: string;
  large?: string;
}

export interface RawWarAttack {
  attackerTag: string;
  defenderTag: string;
  stars: number;
  destructionPercentage: number;
  order: number;
  duration?: number;
}

export interface RawWarMember {
  tag: string;
  name: string;
  townhallLevel: number;
  mapPosition: number;
  attacks?: RawWarAttack[];
  opponentAttacks?: number;
  bestOpponentAttack?: RawWarAttack;
}

export interface RawWarClan {
  tag: string;
  name: string;
  badgeUrls?: RawBadgeUrls;
  clanLevel?: number;
  attacks?: number;
  stars?: number;
  destructionPercentage?: number;
  members?: RawWarMember[];
}

/** GET /v1/clanwarleagues/wars/{warTag} (ClashKing embeds the same object, adding `tag`). */
export interface RawCwlWar {
  tag?: string; // present in ClashKing payloads only
  state: string; // "preparation" | "inWar" | "warEnded" | "notInWar"
  teamSize?: number;
  attacksPerMember?: number;
  battleModifier?: string;
  preparationStartTime?: string; // "20261202T232320.000Z"
  startTime?: string;
  endTime?: string;
  warStartTime?: string;
  clan: RawWarClan;
  opponent: RawWarClan;
}

export interface RawGroupClanMember {
  tag: string;
  name: string;
  townHallLevel: number;
}

export interface RawGroupClan {
  tag: string;
  name: string;
  clanLevel?: number;
  badgeUrls?: RawBadgeUrls;
  members?: RawGroupClanMember[];
}

/**
 * GET /v1/clans/{clanTag}/currentwar/leaguegroup -> rounds[].warTags are strings ("#0" = not scheduled yet).
 * ClashKing GET /v2/cwl/{tag}/group?season=... -> rounds[].warTags entries are either a full RawCwlWar
 * (stored, usually ended) or `{ tag }` (not stored yet / in progress).
 */
export interface RawLeagueGroup {
  state: string; // "preparation" | "inWar" | "ended" | "notInWar"
  season: string; // "2025-12" (older) or "2026-12-01" (newer)
  warLeague?: { id: number; name: string };
  clans: RawGroupClan[];
  rounds: { warTags: Array<string | RawCwlWar | { tag: string }> }[];
}

/** ClashKing GET /v2/cwl/{clanTag}/seasons */
export interface RawClashKingSeasonList {
  items: Array<{
    season: string;
    state: string;
    warSize: number;
    warLeague?: { id: number; name: string };
    rank?: number;
    stars?: number;
    destruction?: number;
    rounds?: { won: number; tied: number; lost: number };
  }>;
}
