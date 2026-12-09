/**
 * Builds the analytics bundle consumed by the website and the Discord bot.
 * Pure and runtime-agnostic: the Node script (scripts/build-snapshot.ts) does the file I/O.
 *
 * Output files (relative to the site root):
 *   data/snapshot.json            Snapshot          (compact; the bot loads this)
 *   data/manifest.json            SiteManifest      (season ids + player tags of the detail files)
 *   data/seasons/<seasonId>.json  SeasonDetail      (website season/war pages)
 *   data/players/<tag w/o #>.json PlayerDetail      (website player pages)
 *
 * Current-season round status: ClashKing only stores ENDED wars (~30–75 min after they end), so without
 * live data (official API → data/live.json) the in-progress rounds are inferred from the schedule — see
 * inferRoundStatus().
 *
 * Clan metadata (optional, data/meta.json from the collector — see ClanMeta): the current member list sets
 * PlayerSummary.inClan (and a newer TH), keeps players who left out of the lineup pool and orders the players; the
 * current-war pointer names the opponent of its round in remainingOpponents.
 *
 * A season counts as final only once it has ended AND every war of it is stored (Standings.partial, from
 * missingWars()): until then the bonus recommendation is not final and says "data incomplete".
 */
import { computeBonusRecommendation } from './analytics/bonus';
import { buildDataset } from './analytics/dataset';
import { computeFlags } from './analytics/flags';
import { computeStandings, warOutcome } from './analytics/standings';
import { computePlayerSummaries } from './analytics/stats';
import { computeStrategyInsights } from './analytics/strategy';
import { resolveThresholds } from './analytics/thresholds';
import type {
  AttackRecord,
  Dataset,
  Flag,
  FlagThresholds,
  LineupEntry,
  ModelParams,
  PlayerDetail,
  PlayerSummary,
  RatingModel,
  SeasonDetail,
  SeasonSummary,
  SiteManifest,
  Snapshot,
  SnapshotPlayer,
  Standings,
  WarAttackRow,
  WarDetail,
  WarReview,
  WarSummary,
} from './analytics/types';
import { createModel, fitModel, pruneModelParams } from './model';
import { mergeSeasons, roundRobinRounds, sameSeason, sidesFor, sortSeasonsChronologically } from './normalize';
import { CWL_ROUNDS, recommendLineup, type LineupMode } from './planner/lineup';
import { buildWarPlan } from './planner/plan';
import { reviewWar } from './planner/review';
import type { ClanMember, WarPointer } from './sources/clashking';
import { isPlaceholderWarTag, normalizeTag } from './tags';
import { toMs } from './time';
import type { Season, Tag, War, WarSide, WarState } from './types';

/** Defenses kept in each players/<tag>.json (newest first); the summary's defense stats are computed from all. */
export const PLAYER_DETAIL_DEFENSES = 30;

/**
 * Clan metadata the collector saves in data/meta.json (not committed; every `npm run collect` rewrites it).
 * Each part is absent when its fetch failed.
 */
export interface ClanMeta {
  /** When the collector fetched it (ISO). */
  fetchedAt: string;
  /** The clan's current members (ClashKing /v2/clan/{tag}/cached). */
  members?: ClanMember[];
  /** The clan's current war (ClashKing /v2/war/{tag}/basic); during CWL usually the round in preparation. */
  warPointer?: WarPointer;
}

export interface BuildSnapshotInput {
  /** Stored history (any order). */
  seasons: Season[];
  /** Optional live copy of the current season from the official API (in-progress wars). */
  live?: Season;
  clanTag: Tag;
  clanName: string;
  eligibleMinTH: number;
  siteUrl: string;
  /** ISO timestamp used for generatedAt / model fittedAt / plan generatedAt / round inference. */
  now: string;
  thresholds?: Partial<FlagThresholds>;
  /** Seasons (most recent) for which war reviews are computed and attached (default: all). */
  reviewSeasons?: number;
  /** Lineup mode for the next lineup decision (default 'auto'). */
  lineupMode?: LineupMode;
  /**
   * Pre-fitted model parameters for exactly these seasons (+ live), e.g. from an earlier build. Skips the fit;
   * meant for tests and tools. Default: fit here.
   */
  modelParams?: ModelParams;
  /** Optional clan metadata from the collector (data/meta.json): current members + current-war pointer. */
  meta?: ClanMeta;
}

export interface BuildSnapshotOutput {
  snapshot: Snapshot;
  seasonDetails: SeasonDetail[];
  playerDetails: PlayerDetail[];
  manifest: SiteManifest;
}

/** Index in `seasons` of the stored season the live copy belongs to (same id or overlapping war tags), else -1. */
function liveSeasonIndex(seasons: Season[], live: Season): number {
  return seasons.findIndex((s) => sameSeason(s, live));
}

