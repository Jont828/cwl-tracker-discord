import type { RawCwlWar, RawLeagueGroup, RawWarClan, RawWarMember } from './coc-api-types';
import { isPlaceholderWarTag, normalizeTag } from './tags';
import { parseCocTime, toMs } from './time';
import type {
  Attack,
  GroupState,
  LeagueGroupClan,
  Season,
  Tag,
  War,
  WarMember,
  WarSide,
  WarState,
} from './types';

const WAR_STATES: WarState[] = ['preparation', 'inWar', 'warEnded', 'notInWar'];
const GROUP_STATES: GroupState[] = ['preparation', 'inWar', 'ended', 'notInWar'];

export function toWarState(s: unknown): WarState {
  return WAR_STATES.includes(s as WarState) ? (s as WarState) : 'unknown';
}

export function toGroupState(s: unknown): GroupState {
  return GROUP_STATES.includes(s as GroupState) ? (s as GroupState) : 'unknown';
}

function num(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : v == null ? fallback : String(v);
}

function normalizeSide(raw: RawWarClan | undefined): WarSide {
  const members: WarMember[] = (raw?.members ?? [])
    .filter((m): m is RawWarMember => !!m && typeof m.tag === 'string')
    .map((m) => {
      const tag = normalizeTag(m.tag);
      const attacks: Attack[] = (m.attacks ?? [])
        .filter((a) => !!a && typeof a.defenderTag === 'string')
        .map((a) => ({
          attackerTag: tag,
          defenderTag: normalizeTag(a.defenderTag),
          stars: clamp(Math.round(num(a.stars)), 0, 3),
          destruction: clamp(num(a.destructionPercentage), 0, 100),
          order: Math.max(0, Math.round(num(a.order))),
          duration: Math.max(0, Math.round(num(a.duration))),
        }))
        .sort((x, y) => x.order - y.order);
      return {
        tag,
        name: str(m.name, tag),
        th: Math.max(1, Math.round(num(m.townhallLevel, 1))),
        mapPosition: Math.round(num(m.mapPosition, 0)),
        rank: 0, // assigned below
        attacks,
      };
    });
  // Lineup rank = position of mapPosition within this side's in-war lineup (CWL mapPosition is roster-wide).
  members.sort((a, b) => a.mapPosition - b.mapPosition || a.tag.localeCompare(b.tag));
  members.forEach((m, i) => (m.rank = i + 1));
  return {
    tag: normalizeTag(raw?.tag),
    name: str(raw?.name),
    badgeUrl: raw?.badgeUrls?.small ?? raw?.badgeUrls?.medium,
    stars: Math.max(0, Math.round(num(raw?.stars))),
    destruction: clamp(num(raw?.destructionPercentage), 0, 100),
    attacksUsed: Math.max(0, Math.round(num(raw?.attacks, members.reduce((s, m) => s + m.attacks.length, 0)))),
    members,
  };
}

/** True if the payload looks like a war object (as opposed to a `{ tag }` stub or a string). */
export function isRawWar(x: unknown): x is RawCwlWar {
  return !!x && typeof x === 'object' && 'clan' in (x as object) && 'opponent' in (x as object);
}

/**
 * Normalize one CWL war payload.
 * @param warTag war tag (from the league group schedule or ClashKing's `tag` field)
 */
export function normalizeWar(raw: RawCwlWar, ctx: { warTag: Tag; season: string; round: number }): War {
  const sides: [WarSide, WarSide] = [normalizeSide(raw.clan), normalizeSide(raw.opponent)];
  const teamSize = Math.round(num(raw.teamSize, 0)) || Math.max(sides[0].members.length, sides[1].members.length);
  return {
    warTag: normalizeTag(raw.tag ?? ctx.warTag),
    season: ctx.season,
    round: ctx.round,
    state: toWarState(raw.state),
    teamSize,
    attacksPerMember: Math.round(num(raw.attacksPerMember, 1)) || 1,
    preparationStartTime: parseCocTime(raw.preparationStartTime),
    startTime: parseCocTime(raw.startTime ?? raw.warStartTime),
    endTime: parseCocTime(raw.endTime),
    battleModifier: raw.battleModifier ? str(raw.battleModifier) : undefined,
    sides,
  };
}

