/**
 * Shared pieces of the /cwl handlers.
 *
 * - {@link snapshotView}: a defensive view of the snapshot. Handlers only format data (no dataset rebuilds:
 *   the Workers free plan allows 10 ms of CPU per request), and every optional or newer field may be missing
 *   in an older or partial snapshot, so all lookups go through here with safe defaults.
 * - The standard footer (data age + credits), round status (live / preparation round) and round labels
 *   ("Round 6 vs Asya Hunları (live)"), live data from the official API, season lookup for the `season` option,
 *   membership (players who left the clan are marked "(left)" and are not part of the eligible roster), and
 *   target-guidance tiers.
 */
import type {
  Flag,
  SeasonSummary,
  Snapshot,
  SnapshotPlayer,
  StatBlock,
  StrategyInsights,
  TargetGuidance,
} from '../../core/analytics/types';
import { CONFIG } from '../../core/config';
import { createModel } from '../../core/model';
import { sidesFor } from '../../core/normalize';
import type { Season, Tag, War } from '../../core/types';
import { Limits, truncate, type Embed, type EmbedField } from '../discord';
import { clanTagOf, liveConfigured } from '../env';
import { liveSeasonAgeMs } from '../live';
import { dataFooter, escapeMarkdown, fitLines, isHttpUrl } from '../format';
import { UserError, type BaseContext } from '../router';
import { resolvePlayer, searchPlayers } from './autocomplete';

/** The current-season section (liveRound / prepRound / remainingOpponents / bonus are optional, newer fields). */
export type CurrentSection = NonNullable<Snapshot['current']>;

export interface SnapshotView {
  snapshot: Snapshot;
  generatedAt?: string;
  clanTag: Tag;
  clanName: string;
  eligibleMinTH: number;
  players: SnapshotPlayer[];
  flags: Flag[];
  /** Chronological (oldest first), as in the snapshot. */
  seasons: SeasonSummary[];
  current?: CurrentSection;
  /** Current season id (snapshot.current, else the newest season). */
  currentSeasonId?: string;
  strategy: Partial<StrategyInsights>;
}

const arr = <T>(value: T[] | undefined | null): T[] => (Array.isArray(value) ? value : []);

/** Defensive view of a snapshot; `clanTag` is the Worker's configured clan (CLAN_TAG). */
export function snapshotView(snapshot: Snapshot, clanTag: Tag): SnapshotView {
  const current = snapshot.current && typeof snapshot.current === 'object' ? (snapshot.current as CurrentSection) : undefined;
  const seasons = arr(snapshot.seasons).filter((s) => s && typeof s.id === 'string');
  return {
    snapshot,
    generatedAt: typeof snapshot.generatedAt === 'string' ? snapshot.generatedAt : undefined,
    clanTag,
    clanName: snapshot.clan?.name || CONFIG.clanName,
    eligibleMinTH: snapshot.config?.eligibleMinTH ?? CONFIG.eligibleMinTH,
    players: arr(snapshot.players).filter((p) => p && typeof p.tag === 'string' && typeof p.name === 'string'),
    flags: arr(snapshot.flags),
    seasons,
    current,
    currentSeasonId: current?.season ?? seasons.at(-1)?.id,
    strategy: snapshot.strategy && typeof snapshot.strategy === 'object' ? snapshot.strategy : {},
  };
}

/** The snapshot, or a friendly error the router shows as-is. */
export async function requireSnapshot(ctx: BaseContext): Promise<SnapshotView> {
  const snapshot = await ctx.getSnapshot();
  if (!snapshot) {
    const site = isHttpUrl(ctx.siteUrl) ? ` Meanwhile the dashboard may help: ${ctx.siteUrl}` : '';
    throw new UserError(`Stats are unavailable right now (the dashboard data couldn't be loaded). Please try again in a minute.${site}`);
  }
  return snapshotView(snapshot, clanTagOf(ctx.env));
}

/** Standard footer: data age + credits (with live data: "Live war data", plus its age when it's not fresh). */
export function footer(
  view: Pick<SnapshotView, 'generatedAt'>,
  ctx: Pick<BaseContext, 'now'>,
  opts: { live?: boolean; liveAgeMs?: number } = {},
): NonNullable<Embed['footer']> {
  return { text: dataFooter(view.generatedAt, ctx.now(), opts) };
}

/** Embed url only when it's a real http(s) URL (Discord rejects anything else). */
export function urlField(url: string): { url?: string } {
  return isHttpUrl(url) ? { url } : {};
}