/** Merge the live season into history (matched by id or overlapping war tags). */
export function mergeLive(seasons: Season[], live: Season | undefined): Season[] {
  if (!live) return seasons;
  const idx = liveSeasonIndex(seasons, live);
  if (idx < 0) return [...seasons, live];
  const out = [...seasons];
  out[idx] = mergeSeasons(seasons[idx]!, { ...live, id: seasons[idx]!.id });
  return out;
}

export function warResult(war: War, ourSide: 0 | 1): WarSummary['result'] {
  if (war.state === 'preparation') return 'preparation';
  if (war.state !== 'warEnded') return 'inProgress';
  const { winner } = warOutcome(war);
  return winner === null ? 'tie' : winner === ourSide ? 'win' : 'loss';
}

export function warSummary(war: War, clanTag: Tag): WarSummary | undefined {
  const s = sidesFor(war, clanTag);
  if (!s) return undefined;
  const ourSide: 0 | 1 = war.sides[0].tag === s.us.tag ? 0 : 1;
  return {
    warTag: war.warTag,
    season: war.season,
    round: war.round,
    state: war.state,
    startTime: war.startTime,
    endTime: war.endTime,
    opponent: { tag: s.them.tag, name: s.them.name, badgeUrl: s.them.badgeUrl },
    ourStars: s.us.stars,
    theirStars: s.them.stars,
    ourDestruction: s.us.destruction,
    theirDestruction: s.them.destruction,
    ourAttacksUsed: s.us.attacksUsed,
    theirAttacksUsed: s.them.attacksUsed,
    teamSize: war.teamSize,
    result: warResult(war, ourSide),
  };
}

// ───────────────────────────── round status ─────────────────────────────

export type RoundPhase = 'preparation' | 'inWar' | 'ended';

export interface RoundStatus {
  /** Round on battle day, if any. */
  liveRound?: number;
  /** Round in preparation, if any. */
  prepRound?: number;
  /** Our rounds that are over but whose war isn't stored yet (ClashKing lag). */
  pendingRounds: number[];
  /** Next lineup decision: the round in preparation, else the next unscheduled round; undefined when none is left. */
  lineupRound?: number;
  lineupRoundStatus?: 'preparation' | 'upcoming';
  /** Phase per scheduled round (1-based). */
  phases: Record<number, RoundPhase>;
  /** Rounds whose phase comes from our actual war (stored or live) rather than inference. */
  actual: number[];
}

const DAY_MS = 86_400_000;
const STATE_RANK: Record<WarState, number> = { unknown: 0, notInWar: 0, preparation: 1, inWar: 2, warEnded: 3 };
const phaseOf = (s: WarState): RoundPhase | undefined =>
  s === 'warEnded' ? 'ended' : s === 'inWar' ? 'inWar' : s === 'preparation' ? 'preparation' : undefined;

/**
 * The next round's war tags can appear up to ~2.4h after a round's battle day starts (10 of 242 stored transitions
 * were > 20 min late, the worst 142 min): a round whose predecessor ended less than this long ago (by the clock) is
 * taken to be on battle day even though the round after it isn't listed yet.
 */
const MAX_LISTING_LAG_MS = 3 * 3_600_000;

/** The collector's current-war pointer as a clock anchor: its round and preparation start (ms). */
interface RoundPin {
  round: number;
  prepStart: number;
}

/**
 * Where each round of the season stands at `now`, from our wars (stored or live) where present, else inferred:
 * - another group war of the round has ended / is live → same phase for ours (all wars of a round run together);
 * - the collector's current-war pointer (`pointer`, data/meta.json) pins its round by the clock: preparation from its
 *   preparationStartTime, battle day 24h later, over 24h after that (rounds can start ~2h late, so the schedule alone
 *   can't tell a delayed preparation day from a battle day); later rounds are timed from it too;
 * - a round's battle day starts when the next round's preparation starts (that's when its war tags appear), so
 *   with rounds 1..k scheduled (k < 7): round k is in preparation, round k-1 on battle day, earlier rounds are over
 *   (unless round k-1 is known to be over — or the clock says it ended within MAX_LISTING_LAG_MS: then round k is on
 *   battle day and the next round just isn't listed yet);
 * - with all 7 scheduled, round 7 is in preparation or on battle day: decided by round 6's known phase, else by
 *   the clock — each round runs one day after the previous one, anchored on the latest ended war's end time (or the
 *   pointer's round) — else preparation (the typical mid-CWL state).
 */
