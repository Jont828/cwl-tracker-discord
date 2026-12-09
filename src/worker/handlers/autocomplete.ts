/**
 * Autocomplete providers: players (also used to resolve a typed player option in handlers; works on any
 * list shaped like Snapshot.players) and stored seasons (the `season` option of /cwl war and /cwl review).
 */
import type { SeasonSummary, SnapshotPlayer } from '../../core/analytics/types';
import { normalizeTag } from '../../core/tags';
import { Limits, truncate, type AutocompleteChoice } from '../discord';
import type { AutocompleteHandler } from '../router';

/** The player fields search needs; SnapshotPlayer satisfies it. */
export interface PlayerLike {
  tag: string;
  name: string;
  th?: number;
  inCurrentRoster?: boolean;
  /** false = left the clan (marked "(left)" and listed after current members). */
  inClan?: boolean;
  rating?: { xTriple?: number };
}

/** Tag alphabet (plus the letter O, which players type for 0). */
const TAG_LIKE = /^#?[0289PYLQGRJCUVO]{3,}$/i;

/** Match quality: lower is better; undefined = no match. */
function matchTier(p: PlayerLike, q: string, tagQuery: string | undefined): number | undefined {
  const name = p.name.toLowerCase();
  if (name === q || (tagQuery && p.tag === `#${tagQuery}`)) return 0;
  // Name or word prefix ("thanatos" → "Lord Thanatos", "ThanatosKorgano"): roster + strength break the tie.
  if (name.split(/[\s._\-|]+/).some((word) => word.startsWith(q)) || name.startsWith(q)) return 1;
  if (name.includes(q)) return 2;
  if (tagQuery && p.tag.includes(tagQuery)) return 3;
  return undefined;
}

/** Locale-independent string order (same result in Node, Workers and browsers). */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStrength(a: PlayerLike, b: PlayerLike): number {
  return (
    Number(a.inClan === false) - Number(b.inClan === false) ||
    Number(b.inCurrentRoster ?? false) - Number(a.inCurrentRoster ?? false) ||
    (b.rating?.xTriple ?? -1) - (a.rating?.xTriple ?? -1) ||
    compareText(a.name.toLowerCase(), b.name.toLowerCase()) ||
    compareText(a.tag, b.tag)
  );
}

/**
 * Players matching `query` (case-insensitive substring of the name, or part of the tag), best first:
 * exact > name/word prefix > substring > tag; ties: clan members before former members, then current roster,
 * then strongest.
 * An empty query lists the current roster first, strongest first.
 */
export function searchPlayers<P extends PlayerLike>(players: readonly P[], query: string, limit: number = Limits.choices): P[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...players].sort(compareStrength).slice(0, limit);
  const tagQuery = TAG_LIKE.test(q) ? normalizeTag(q).slice(1) : undefined;
  const scored: { p: P; tier: number }[] = [];
  for (const p of players) {
    const tier = matchTier(p, q, tagQuery);
    if (tier !== undefined) scored.push({ p, tier });
  }
  scored.sort((a, b) => a.tier - b.tier || compareStrength(a.p, b.p));
  return scored.slice(0, limit).map((s) => s.p);
}

/**
 * Resolve what the user submitted for a player option: a tag (what autocomplete fills in), an exact
 * name, or an unambiguous partial name. undefined when nothing (or more than one player) matches.
 */
export function resolvePlayer<P extends PlayerLike>(players: readonly P[], input: string): P | undefined {
  const raw = input.trim();
  if (!raw) return undefined;
  const tag = normalizeTag(raw);
  const byTag = players.find((p) => p.tag === tag);
  if (byTag) return byTag;
  const lower = raw.toLowerCase();
  const exact = players.filter((p) => p.name.toLowerCase() === lower);
  if (exact.length) return [...exact].sort(compareStrength)[0];
  const partial = players.filter((p) => p.name.toLowerCase().includes(lower));
  return partial.length === 1 ? partial[0] : undefined;
}

/** Autocomplete choice for a player: "Lord Thanatos · TH19 · #JPYJVQYG" (former members "Name (left) · …") → value "#JPYJVQYG". */
export function playerChoice(p: PlayerLike): AutocompleteChoice {
  const parts = [p.inClan === false ? `${p.name} (left)` : p.name, ...(p.th ? [`TH${p.th}`] : []), p.tag];
  return { name: truncate(parts.join(' · '), Limits.choiceName), value: p.tag };
}

/** Players whose tag and name are strings (a corrupted or foreign snapshot can't produce invalid choices). */
export function validPlayers<P extends PlayerLike>(players: unknown): P[] {
  return (Array.isArray(players) ? (players as P[]) : []).filter((p) => !!p && typeof p.tag === 'string' && !!p.tag && typeof p.name === 'string');
}

/** Suggest players from the snapshot (current roster first). No snapshot → no suggestions. */
export const playerAutocomplete: AutocompleteHandler = async (ctx) => {
  const snapshot = await ctx.getSnapshot();
  const players = validPlayers<SnapshotPlayer>(snapshot?.players);
  return searchPlayers(players, ctx.query).map(playerChoice);
};

/** The season fields search needs; SeasonSummary satisfies it. */
export interface SeasonLike {
  id: string;
  index?: number;
  startTime?: string;
  league?: { name?: string };
  rank?: number;
  wins?: number;
  losses?: number;
  ties?: number;
}

/**
 * Seasons matching `query` (substring of the id or league name, case-insensitive), newest first.
 * Input order is chronological (Snapshot.seasons); ids are not sortable as strings.
 */
export function searchSeasons<S extends SeasonLike>(seasons: readonly S[], query: string, limit: number = Limits.choices): S[] {
  const q = query.trim().toLowerCase();
  const newestFirst = seasons.map((s, i) => ({ s, i })).sort((a, b) => (b.s.index ?? b.i) - (a.s.index ?? a.i));
  return newestFirst
    .filter(({ s }) => !q || s.id.toLowerCase().includes(q) || (s.league?.name ?? '').toLowerCase().includes(q))
    .slice(0, limit)
    .map(({ s }) => s);
}

const ordinalSuffix = (n: number) => {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
};

/** Autocomplete choice for a season: "2026-11-02 · Champion League II · 7th, 2W 5L" → value "2026-11-02". */
export function seasonChoice(s: SeasonLike): AutocompleteChoice {
  const record = s.wins !== undefined && s.losses !== undefined ? `${s.wins}W ${s.losses}L${s.ties ? ` ${s.ties}T` : ''}` : '';
  const placing = [s.rank ? ordinalSuffix(s.rank) : '', record].filter(Boolean).join(', ');
  const parts = [s.id, ...(s.league?.name ? [s.league.name] : []), ...(placing ? [placing] : [])];
  return { name: truncate(parts.join(' · '), Limits.choiceName), value: s.id };
}

/** Suggest stored seasons from the snapshot, newest first (seasons whose id isn't a string are skipped). */
export const seasonAutocomplete: AutocompleteHandler = async (ctx) => {
  const snapshot = await ctx.getSnapshot();
  const seasons: readonly SeasonSummary[] = (Array.isArray(snapshot?.seasons) ? snapshot.seasons : []).filter(
    (s) => !!s && typeof s.id === 'string' && !!s.id,
  );
  return searchSeasons(seasons, ctx.query).map(seasonChoice);
};