/**
 * Lines as embed fields of at most 1024 characters each: "name", then "name (cont.)". The last allowed
 * field ends with "… +N more" when lines are left over.
 */
export function linesToFields(name: string, lines: readonly string[], maxFields = 3): EmbedField[] {
  const fields: EmbedField[] = [];
  let i = 0;
  while (i < lines.length && fields.length < maxFields) {
    const label = fields.length ? `${name} (cont.)` : name;
    if (fields.length === maxFields - 1) {
      fields.push({ name: label, value: fitLines(lines.slice(i), Limits.fieldValue) });
      break;
    }
    const chunk: string[] = [];
    let length = 0;
    while (i < lines.length) {
      const line = truncate(lines[i]!, Limits.fieldValue);
      const add = (chunk.length ? 1 : 0) + line.length;
      if (chunk.length && length + add > Limits.fieldValue) break;
      chunk.push(line);
      length += add;
      i++;
    }
    fields.push({ name: label, value: chunk.join('\n') });
  }
  return fields;
}

/**
 * Keep fields (in order) while their total text fits `budget` characters (the 6000-per-message cap minus the
 * rest of the embed). The first field that doesn't fit is cut on a line boundary with "… +N more" when a
 * useful part fits; later fields are dropped. For plain line lists only (not code blocks).
 */
export function fitFields(fields: readonly EmbedField[], budget: number): EmbedField[] {
  const out: EmbedField[] = [];
  let used = 0;
  for (const f of fields) {
    const size = f.name.length + f.value.length;
    if (used + size <= budget) {
      out.push(f);
      used += size;
      continue;
    }
    const room = budget - used - f.name.length;
    if (room >= 80) out.push({ ...f, value: fitLines(f.value.split('\n'), room) });
    break;
  }
  return out;
}

const SEVERITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2, info: 3 };

/**
 * One flag per attack: a 1★ overreach is both an "overreach" and a "low star" flag — keep the most severe
 * (flags without an attack id are all kept). Order is preserved.
 */
export function dedupeFlags(flags: readonly Flag[]): Flag[] {
  const best = new Map<string, Flag>();
  for (const f of flags) {
    if (!f.attackId) continue;
    const prev = best.get(f.attackId);
    if (!prev || (SEVERITY_RANK[f.severity] ?? 9) < (SEVERITY_RANK[prev.severity] ?? 9)) best.set(f.attackId, f);
  }
  return flags.filter((f) => !f.attackId || best.get(f.attackId) === f);
}

// ───────────────────────────── Players & stats ─────────────────────────────

/** A stat block's attack count (0 when the block is missing). */
export function attacksOf(block: StatBlock | undefined): number {
  return block && Number.isFinite(block.attacks) ? block.attacks : 0;
}

/** Marker shown after the name of a player who left the clan. */
export const LEFT_MARKER = '(left)';

/** True when the data says the player left the clan (inClan === false; undefined = unknown, still counted). */
export function isFormerMember(p: { inClan?: boolean } | undefined | null): boolean {
  return p?.inClan === false;
}

/** "Name (left)" for a former member, else the name; markdown-escaped unless `plain`. */
export function memberName(name: string, p: { inClan?: boolean } | undefined | null, opts: { plain?: boolean } = {}): string {
  const shown = opts.plain ? name : md(name);
  return isFormerMember(p) ? `${shown} ${LEFT_MARKER}` : shown;
}

/** Eligible players of the current roster (TH >= eligibleMinTH), without players who left the clan. */
export function eligibleRoster(view: SnapshotView): SnapshotPlayer[] {
  return view.players.filter((p) => p.inCurrentRoster && !isFormerMember(p) && (p.th ?? 0) >= view.eligibleMinTH);
}

/** Player by tag. */
export function playerByTag(view: SnapshotView, tag: Tag): SnapshotPlayer | undefined {
  return view.players.find((p) => p.tag === tag);
}

/**
 * Text the user typed, echoed safely in a reply: an inline code span (no markdown, links, mentions or timestamps
 * render inside it), single-line, backticks replaced, cut to `max` characters. Anyone can type anything into an
 * option (Discord doesn't force a suggestion), so raw input must never reach a public embed as markdown — e.g.
 * "[Claim medals](https://…)" would otherwise become a masked link posted by the bot.
 */