export function inferRoundStatus(season: Season, clanTag: Tag, now: string, pointer?: WarPointer): RoundStatus {
  const us = normalizeTag(clanTag);
  const ours = new Map<number, War>();
  for (const w of season.wars) {
    if (!sidesFor(w, us)) continue;
    const prev = ours.get(w.round);
    if (!prev || STATE_RANK[w.state] > STATE_RANK[prev.state]) ours.set(w.round, w);
  }
  const scheduled = new Set<number>();
  season.rounds.forEach((r, i) => {
    if (r.warTags.some((t) => !isPlaceholderWarTag(t))) scheduled.add(i + 1);
  });
  for (const w of season.wars) if (w.round >= 1) scheduled.add(w.round);
  const totalRounds = Math.max(season.rounds.length || CWL_ROUNDS, ...scheduled);
  const maxScheduled = Math.max(0, ...scheduled);

  const phases: Record<number, RoundPhase> = {};
  const actual: number[] = [];
  for (const [r, w] of ours) {
    const p = phaseOf(w.state);
    if (p) {
      phases[r] = p;
      actual.push(r);
    }
  }
  // Group evidence: the most advanced known state among the round's other wars.
  for (const r of scheduled) {
    if (phases[r]) continue;
    const states = season.wars.filter((w) => w.round === r).map((w) => w.state);
    const best = states.sort((a, b) => STATE_RANK[b] - STATE_RANK[a])[0];
    const p = best ? phaseOf(best) : undefined;
    if (p) phases[r] = p;
  }

  // The current-war pointer: its round's phase by the clock (unless our war's actual state is known).
  const t = toMs(now);
  const fromPointer = season.state === 'ended' ? undefined : pointerRound(season, us, pointer);
  const prepStart = toMs(pointer?.preparationStartTime);
  const pin: RoundPin | undefined = fromPointer && Number.isFinite(prepStart) ? { round: fromPointer.round, prepStart } : undefined;
  if (pin && Number.isFinite(t) && !phases[pin.round]) {
    phases[pin.round] = t < pin.prepStart + DAY_MS ? 'preparation' : t < pin.prepStart + 2 * DAY_MS ? 'inWar' : 'ended';
  }

  if (season.state === 'ended') {
    for (const r of scheduled) phases[r] ??= 'ended';
  } else if (maxScheduled > 0) {
    for (const r of scheduled) if (r < maxScheduled - 1) phases[r] ??= 'ended';
    const top = maxScheduled;
    const below = top - 1;
    if (!phases[top]) {
      const belowEnd = below >= 1 ? clockTimes(season, below, pin)?.end : undefined;
      // Round `top`'s battle day starts when round `below` ends.
      if (below >= 1 && phases[below] === 'ended') phases[top] = clockPhase(season, top, now, pin) === 'ended' ? 'ended' : 'inWar';
      else if (below >= 1 && (phases[below] === 'inWar' || phases[below] === 'preparation')) phases[top] = 'preparation';
      // `below` just ended by the clock (not stored yet): `top` is on battle day, the next round's tags are just late.
      else if (belowEnd !== undefined && Number.isFinite(t) && t >= belowEnd && t - belowEnd <= MAX_LISTING_LAG_MS) phases[top] = 'inWar';
      // The next round isn't scheduled yet, so `top` can't have reached battle day.
      else if (top < totalRounds) phases[top] = 'preparation';
      else phases[top] = clockPhase(season, top, now, pin) ?? 'preparation';
    }
    if (below >= 1 && !phases[below]) {
      // `top` in preparation means `below` is on battle day — unless the clock says `below` just ended (top's
      // preparation started late). Long past its clock end, trust the schedule (it may be stale).
      const end = clockTimes(season, below, pin)?.end;
      const justEnded = end !== undefined && Number.isFinite(t) && t >= end && t - end <= MAX_LISTING_LAG_MS;
      phases[below] = phases[top] === 'preparation' && !justEnded ? 'inWar' : 'ended';
    }
  }

  const roundsIn = (p: RoundPhase) =>
    Object.entries(phases)
      .filter(([, x]) => x === p)
      .map(([r]) => Number(r))
      .sort((a, b) => a - b);
  const liveRound = roundsIn('inWar').at(-1);
  const prepRound = roundsIn('preparation').at(-1);
  const pendingRounds = roundsIn('ended').filter((r) => ours.get(r)?.state !== 'warEnded');

  const status: RoundStatus = { pendingRounds, phases, actual: actual.sort((a, b) => a - b) };
  if (liveRound !== undefined) status.liveRound = liveRound;
  if (prepRound !== undefined) status.prepRound = prepRound;
  if (prepRound !== undefined) {
    status.lineupRound = prepRound;
    status.lineupRoundStatus = 'preparation';
  } else if (season.state !== 'ended') {
    const last = Math.max(maxScheduled, liveRound ?? 0);
    if (last < totalRounds) {
      status.lineupRound = last + 1;
      status.lineupRoundStatus = 'upcoming';
    }
  }
  return status;
}

