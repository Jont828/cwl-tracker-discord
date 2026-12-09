/**
 * ClashKing API client (https://api.clashk.ing) — free, no auth, stores official CWL payloads.
 * Used for full CWL history (every stored season, all 8 clans in the group), the clan's current member list
 * and the clan's current-war pointer.
 * Please credit ClashKing when displaying these stats (Creator Code: ClashKing).
 *
 * Limitation: in-progress CWL rounds are NOT embedded (only `{ tag }` stubs) — live battle-day
 * data needs the official API (see ./official.ts). The current-war pointer (getWarPointer) names the opponent and
 * war tag of the clan's latest war (during CWL: usually the round in preparation), but carries no lineups or attacks.
 */
import type { RawClashKingSeasonList, RawLeagueGroup } from '../coc-api-types';
import { normalizeGroup } from '../normalize';
import { encodeTag, isPlaceholderWarTag, normalizeTag } from '../tags';
import { parseCocTime } from '../time';
import type { Season, Tag } from '../types';
import { getJson, type FetchLike } from './http';

export const CLASHKING_BASE_URL = 'https://api.clashk.ing';

export interface ClashKingOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface ClashKingSeasonSummary {
  season: string;
  state: string;
  warSize: number;
  league?: { id: number; name: string };
  rank?: number;
  stars?: number;
  destruction?: number;
  rounds?: { won: number; tied: number; lost: number };
}

/** A current clan member (normalized from GET /v2/clan/{tag}/cached → members[]). */
export interface ClanMember {
  tag: Tag;
  name: string;
  /** Town Hall level (0 when the source omits it). */
  th: number;
  /** 'leader' | 'coLeader' | 'admin' (elder) | 'member', when the source includes it. */
  role?: string;
}

/**
 * The clan's current (latest) war as ClashKing tracks it (normalized from GET /v2/war/{tag}/basic).
 * During CWL this is usually the round in PREPARATION (the newest war), e.g. round 7 while round 6 is on battle day.
 */
export interface WarPointer {
  clan: { tag: Tag };
  opponent: { tag: Tag };
  /** CWL war tag (absent for regular wars). */
  warTag?: Tag;
  /** 'cwl' | 'random' | 'friendly' as reported. */
  type?: string;
  /** ISO times. */
  preparationStartTime?: string;
  endTime?: string;
}

/** Raw GET /v2/clan/{tag}/cached (only the fields we read). */
export interface RawClashKingClan {
  tag?: string;
  name?: string;
  memberCount?: number;
  members?: Array<{ tag?: string; name?: string; townHallLevel?: number; townhallLevel?: number; role?: string }>;
}

/** Raw GET /v2/war/{tag}/basic. */
export interface RawClashKingWarPointer {
  clan?: { tag?: string };
  opponent?: { tag?: string };
  preparationStartTime?: string;
  endTime?: string;
  type?: string;
  warTag?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);

/**
 * Members of `clanTag` from a /v2/clan/{tag}/cached payload (sorted by tag; duplicates and invalid rows dropped).
 * Undefined when the payload is for another clan or lists nobody (a clan always has at least one member, so an empty
 * list means the data is unusable, not that everyone left).
 */
export function parseClanMembers(raw: RawClashKingClan | null | undefined, clanTag: Tag): ClanMember[] | undefined {
  if (!raw || !Array.isArray(raw.members)) return undefined;
  const want = normalizeTag(clanTag);
  if (raw.tag !== undefined && normalizeTag(raw.tag) !== want) return undefined;
  const byTag = new Map<Tag, ClanMember>();
  for (const m of raw.members) {
    const tag = normalizeTag(str(m?.tag));
    if (!tag || byTag.has(tag)) continue;
    const member: ClanMember = { tag, name: str(m.name) ?? tag, th: int(m.townHallLevel ?? m.townhallLevel) };
    const role = str(m.role);
    if (role) member.role = role;
    byTag.set(tag, member);
  }
  if (!byTag.size) return undefined;
  return [...byTag.values()].sort((a, b) => a.tag.localeCompare(b.tag));
}

/** Current-war pointer from a /v2/war/{tag}/basic payload; undefined when the clan isn't in a war (no opponent). */
export function parseWarPointer(raw: RawClashKingWarPointer | null | undefined): WarPointer | undefined {
  const clan = normalizeTag(str(raw?.clan?.tag));
  const opponent = normalizeTag(str(raw?.opponent?.tag));
  if (!raw || !clan || !opponent || clan === opponent) return undefined;
  const out: WarPointer = { clan: { tag: clan }, opponent: { tag: opponent } };
  const warTag = normalizeTag(str(raw.warTag));
  if (warTag && !isPlaceholderWarTag(warTag)) out.warTag = warTag;
  const type = str(raw.type);
  if (type) out.type = type;
  const prep = parseCocTime(raw.preparationStartTime);
  if (prep) out.preparationStartTime = prep;
  const end = parseCocTime(raw.endTime);
  if (end) out.endTime = end;
  return out;
}

export class ClashKingClient {
  private readonly baseUrl: string;
  private readonly fetchImpl?: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: ClashKingOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? CLASHKING_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  /** All CWL seasons ClashKing has for the clan, newest first. */
  async listSeasons(clanTag: Tag, limit = 200): Promise<ClashKingSeasonSummary[]> {
    const raw = await getJson<RawClashKingSeasonList>(
      `${this.baseUrl}/v2/cwl/${encodeTag(clanTag)}/seasons?limit=${limit}`,
      { fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs },
    );
    return (raw?.items ?? []).map((i) => ({
      season: i.season,
      state: i.state,
      warSize: i.warSize,
      league: i.warLeague,
      rank: i.rank,
      stars: i.stars,
      destruction: i.destruction,
      rounds: i.rounds,
    }));
  }

  /** Raw league group for a season (latest season when omitted). */
  async getGroupRaw(clanTag: Tag, season?: string): Promise<RawLeagueGroup | undefined> {
    const q = season ? `?season=${encodeURIComponent(season)}` : '';
    const raw = await getJson<RawLeagueGroup | null>(`${this.baseUrl}/v2/cwl/${encodeTag(clanTag)}/group${q}`, {
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      allow404: true,
    });
    return raw && Array.isArray(raw.rounds) ? raw : undefined;
  }

  /** Normalized season (wars embedded by ClashKing; in-progress rounds are absent). */
  async getSeason(clanTag: Tag, season?: string): Promise<Season | undefined> {
    const raw = await this.getGroupRaw(clanTag, season);
    return raw ? normalizeGroup(raw, { source: 'clashking', fetchedAt: new Date().toISOString() }) : undefined;
  }

  /** The clan's current member list (GET /v2/clan/{tag}/cached); undefined when unknown (404 or unusable payload). */
  async getClanMembers(clanTag: Tag): Promise<ClanMember[] | undefined> {
    const raw = await getJson<RawClashKingClan | null>(`${this.baseUrl}/v2/clan/${encodeTag(clanTag)}/cached`, {
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      allow404: true,
    });
    return parseClanMembers(raw, clanTag);
  }

  /** The clan's current-war pointer (GET /v2/war/{tag}/basic); undefined when not in a war (or 404). */
  async getWarPointer(clanTag: Tag): Promise<WarPointer | undefined> {
    const raw = await getJson<RawClashKingWarPointer | null>(`${this.baseUrl}/v2/war/${encodeTag(clanTag)}/basic`, {
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      allow404: true,
    });
    return parseWarPointer(raw);
  }
}