function normalizeGroupClans(raw: RawLeagueGroup): LeagueGroupClan[] {
  return (raw.clans ?? []).map((c) => ({
    tag: normalizeTag(c.tag),
    name: str(c.name),
    badgeUrl: c.badgeUrls?.small ?? c.badgeUrls?.medium,
    clanLevel: c.clanLevel,
    roster: (c.members ?? []).map((m) => ({
      tag: normalizeTag(m.tag),
      name: str(m.name),
      th: Math.round(num(m.townHallLevel, 1)),
    })),
  }));
}

function seasonStartTime(wars: War[]): string | undefined {
  let best: number | undefined;
  for (const w of wars) {
    const t = toMs(w.preparationStartTime ?? w.startTime);
    if (Number.isFinite(t) && (best === undefined || t < best)) best = t;
  }
  return best === undefined ? undefined : new Date(best).toISOString();
}

function deriveWarSize(wars: War[]): number {
  const counts = new Map<number, number>();
  for (const w of wars) counts.set(w.teamSize, (counts.get(w.teamSize) ?? 0) + 1);
  let size = 0;
  let max = 0;
  for (const [k, v] of counts) if (v > max && k > 0) [size, max] = [k, v];
  return size;
}

/**
 * Normalize a league group.
 * - Official API: pass `warsByTag` with the fetched /clanwarleagues/wars/{tag} payloads.
 * - ClashKing: wars are embedded in rounds[].warTags; `warsByTag` is optional extra data.
 */
export function normalizeGroup(
  raw: RawLeagueGroup,
  opts: { source: Season['source']; fetchedAt: string; warsByTag?: Record<string, RawCwlWar> },
): Season {
  const season = str(raw.season);
  const rounds: { warTags: Tag[] }[] = [];
  const wars: War[] = [];
  const seen = new Set<string>();
  (raw.rounds ?? []).forEach((r, ri) => {
    const tags: Tag[] = [];
    for (const entry of r?.warTags ?? []) {
      let tag: Tag;
      let rawWar: RawCwlWar | undefined;
      if (typeof entry === 'string') {
        tag = normalizeTag(entry);
      } else if (isRawWar(entry)) {
        tag = normalizeTag(entry.tag);
        rawWar = entry;
      } else {
        tag = normalizeTag((entry as { tag?: string })?.tag);
      }
      tags.push(tag || '#0');
      if (!rawWar && tag && opts.warsByTag) rawWar = opts.warsByTag[tag];
      if (rawWar && !isPlaceholderWarTag(tag) && !seen.has(tag)) {
        seen.add(tag);
        wars.push(normalizeWar(rawWar, { warTag: tag, season, round: ri + 1 }));
      }
    }
    rounds.push({ warTags: tags });
  });
  wars.sort((a, b) => a.round - b.round || a.warTag.localeCompare(b.warTag));
  return {
    id: season,
    state: toGroupState(raw.state),
    league: raw.warLeague ? { id: num(raw.warLeague.id), name: str(raw.warLeague.name) } : undefined,
    warSize: deriveWarSize(wars),
    startTime: seasonStartTime(wars),
    clans: normalizeGroupClans(raw),
    rounds,
    wars,
    source: opts.source,
    fetchedAt: opts.fetchedAt,
  };
}

/** Warm/live data wins: prefer the war whose state is further along, then the one with more attacks. */
function warProgress(w: War): number {
  const stateRank: Record<WarState, number> = { unknown: 0, notInWar: 0, preparation: 1, inWar: 2, warEnded: 3 };
  const attacks = w.sides[0].attacksUsed + w.sides[1].attacksUsed;
  return stateRank[w.state] * 1000 + attacks;
}

/** True when two season records describe the same CWL (same id, or overlapping war tags). */
export function sameSeason(a: Pick<Season, 'id' | 'rounds'>, b: Pick<Season, 'id' | 'rounds'>): boolean {
  if (a.id && a.id === b.id) return true;
  const tagsA = new Set(a.rounds.flatMap((r) => r.warTags).filter((t) => !isPlaceholderWarTag(t)));
  return b.rounds.some((r) => r.warTags.some((t) => !isPlaceholderWarTag(t) && tagsA.has(t)));
}