/**
 * Estimated battle-day start and end of `round` (ms): one day after the previous round, anchored on the latest ended
 * war of an earlier round, or on the pointer's round when that is earlier and later in time (a delayed round delays
 * every round after it). Undefined without an anchor.
 */
function clockTimes(season: Season, round: number, pin?: RoundPin): { battleStart: number; end: number } | undefined {
  let battleStart: number | undefined;
  for (const w of season.wars) {
    const end = toMs(w.endTime);
    if (w.state !== 'warEnded' || !Number.isFinite(end) || w.round >= round) continue;
    const start = end + (round - w.round - 1) * DAY_MS;
    if (battleStart === undefined || start > battleStart) battleStart = start;
  }
  if (pin && pin.round <= round) {
    const start = pin.prepStart + DAY_MS + (round - pin.round) * DAY_MS;
    if (battleStart === undefined || start > battleStart) battleStart = start;
  }
  return battleStart === undefined ? undefined : { battleStart, end: battleStart + DAY_MS };
}

/** Phase of `round` at `now` estimated from the clock (see clockTimes; rounds run one day apart). */
function clockPhase(season: Season, round: number, now: string, pin?: RoundPin): RoundPhase | undefined {
  const t = toMs(now);
  const times = clockTimes(season, round, pin);
  if (!Number.isFinite(t) || !times) return undefined;
  if (t < times.battleStart) return 'preparation';
  if (t < times.end) return 'inWar';
  return 'ended';
}

/**
 * Round and opponent named by the collector's current-war pointer, when it is one of OUR wars in this season's
 * schedule (its war tag appears in season.rounds and, if that war is stored, it is ours against the same clan).
 */
export function pointerRound(
  season: Season,
  clanTag: Tag,
  pointer: WarPointer | undefined,
): { round: number; opponent: Tag } | undefined {
  if (!pointer?.warTag || isPlaceholderWarTag(pointer.warTag)) return undefined;
  const us = normalizeTag(clanTag);
  const a = normalizeTag(pointer.clan?.tag);
  const b = normalizeTag(pointer.opponent?.tag);
  const opponent = a === us ? b : b === us ? a : '';
  if (!opponent || opponent === us || !season.clans.some((c) => c.tag === opponent)) return undefined;
  const warTag = normalizeTag(pointer.warTag);
  const index = season.rounds.findIndex((r) => r.warTags.some((t) => normalizeTag(t) === warTag));
  if (index < 0) return undefined;
  const stored = season.wars.find((w) => w.warTag === warTag);
  if (stored && sidesFor(stored, us)?.them.tag !== opponent) return undefined;
  return { round: index + 1, opponent };
}

type RemainingOpponent = NonNullable<NonNullable<Snapshot['current']>['remainingOpponents']>[number];

/** TH level → number of bases (TH ≤ 1 = unknown, left out). */
function thCountsOf(members: readonly { th: number }[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const m of members) if (m.th > 1) out[m.th] = (out[m.th] ?? 0) + 1;
  return out;
}

/**
 * A clan's TH mix: its side of its latest stored war this season (any opponent, any state — a war in preparation
 * already has the lineup it fields), else its season roster (everyone registered: can be more than the war size).
 */
export function opponentTHMix(season: Season, tag: Tag): Pick<RemainingOpponent, 'thCounts' | 'thCountsFrom'> {
  let latest: { side: WarSide; round: number; state: number } | undefined;
  for (const w of season.wars) {
    const side = w.sides.find((x) => x.tag === tag);
    if (!side?.members.length) continue;
    const state = STATE_RANK[w.state];
    if (!latest || w.round > latest.round || (w.round === latest.round && state > latest.state)) latest = { side, round: w.round, state };
  }
  const war = latest ? thCountsOf(latest.side.members) : {};
  if (Object.keys(war).length) return { thCounts: war, thCountsFrom: 'war' };
  const roster = thCountsOf(season.clans.find((c) => c.tag === tag)?.roster ?? []);
  return Object.keys(roster).length ? { thCounts: roster, thCountsFrom: 'roster' } : {};
}

/**
 * Clans we haven't finished a war against yet, with the round when known: our in-progress wars (live data), the
 * collector's current-war pointer, then elimination (exactly one opponent and one round left without a match).
 * An opponent whose round is already over (war not stored yet) has been played and is left out. Each carries its TH
 * mix (opponentTHMix) when known.
 */