export function quoteInput(input: string, max = 60): string {
  const cut = truncate(input.replace(/[\r\n\t]+/g, ' ').trim(), max);
  return `\`${cut.replaceAll('`', 'ˋ') || ' '}\``;
}

/**
 * Resolve a `player` option (tag from autocomplete, exact name, or an unambiguous part of a name).
 * @throws UserError for no match / several matches, with suggestions (the input is echoed as inline code)
 */
export function findPlayer(view: SnapshotView, input: string): SnapshotPlayer {
  const raw = input.trim();
  if (!raw) throw new UserError('Pick a player from the suggestions (name or tag, e.g. #JPYJVQYG).');
  const found = resolvePlayer(view.players, raw);
  if (found) return found;
  const matches = searchPlayers(view.players, raw, 6);
  if (matches.length === 1) return matches[0]!;
  const shown = quoteInput(raw);
  if (matches.length > 1) {
    throw new UserError(`Several players match ${shown}: ${matches.map((p) => md(p.name)).join(', ')}. Pick one from the suggestions.`);
  }
  throw new UserError(`No player matches ${shown}. Pick a name from the suggestions, or use a player tag like #JPYJVQYG.`);
}

/** Markdown-safe name for descriptions and fields. */
export function md(name: string): string {
  return escapeMarkdown(name);
}

/** Win/loss phrase: "Won 42–38", "Lost 36–40", "Tied 40–40", "In progress 25–22", "Preparation". */
export function resultLabel(result: string | undefined, ours: number, theirs: number): string {
  switch (result) {
    case 'win':
      return `Won ${ours}–${theirs}`;
    case 'loss':
      return `Lost ${ours}–${theirs}`;
    case 'tie':
      return `Tied ${ours}–${theirs}`;
    case 'preparation':
      return 'Preparation day';
    default:
      return `In progress ${ours}–${theirs}`;
  }
}

/** Compact season id for tables: "2026-12-01" → "26-12-01", "2025-12" → "25-12". */
export function shortSeason(id: string): string {
  return id.replace(/^20(\d\d)-/, '$1-');
}

// ───────────────────────────── Rounds & live data ─────────────────────────────

export interface RoundStatus {
  /** Round in battle day (schedule-based liveRound, else the snapshot's battle-day war). */
  liveRound?: number;
  /** Round in preparation. */
  prepRound?: number;
  /** Highest round with a stored ended war. */
  lastEndedRound?: number;
}

export function roundStatus(view: SnapshotView): RoundStatus {
  const c = view.current;
  if (!c) return {};
  const ended = arr(c.wars).filter((w) => w.state === 'warEnded');
  const validRound = (r: unknown) => (typeof r === 'number' && r >= 1 && r <= 7 ? r : undefined);
  return {
    liveRound: validRound(c.liveRound) ?? validRound(c.battleWar?.round),
    prepRound: validRound(c.prepRound) ?? validRound(c.prepWar?.round),
    lastEndedRound: ended.length ? Math.max(...ended.map((w) => w.round)) : undefined,
  };
}

export interface LiveState {
  /** COC_API_TOKEN is set on the Worker. */
  configured: boolean;
  /** Fetched successfully (configured and in CWL). */
  available: boolean;
  /** Our wars this CWL from the official API, by round. */
  wars: War[];
  /** Season id to use for dashboard links (the snapshot's id when it's the same CWL). */
  seasonId?: string;
  /**
   * Age of the live data in ms, when known. Normally under a minute; more means a refresh failed and the last good
   * data (at most a few minutes old) is shown — the footer then says how old it is.
   */
  ageMs?: number;
}

/** Live wars from the official API (via ctx.getLiveSeason), when configured. Never throws. */
export async function loadLive(ctx: BaseContext, view: SnapshotView): Promise<LiveState> {
  if (!liveConfigured(ctx.env)) return { configured: false, available: false, wars: [] };
  let season: Season | undefined;
  try {
    season = await ctx.getLiveSeason();
  } catch {
    season = undefined;
  }
  if (!season) return { configured: true, available: false, wars: [] };
  const wars = arr(season.wars)
    .filter((w) => sidesFor(w, view.clanTag))
    .sort((a, b) => a.round - b.round);
  const known = new Set(arr(view.current?.wars).map((w) => w.warTag));
  const sameCwl = view.current && view.current.state !== 'ended' && (wars.some((w) => known.has(w.warTag)) || known.size === 0);
  const ageMs = liveSeasonAgeMs(season);
  return { configured: true, available: true, wars, seasonId: sameCwl ? view.current?.season : season.id, ...(ageMs !== undefined ? { ageMs } : {}) };
}