/**
 * Merge two records of the same season (e.g. stored ClashKing history + live official API).
 * Keeps `base.id` (the stored id) so file names stay stable, takes the most advanced copy of every war.
 *
 * A ClashKing copy merged over a record that already holds official-API data (source 'official' or 'merged') keeps the
 * official clans list (and league) and, on equal progress, the official copy of a war: ClashKing's group is a frozen
 * start-of-season copy, so letting it win would flip the stored record back and forth whenever the official API
 * fails intermittently (and every flip is a commit). A ClashKing war that is further along still wins.
 */
export function mergeSeasons(base: Season, incoming: Season): Season {
  const keepOfficial = incoming.source === 'clashking' && base.source !== 'clashking';
  const byTag = new Map<string, War>();
  const consider = (w: War, fromIncoming: boolean) => {
    const prev = byTag.get(w.warTag);
    const better = !prev || (fromIncoming && keepOfficial ? warProgress(w) > warProgress(prev) : warProgress(w) >= warProgress(prev));
    if (better) byTag.set(w.warTag, { ...w, season: base.id });
  };
  for (const w of base.wars) consider(w, false);
  for (const w of incoming.wars) consider(w, true);
  const rounds = (incoming.rounds.length >= base.rounds.length ? incoming.rounds : base.rounds).map((r, i) => ({
    warTags: r.warTags.map((t, j) => (isPlaceholderWarTag(t) ? base.rounds[i]?.warTags[j] ?? t : t)),
  }));
  const wars = [...byTag.values()].sort((a, b) => a.round - b.round || a.warTag.localeCompare(b.warTag));
  const newer = Date.parse(incoming.fetchedAt) >= Date.parse(base.fetchedAt) ? incoming : base;
  const clans = keepOfficial && base.clans.length ? base.clans : incoming.clans.length ? incoming.clans : base.clans;
  return {
    ...base,
    state: newer.state !== 'unknown' ? newer.state : base.state,
    league: keepOfficial ? base.league ?? incoming.league : incoming.league ?? base.league,
    warSize: deriveWarSize(wars) || base.warSize,
    startTime: seasonStartTime(wars) ?? base.startTime,
    clans,
    rounds,
    wars,
    source: base.source === incoming.source ? base.source : 'merged',
    fetchedAt: newer.fetchedAt,
  };
}

/** Rounds of a full round robin of `clans` clans: n − 1 rounds of n / 2 wars (n rounds when n is odd); 0 below 2 clans. */
export function roundRobinRounds(clans: number): number {
  return clans < 2 ? 0 : clans % 2 ? clans : clans - 1;
}

/**
 * Wars the season's schedule says exist but that aren't stored: scheduled tags without a stored war, unscheduled
 * ("#0") slots, and whole rounds missing from a schedule shorter than a round robin of its clans (n clans play n - 1
 * rounds of n / 2 wars, n rounds when n is odd). Same rule as the collector's re-fetch check (scripts/collect.ts).
 */
export function missingWars(season: Pick<Season, 'clans' | 'rounds' | 'wars'>): { count: number; rounds: number[] } {
  const stored = new Set(season.wars.map((w) => w.warTag));
  const rounds = new Set<number>();
  let count = 0;
  season.rounds.forEach((r, i) => {
    for (const tag of r.warTags) {
      if (isPlaceholderWarTag(tag) || !stored.has(tag)) {
        count++;
        rounds.add(i + 1);
      }
    }
  });
  const clans = season.clans.length;
  for (let r = season.rounds.length + 1; r <= roundRobinRounds(clans); r++) {
    count += Math.floor(clans / 2);
    rounds.add(r);
  }
  return { count, rounds: [...rounds].sort((a, b) => a - b) };
}

/** The side belonging to `clanTag`, its opponent, or undefined if the clan isn't in this war. */
export function sidesFor(war: War, clanTag: Tag): { us: WarSide; them: WarSide } | undefined {
  const t = normalizeTag(clanTag);
  if (war.sides[0].tag === t) return { us: war.sides[0], them: war.sides[1] };
  if (war.sides[1].tag === t) return { us: war.sides[1], them: war.sides[0] };
  return undefined;
}

/** Chronological sort (oldest first) using startTime, falling back to id. */
export function sortSeasonsChronologically<T extends { id: string; startTime?: string }>(seasons: T[]): T[] {
  return [...seasons].sort((a, b) => {
    const ta = toMs(a.startTime);
    const tb = toMs(b.startTime);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
}