function remainingOpponents(
  season: Season,
  clanTag: Tag,
  status: RoundStatus,
  pointer?: WarPointer,
): RemainingOpponent[] {
  if (season.state === 'ended') return [];
  const ourWars = season.wars.filter((w) => sidesFor(w, clanTag));
  const finished = new Set(ourWars.filter((w) => w.state === 'warEnded').map((w) => sidesFor(w, clanTag)!.them.tag));
  const roundOf = new Map(ourWars.filter((w) => w.state !== 'warEnded').map((w) => [sidesFor(w, clanTag)!.them.tag, w.round]));
  const knownRounds = new Set(ourWars.map((w) => w.round));
  const fromPointer = pointerRound(season, clanTag, pointer);
  if (fromPointer && !roundOf.has(fromPointer.opponent) && !knownRounds.has(fromPointer.round)) {
    roundOf.set(fromPointer.opponent, fromPointer.round);
    knownRounds.add(fromPointer.round);
  }
  const out = season.clans
    .filter((c) => c.tag !== clanTag && !finished.has(c.tag))
    .map((c) => {
      const entry: RemainingOpponent = { tag: c.tag, name: c.name };
      if (c.badgeUrl) entry.badgeUrl = c.badgeUrl;
      const r = roundOf.get(c.tag);
      if (r !== undefined) entry.round = r;
      return { ...entry, ...opponentTHMix(season, c.tag) };
    });
  // By elimination: one round left without a known opponent and one opponent without a round. Rounds that are
  // over but not stored yet count (their opponent is one of ours not yet finished).
  const total = Math.max(season.rounds.length || CWL_ROUNDS, ...ourWars.map((w) => w.round));
  const openRounds: number[] = [];
  for (let r = 1; r <= total; r++) if (!knownRounds.has(r)) openRounds.push(r);
  const unassigned = out.filter((o) => o.round === undefined);
  if (openRounds.length === 1 && unassigned.length === 1) unassigned[0]!.round = openRounds[0];
  return out
    .filter((o) => o.round === undefined || status.phases[o.round] !== 'ended')
    .sort((a, b) => (a.round ?? 99) - (b.round ?? 99) || a.name.localeCompare(b.name));
}

// ───────────────────────────── helpers ─────────────────────────────

const lineupOf = (members: War['sides'][number]['members']): LineupEntry[] =>
  members.map((m) => ({ tag: m.tag, name: m.name, th: m.th, rank: m.rank, mapPosition: m.mapPosition }));

function attackRow(a: AttackRecord): WarAttackRow {
  return {
    order: a.order,
    isOurs: a.isOurs,
    attackerTag: a.attackerTag,
    attackerName: a.attackerName,
    attackerRank: a.attackerRank,
    attackerTH: a.attackerTH,
    defenderTag: a.defenderTag,
    defenderName: a.defenderName,
    defenderRank: a.defenderRank,
    defenderTH: a.defenderTH,
    stars: a.stars,
    destruction: a.destruction,
    newStars: a.newStars,
    duration: a.duration,
  };
}

function seasonSummary(
  season: Season,
  index: number,
  clanTag: Tag,
  ds: Dataset,
  standings: Standings | undefined,
): SeasonSummary {
  const ours = season.wars.map((w) => warSummary(w, clanTag)).filter((w): w is WarSummary => !!w);
  const row = standings?.rows.find((r) => r.clanTag === clanTag);
  const attacks = ds.attacks.filter((a) => a.isOurs && a.season === season.id);
  const missed = ds.missed.filter((m) => m.isOurs && m.season === season.id).length;
  const triples = attacks.filter((a) => a.stars === 3).length;
  const summary: SeasonSummary = {
    id: season.id,
    index,
    startTime: season.startTime,
    state: season.state,
    league: season.league,
    warSize: season.warSize,
    rank: row?.rank,
    stars: row?.stars,
    totalStars: row?.totalStars,
    destruction: row ? Math.round(row.destruction * 100) / 100 : undefined,
    wins: ours.filter((w) => w.result === 'win').length,
    losses: ours.filter((w) => w.result === 'loss').length,
    ties: ours.filter((w) => w.result === 'tie').length,
    warsStored: season.wars.length,
    ourWarsStored: ours.length,
    ourAttacks: attacks.length,
    ourTripleRate: attacks.length ? Math.round((triples / attacks.length) * 1e4) / 1e4 : 0,
    ourMissed: missed,
  };
  // Ended seasons with wars missing from the stored data: rank and totals are not the final ones.
  if (standings?.warsExpected !== undefined) summary.warsExpected = standings.warsExpected;
  if (standings?.partial) summary.partial = true;
  return summary;
}

/** What is missing from an ended season's stored data: group wars (the standings' coverage) and ours. */
function incompleteInfo(season: Season, ourWars: War[], standings: Standings): { missing?: number; ourMissing?: number } {
  const missing = (standings.warsExpected ?? 0) - (standings.warsStored ?? 0);
  const rounds = Math.max(season.rounds.length, roundRobinRounds(season.clans.length)) || CWL_ROUNDS;
  const ourMissing = rounds - ourWars.filter((w) => w.state === 'warEnded').length;
  return { ...(missing > 0 ? { missing } : {}), ...(ourMissing > 0 ? { ourMissing } : {}) };
}