/**
 * "Round 6 vs Asya Hunları (live) · Round 7 vs Dutch Loyality (prep) — live data isn't configured (see /cwl help)."
 * style notice (see {@link roundLabel}), or undefined when no round is in progress or live data is available.
 * Without `view` the opponents are left out ("Round 6 (live) · Round 7 (prep) — …").
 */
export function liveNotice(live: LiveState, status: RoundStatus, view?: SnapshotView): string | undefined {
  const rounds = [status.liveRound, status.prepRound].filter((r): r is number => r !== undefined);
  if (!rounds.length || (live.configured && live.available)) return undefined;
  const labels = rounds.map((r) => (view ? roundLabel(view, r, status) : `Round ${r} (${roundPhase(status, r)})`)).join(' · ');
  if (!live.configured) return `${labels} — live data isn't configured (see /cwl help).`;
  return `${labels} — live data couldn't be loaded right now; showing stored data.`;
}

type RemainingOpponent = NonNullable<CurrentSection['remainingOpponents']>[number];

/** Group clans still to play (snapshot.current.remainingOpponents), [] when unknown. */
export function remainingOpponents(view: SnapshotView): RemainingOpponent[] {
  return arr(view.current?.remainingOpponents).filter((o) => o && typeof o.name === 'string');
}

/** Opponent of a round that isn't finished, from remainingOpponents[].round (when the data knows it). */
export function opponentForRound(view: SnapshotView, round: number): string | undefined {
  return remainingOpponents(view).find((o) => o.round === round)?.name;
}

/**
 * Remaining opponents whose round isn't known, as "Asya Hunları and Dutch Loyality" (markdown-escaped
 * unless `plain`); undefined when there are none.
 */