/** Our current CWL roster (season roster from the league group), falling back to the latest lineups. */
function currentRoster(season: Season | undefined, clanTag: Tag): { tag: Tag; th: number }[] {
  if (!season) return [];
  const clan = season.clans.find((c) => c.tag === clanTag);
  if (clan?.roster.length) return clan.roster.map((m) => ({ tag: m.tag, th: m.th }));
  const byTag = new Map<Tag, number>();
  for (const w of [...season.wars].sort((a, b) => a.round - b.round)) {
    sidesFor(w, clanTag)?.us.members.forEach((m) => byTag.set(m.tag, m.th));
  }
  return [...byTag].map(([tag, th]) => ({ tag, th }));
}

function stripPlayer(p: PlayerSummary): SnapshotPlayer {
  const { bySeason: _omit, ...rest } = p;
  return rest;
}

/**
 * Integrate the season roster and the clan's member list into the player summaries: a roster or member-list TH above
 * the last lineup TH is the latest known TH (rating re-read at it); current-season players get starsThisSeason (new
 * stars; 8+ = full medals); with a member list, everyone gets inClan.
 */
function withRosterInfo(
  players: PlayerSummary[],
  model: RatingModel,
  rosterTH: Map<Tag, number>,
  starsThisSeason: Map<Tag, number>,
  members: Map<Tag, ClanMember> | undefined,
): PlayerSummary[] {
  return players.map((p) => {
    let out = p;
    const th = Math.max(rosterTH.get(p.tag) ?? 0, members?.get(p.tag)?.th ?? 0);
    if (th > p.th) out = { ...out, th, rating: model.rating(p.tag, th) };
    const stars = starsThisSeason.get(p.tag);
    if (out.starsThisSeason === undefined && (out.inCurrentRoster || stars !== undefined)) out = { ...out, starsThisSeason: stars ?? 0 };
    if (members) out = { ...out, inClan: members.has(p.tag) };
    return out;
  });
}

/**
 * Snapshot order: eligible current-roster players still in the clan (or membership unknown) by rating, then the rest
 * of that roster, then current members who aren't on this season's roster, then former players (including roster
 * players who have left the clan).
 */
function orderPlayers(players: PlayerSummary[], eligibleMinTH: number): PlayerSummary[] {
  const group = (p: PlayerSummary) => {
    if (p.inCurrentRoster && p.inClan !== false) return p.th >= eligibleMinTH ? 0 : 1;
    return p.inClan === true ? 2 : 3;
  };
  return [...players].sort(
    (a, b) => group(a) - group(b) || b.rating.xTriple - a.rating.xTriple || b.windows.all.attacks - a.windows.all.attacks || a.tag.localeCompare(b.tag),
  );
}

/**
 * The season as the lineup planner should see it: our roster limited to current clan members (players who left can't
 * be fielded), at the member list's TH when that is higher. Unchanged without a member list (or if nobody would be left).
 */
function fieldableSeason(season: Season, clanTag: Tag, members: Map<Tag, ClanMember> | undefined): Season {
  if (!members) return season;
  return {
    ...season,
    clans: season.clans.map((c) => {
      if (c.tag !== clanTag) return c;
      const roster = c.roster
        .filter((m) => members.has(m.tag))
        .map((m) => {
          const th = members.get(m.tag)!.th;
          return th > m.th ? { ...m, th } : m;
        });
      return roster.length ? { ...c, roster } : c;
    }),
  };
}

/** The member list keyed by tag, or undefined when unknown (missing or empty). */
function memberMap(meta: ClanMeta | undefined): Map<Tag, ClanMember> | undefined {
  const list = meta?.members?.filter((m) => m && typeof m.tag === 'string');
  if (!list?.length) return undefined;
  return new Map(list.map((m) => [normalizeTag(m.tag), { ...m, tag: normalizeTag(m.tag), th: Number(m.th) || 0 }]));
}

// ───────────────────────────── entry point ─────────────────────────────

export function buildSnapshot(input: BuildSnapshotInput): BuildSnapshotOutput {
  const clanTag = normalizeTag(input.clanTag);
  const thresholds = resolveThresholds(input.thresholds);
  const seasons = sortSeasonsChronologically(mergeLive(input.seasons, input.live));
  const ds = buildDataset(seasons, clanTag);
  const params =
    input.modelParams ??
    (ds.attacks.length
      ? fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: input.now })
      : fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: input.now, kind: 'baseline' }));
  const model: RatingModel = createModel(params);

  const current = seasons.at(-1);
  const currentIndex = seasons.length - 1;
  /** The live copy belongs to the current season (merged into it, or it is the current season). */
  const liveIsCurrent = !!input.live && !!current && (current.id === input.live.id || sameSeason(current, input.live));
  const roster = currentRoster(current, clanTag);
  const rosterTH = new Map(roster.map((m) => [m.tag, m.th]));
  const members = memberMap(input.meta);
  const starsThisSeason = new Map<Tag, number>();
  for (const a of ds.attacks) {
    if (a.isOurs && current && a.season === current.id) starsThisSeason.set(a.attackerTag, (starsThisSeason.get(a.attackerTag) ?? 0) + a.newStars);
  }

  const players = orderPlayers(
    withRosterInfo(
      computePlayerSummaries(ds, model, { thresholds, currentRoster: roster.map((m) => m.tag), missBreaksStreak: false }),
      model,
      rosterTH,
      starsThisSeason,
      members,
    ),
    input.eligibleMinTH,
  );
  // The rules that NAME players in recommendations (shoutouts, target tiers, "reserve the top bases for …") only name
  // eligible roster players; one who has left the clan can't be fielded, so they see that player as off the roster.
  // Facts about past events are still flagged for everyone.
  const fieldable = members ? players.map((p) => (p.inCurrentRoster && p.inClan === false ? { ...p, inCurrentRoster: false } : p)) : players;
  const flags = computeFlags(ds, model, fieldable, { thresholds });

  // War reviews (our wars), all seasons unless limited.
  const reviewFrom = input.reviewSeasons ? Math.max(0, seasons.length - input.reviewSeasons) : 0;
  const reviews = new Map<Tag, WarReview>();
  seasons.forEach((s, si) => {
    if (si < reviewFrom) return;
    for (const w of s.wars) {
      if (!sidesFor(w, clanTag) || (w.state !== 'warEnded' && w.state !== 'inWar')) continue;
      reviews.set(w.warTag, reviewWar(w, clanTag, model, { seasonIndex: si, thresholds }));
    }
  });

  // Roster players with no CWL history yet (not in `players`) still get target guidance ('unproven').
  const known = new Set(players.map((p) => p.tag));
  const rosterOnly = (current?.clans.find((c) => c.tag === clanTag)?.roster ?? [])
    .filter((m) => !known.has(m.tag) && (!members || members.has(m.tag)))
    .map((m) => ({ tag: m.tag, name: m.name, th: Math.max(m.th, members?.get(m.tag)?.th ?? 0) }));
  const strategy = computeStrategyInsights(ds, model, fieldable, {
    thresholds,
    reviews: [...reviews.values()].filter((r) => {
      const si = ds.seasons.find((x) => x.id === r.season)?.index ?? -1;
      return si >= currentIndex - 5;
    }),
    rosterOnly,
  });

  // Standings: simulated for the current season only.
  const standingsBySeason = new Map<string, Standings>();
  seasons.forEach((s, si) => {
    standingsBySeason.set(s.id, computeStandings(s, clanTag, { simulate: si === currentIndex && s.state !== 'ended' }));
  });

  const seasonSummaries = seasons.map((s, i) => seasonSummary(s, i, clanTag, ds, standingsBySeason.get(s.id)));

  // Current season section.
  let currentSection: Snapshot['current'];
  if (current) {
    const ourWars = current.wars.filter((w) => sidesFor(w, clanTag)).sort((a, b) => a.round - b.round);
    const battle = ourWars.filter((w) => w.state === 'inWar').at(-1);
    const prep = ourWars.filter((w) => w.state === 'preparation').at(-1);
    const rounds = inferRoundStatus(current, clanTag, input.now, input.meta?.warPointer);
    const standings = standingsBySeason.get(current.id)!;
    // starsThisSeason enables the planner's medal tie-break (support hitters short of 8★ on freebie bases).
    const planOpts = {
      generatedAt: input.now,
      seasonIndex: currentIndex,
      starsThisSeason: Object.fromEntries(starsThisSeason),
      topHitterXTriple: thresholds.topHitterXTriple,
    };
    const hasLive = (r: number | undefined, state: WarState) => r === undefined || ourWars.some((w) => w.round === r && w.state === state);
    const lineupRound = rounds.lineupRound;
    // Ended, but with wars missing from the stored data: not final ("data incomplete").
    const ended = current.state === 'ended';
    const incomplete = ended && standings.partial ? incompleteInfo(current, ourWars, standings) : undefined;
    currentSection = {
      season: current.id,
      state: current.state,
      league: current.league,
      standings,
      wars: ourWars.map((w) => warSummary(w, clanTag)!),
      battleWar: battle ? warSummary(battle, clanTag) : undefined,
      prepWar: prep ? warSummary(prep, clanTag) : undefined,
      plan: battle ? buildWarPlan(battle, clanTag, model, planOpts) : undefined,
      nextPlan: prep ? buildWarPlan(prep, clanTag, model, planOpts) : undefined,
      reviews: ourWars.map((w) => reviews.get(w.warTag)).filter((r): r is WarReview => !!r),
      lineup:
        lineupRound !== undefined
          ? recommendLineup({
              season: fieldableSeason(current, clanTag, members),
              ourTag: clanTag,
              dataset: ds,
              players,
              model,
              standings,
              round: lineupRound,
              eligibleMinTH: input.eligibleMinTH,
              mode: input.lineupMode ?? 'auto',
              roundStatus: rounds.lineupRoundStatus,
              unknownRounds: [...rounds.pendingRounds, ...(rounds.liveRound !== undefined && !battle ? [rounds.liveRound] : [])],
              flags,
            })
          : undefined,
      liveRound: rounds.liveRound,
      prepRound: rounds.prepRound,
      liveDataAvailable: liveIsCurrent && hasLive(rounds.liveRound, 'inWar') && hasLive(rounds.prepRound, 'preparation'),
      remainingOpponents: remainingOpponents(current, clanTag, rounds, input.meta?.warPointer),
      bonus: computeBonusRecommendation({
        season: current,
        ds,
        players,
        model,
        standings,
        clanTag,
        league: current.league,
        final: ended && !incomplete,
        ...(incomplete ? { incomplete } : {}),
      }),
    };
  }

  // Keep model params needed for live planning: our roster + everyone in the current group.
  const keep = new Set<Tag>(roster.map((m) => m.tag));
  current?.clans.forEach((c) => c.roster.forEach((m) => keep.add(m.tag)));
  current?.wars.forEach((w) => w.sides.forEach((side) => side.members.forEach((m) => keep.add(m.tag))));
  players.forEach((p) => p.inCurrentRoster && keep.add(p.tag));

  const clanInfo = current?.clans.find((c) => c.tag === clanTag);
  const snapshot: Snapshot = {
    schemaVersion: 1,
    generatedAt: input.now,
    clan: { tag: clanTag, name: input.clanName, badgeUrl: clanInfo?.badgeUrl },
    config: { eligibleMinTH: input.eligibleMinTH, siteUrl: input.siteUrl, thresholds },
    sources: {
      clashking: seasons.some((s) => s.source !== 'official'),
      officialLive: !!input.live,
      liveFetchedAt: input.live?.fetchedAt,
    },
    seasons: seasonSummaries,
    current: currentSection,
    players: players.map(stripPlayer),
    flags,
    strategy,
    model: pruneModelParams(params, keep),
  };

  // Season details.
  const attacksByWar = new Map<Tag, AttackRecord[]>();
  for (const a of ds.attacks) {
    const list = attacksByWar.get(a.warTag);
    if (list) list.push(a);
    else attacksByWar.set(a.warTag, [a]);
  }
  const seasonDetails: SeasonDetail[] = seasons.map((s, i) => {
    const wars: WarDetail[] = s.wars
      .filter((w) => sidesFor(w, clanTag))
      .sort((a, b) => a.round - b.round)
      .map((w) => {
        const sides = sidesFor(w, clanTag)!;
        return {
          ...warSummary(w, clanTag)!,
          lineups: { ours: lineupOf(sides.us.members), theirs: lineupOf(sides.them.members) },
          attacks: (attacksByWar.get(w.warTag) ?? []).map(attackRow),
          review: reviews.get(w.warTag),
        };
      });
    return { season: seasonSummaries[i]!, standings: standingsBySeason.get(s.id), wars };
  });

  // Player details.
  const flagsByPlayer = new Map<Tag, Flag[]>();
  for (const f of flags) flagsByPlayer.set(f.playerTag, [...(flagsByPlayer.get(f.playerTag) ?? []), f]);
  const byNewest = (a: AttackRecord, b: AttackRecord) => b.seasonIndex - a.seasonIndex || b.round - a.round || b.order - a.order;
  const playerDetails: PlayerDetail[] = players.map((p) => {
    const defenses = ds.attacks.filter((a) => a.defenderClan === clanTag && a.defenderTag === p.tag).sort(byNewest);
    return {
      summary: p,
      attacks: ds.attacks.filter((a) => a.isOurs && a.attackerTag === p.tag).sort(byNewest),
      missed: ds.missed.filter((m) => m.isOurs && m.playerTag === p.tag).sort((a, b) => b.seasonIndex - a.seasonIndex || b.round - a.round),
      defenses: defenses.slice(0, PLAYER_DETAIL_DEFENSES),
      defensesTotal: defenses.length,
      flags: flagsByPlayer.get(p.tag) ?? [],
    };
  });

  const manifest: SiteManifest = {
    generatedAt: input.now,
    schemaVersion: 1,
    seasons: seasonSummaries.map((s) => s.id),
    players: players.map((p) => p.tag),
  };

  return { snapshot, seasonDetails, playerDetails, manifest };
}