export function unplacedOpponentNames(view: SnapshotView, opts: { plain?: boolean } = {}): string | undefined {
  const names = remainingOpponents(view)
    .filter((o) => o.round === undefined)
    .map((o) => (opts.plain ? o.name : md(o.name)));
  if (!names.length) return undefined;
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** 'live' for the round on battle day, 'prep' for the round in preparation, else undefined. */
export function roundPhase(status: RoundStatus, round: number): 'live' | 'prep' | undefined {
  return round === status.liveRound ? 'live' : round === status.prepRound ? 'prep' : undefined;
}

/**
 * "Round 6 vs Asya Hunları (live)", "Round 7 vs Dutch Loyality (prep)", "Round 7 vs Dutch Loyality" or "Round 7":
 * the opponent from remainingOpponents[].round when known, the phase from {@link roundStatus}. The name is
 * markdown-escaped unless `plain` (titles), and bold with `bold`.
 */
export function roundLabel(view: SnapshotView, round: number, status: RoundStatus = roundStatus(view), opts: { plain?: boolean; bold?: boolean } = {}): string {
  const opponent = opponentForRound(view, round);
  const name = opponent === undefined ? undefined : opts.plain ? opponent : md(opponent);
  const phase = roundPhase(status, round);
  return `Round ${round}${name ? ` vs ${opts.bold ? `**${name}**` : name}` : ''}${phase ? ` (${phase})` : ''}`;
}

// ───────────────────────────── Seasons ─────────────────────────────

/**
 * Resolve the `season` option: exact id, else a unique prefix ("2026-11" → "2026-11-02").
 * @throws UserError for unknown or ambiguous input
 */
export function resolveSeason(view: SnapshotView, input: string): SeasonSummary {
  const q = input.trim().toLowerCase();
  const exact = view.seasons.find((s) => s.id.toLowerCase() === q);
  if (exact) return exact;
  const prefix = view.seasons.filter((s) => s.id.toLowerCase().startsWith(q));
  if (prefix.length === 1) return prefix[0]!;
  const recent = view.seasons
    .slice(-4)
    .reverse()
    .map((s) => `\`${s.id}\``)
    .join(', ');
  if (prefix.length > 1) throw new UserError(`${quoteInput(input)} matches several seasons (${prefix.map((s) => `\`${s.id}\``).join(', ')}). Pick one from the list.`);
  throw new UserError(`No stored season ${quoteInput(input)}. Recent seasons: ${recent || 'none yet'}.`);
}

// ───────────────────────────── Target guidance tiers ─────────────────────────────

export type Tier = TargetGuidance['tier'];
export const TIERS: readonly Tier[] = ['anchor', 'flex', 'support', 'unproven'];

export interface TierEntry {
  tag: Tag;
  name: string;
  th: number;
  tier: Tier;
  /** P(3★) vs a top-3 same-TH base. */
  pTop3: number;
  /** P(3★) vs a typical same-TH base. */
  pSameTH: number;
  pBottom3?: number;
  pLowerTH?: number;
  advice?: string;
}

export interface Guidance {
  entries: TierEntry[];
  /** True when estimated here from ratings because the snapshot has no targetGuidance yet. */
  derived: boolean;
  /** Average attacker's P(3★) vs an average same-TH base, when known. */
  leagueAvg?: number;
}

/** Estimated anchor cut: a rating at least this (and ≥ 10 points above the league average). */
const DERIVED_ANCHOR_TOP = 0.78;

/**
 * Target-guidance tiers for the eligible roster: snapshot.strategy.targetGuidance when present; otherwise
 * estimated from the ratings (anchor = high rating, support = below an average attacker, unproven = low confidence,
 * flex = the rest; `derived`, and every odds field is then the rating). Players who left the clan are left out.
 */
export function guidanceTiers(view: SnapshotView): Guidance {
  const left = new Set(view.players.filter(isFormerMember).map((p) => p.tag));
  const given = arr(view.strategy.targetGuidance).filter((g) => g && TIERS.includes(g.tier) && !left.has(g.tag));
  if (given.length) {
    return {
      entries: given.map((g) => ({
        tag: g.tag,
        name: g.name,
        th: g.th,
        tier: g.tier,
        pTop3: g.pTop3,
        pSameTH: g.pSameTH,
        pBottom3: g.pBottom3,
        pLowerTH: g.pLowerTH,
        advice: g.advice,
      })),
      derived: false,
      leagueAvg: given.find((g) => Number.isFinite(g.pLeagueAvg))?.pLeagueAvg,
    };
  }
  const roster = eligibleRoster(view).filter((p) => p.rating && Number.isFinite(p.rating.xTriple));
  if (!roster.length) return { entries: [], derived: true };
  const leagueAvg = averageAttackerOdds(view, roster[0]!.th) ?? median(roster.map((p) => p.rating.xTriple));
  const anchorCut = Math.max(DERIVED_ANCHOR_TOP, leagueAvg + 0.1);
  const entries = roster.map((p): TierEntry => {
    // The rating (mirror spot) stands in for every kind of base; xTripleTop is the same number, so it isn't used.
    const pTop3 = p.rating.xTriple;
    const pSameTH = p.rating.xTriple;
    const tier: Tier = p.rating.confidence === 'low' ? 'unproven' : pTop3 >= anchorCut ? 'anchor' : pSameTH < leagueAvg - 0.02 ? 'support' : 'flex';
    return { tag: p.tag, name: p.name, th: p.th, tier, pTop3, pSameTH };
  });
  entries.sort((a, b) => b.pTop3 - a.pTop3 || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, derived: true, leagueAvg };
}

/**
 * Entries of one tier in display order. Support hitters go weakest first (lowest odds on a same-TH base): a
 * lower-TH or bottom base adds the most 3★ probability for them, and the stronger ones stay free for same-TH bases —
 * the same order as the TH-gap recommendation of /cwl strategy. Other tiers keep the guidance order (best first).
 */
export function tierMembers(entries: readonly TierEntry[], tier: Tier): TierEntry[] {
  const list = entries.filter((e) => e.tier === tier);
  if (tier !== 'support') return list;
  return [...list].sort((a, b) => a.pSameTH - b.pSameTH || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
}

/**
 * "on a TH18" when every entry has the same TH (one TH below theirs), else undefined (label each one instead).
 */
export function lowerTHLabel(entries: readonly Pick<TierEntry, 'th'>[]): string | undefined {
  const ths = new Set(entries.map((e) => e.th));
  const [th] = [...ths];
  return ths.size === 1 && typeof th === 'number' && Number.isFinite(th) ? `on a TH${th - 1}` : undefined;
}

/** Model odds of an average attacker vs an average same-TH base (undefined if the model can't be built). */
function averageAttackerOdds(view: SnapshotView, th: number): number | undefined {
  try {
    if (!view.snapshot.model) return undefined;
    const x = createModel(view.snapshot.model).rating('#0', th).xTriple;
    return Number.isFinite(x) ? x : undefined;
  } catch {
    return undefined;
  }
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  if (!s.length) return 0.7;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
