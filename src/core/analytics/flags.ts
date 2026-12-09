/**
 * Bench / talk-to flags and shoutouts for OUR clan.
 *
 * Event flags (missed_attack, low_star, overreach_fail, zero_value_hit, wasted_top_hitter) and habit flags
 * (repeat_low_star, chronic_overreach, late_top_hitter) look at the rolling window (`windowSeasons`, default 3).
 * underperforming and the trend shoutout look at the longer trend window (RULE_CONSTANTS.trendWindowSeasons, 12)
 * because a z-test needs volume. Flags for past events are facts and cover everyone who played; shoutouts (and
 * underperforming, which needs recent activity) only name players who are still relevant — see each rule.
 *
 * Calibration (see thresholds.ts for the research numbers):
 *  - overreach_fail: (reach ≥ 5 OR a higher TH) AND < 3★ AND (own P(3★) < 70% OR logit(own) − logit(env) < −0.5),
 *    env = an average attacker vs an average same-TH base that season, AND the reach was a CHOICE: another open base
 *    was worth ≥ 0.1 more expected (new) stars to them — a base with stars on it is worth little, nobody re-hits in
 *    Champion CWL — and the best plan (at war start or at that moment) did not send them there. Forced picks (the
 *    last attacker with one untouched base left) and planned reach-ups are not overreaches. High when own P(3★) < 60%
 *    and ≤ 1★.
 *  - chronic_overreach: ≥ 3 such fails in the window, or ≥ 2 in different seasons.
 *  - repeat_low_star: Poisson-binomial tail of the window's ≤1★ hits given each hit's own model P(≤1★):
 *    'watch' (medium) if k ≥ 2 and P(≥ k by bad luck) < 10%; 'concerning' (high) if additionally k ≥ 3 or p < 2%.
 *    Skipped when every one of those hits is already an overreach_fail.
 *  - underperforming: z = mean stars-over-expected / (0.5 / √n) over the last 12 seasons with n ≥ 15: medium below
 *    −2, high below −3 only while the flag window (≥ 6 hits) is also below expectation; when the flag window or this
 *    season is at/above expectation it is an older pattern ('low'). z above +2 earns a shoutout (eligible roster).
 *  - late_top_hitter: 'low' (a prompt for a talk, never 'info' — that is the shoutout level), phrased as opportunity
 *    cost; the title states its window ("…, last 3 seasons").
 *  - missed_attack: 'high' for a miss this season or ≥ 2 in the window, else 'medium'.
 *
 * Names (players, opponent clans) inside titles and details are wrapped in bidi isolates (isolateName) so RTL names
 * don't reorder the numbers around them.
 *
 * Titles of events from earlier seasons name the season ("Missed attack (Nov R2 vs …)"). Window/trend flags are dated
 * (`season`) by what they are about: chronic_overreach by its latest fail, underperforming by the latest season only
 * when this season is also below expectation (otherwise undated: a long-run pattern, not a "this season" call).
 *
 * Every flag has a stable id `${kind}:${playerTag}:${key}` where key is the attack id for per-attack flags,
 * the war tag for missed attacks, and the latest season id (plus a suffix for shoutouts) for window-level flags.
 * Flags are sorted by severity (high → info), then most recent first.
 */
import type { Tag } from '../types';
import { choiceCounterfactual } from '../planner/counterfactual';
import { isolateName } from '../text';
import { rankPct } from './dataset';
import {
  attackPredictor,
  expectedNewStars,
  expectedStars,
  hypotheticalMatchup,
  isChosenReach,
  isEasyLeftover,
  isEasyTarget,
  isLowStar,
  isOverreach,
  isRiskyPick,
  isTopHitter,
  logit,
  pLowStar,
  poissonBinomialTail,
  pTriple,
  type AttackPredictor,
  type ReachChoice,
} from './matchup';
import { DEFAULT_ELIGIBLE_MIN_TH, buildStatBlock, isEligiblePlayer } from './stats';
import { RULE_CONSTANTS, resolveThresholds } from './thresholds';
import type {
  AttackRecord,
  Dataset,
  Flag,
  FlagSeverity,
  FlagThresholds,
  MissedAttack,
  PlayerRating,
  PlayerSummary,
  RatingModel,
  SeasonInfo,
  WarInfo,
} from './types';

export interface FlagOptions {
  thresholds?: Partial<FlagThresholds>;
  /** Shoutouts only name current-roster players at or above this TH (default: cwl.config.json eligibleMinTH). */
  eligibleMinTH?: number;
}

const SEVERITY_ORDER: Record<FlagSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 };
const MAX_LISTED = 4;

// ───────────────────────────── formatting ─────────────────────────────

const pct = (p: number) => `${Math.round(p * 100)}%`;
/** Probability in plain words: "8%", "<1%". */
const chance = (p: number) => (p < 0.01 ? '<1%' : pct(p));
const num1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);
const num2 = (x: number) => (Math.round(x * 100) / 100).toFixed(2);
/** "+0.3" / "−0.3"; "0.0" when it rounds to zero (no "−0.0"). */
const signed1 = (x: number) => (Math.abs(x) < 0.05 ? '0.0' : `${x > 0 ? '+' : '−'}${num1(Math.abs(x))}`);
const signed2 = (x: number) => (Math.abs(x) < 0.005 ? '0.00' : `${x > 0 ? '+' : '−'}${num2(Math.abs(x))}`);
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

function listWithMore(items: string[], max = MAX_LISTED): string {
  const shown = items.slice(0, max).join('; ');
  return items.length > max ? `${shown}; +${items.length - max} more` : shown;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Short season labels for titles: "Nov", "Dec '25" (year only when it differs from the latest season's), and the day
 * for a second season starting in the same month ("Jun 16" next to "Jun"). From the id (YYYY-MM[-DD]) else startTime;
 * the raw id when neither parses.
 */
function shortSeasonLabels(seasons: readonly SeasonInfo[]): Map<number, string> {
  const parsed = seasons.map((s) => {
    const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(s.id) ?? /^(\d{4})-(\d{2})-(\d{2})/.exec(s.startTime ?? '');
    return { s, y: m ? Number(m[1]) : NaN, mo: m ? Number(m[2]) : NaN, d: m?.[3] ? Number(m[3]) : undefined };
  });
  const latest = parsed.filter((p) => Number.isFinite(p.y)).sort((x, y) => y.s.index - x.s.index)[0];
  const latestYear = latest?.y ?? NaN;
  const out = new Map<number, string>();
  for (const p of parsed) {
    if (!Number.isFinite(p.y) || !(p.mo >= 1 && p.mo <= 12)) {
      out.set(p.s.index, p.s.id);
      continue;
    }
    const sameMonthEarlier = parsed.some((q) => q !== p && q.y === p.y && q.mo === p.mo && q.s.index < p.s.index);
    const day = sameMonthEarlier && p.d ? ` ${p.d}` : '';
    const year = p.y !== latestYear ? ` '${String(p.y).slice(2)}` : '';
    out.set(p.s.index, `${MONTHS[p.mo - 1]}${day}${year}`);
  }
  return out;
}

// ───────────────────────────── context ─────────────────────────────

interface BaseState {
  tag: Tag;
  name: string;
  rank: number;
  th: number;
  bestStars: number;
  attempts: number;
}

/** reachChoice() result: how much choice the attacker had, and what the better options were. */
interface ReachInfo extends ReachChoice {
  /** Expected new stars for this attacker on the chosen target at that moment. */
  pickValue: number;
  /** Other open bases worth ≥ overreachAltMargin more expected stars to them, best first. */
  better: { b: BaseState; value: number; p3: number }[];
}

interface Ctx {
  model: RatingModel;
  t: FlagThresholds;
  c: typeof RULE_CONSTANTS;
  pred: AttackPredictor;
  latest: SeasonInfo;
  windowStart: number;
  windowLabel: string;
  trendStart: number;
  trendLabel: string;
  eligibleMinTH: number;
  warsByTag: Map<Tag, WarInfo>;
  /** Short season label per season index ("Nov", "Jun 16"). */
  seasonShort: Map<number, string>;
  /** Our attacks per war (window only), ascending by order. */
  ourAttacksByWar: Map<Tag, AttackRecord[]>;
  players: Map<Tag, PlayerSummary>;
  /** Our attacks in the window per player, chronological. */
  windowAttacks: Map<Tag, AttackRecord[]>;
  windowMissed: Map<Tag, MissedAttack[]>;
  /** Our attacks in the trend window per player, chronological. */
  trendAttacks: Map<Tag, AttackRecord[]>;
  /** reachChoice() per attack id. */
  reachCache: Map<string, ReachInfo>;
  /** War-start plan per war tag: our lineup × their lineup expected stars at 0★. */
  startPlanCache: Map<Tag, { ours: WarInfo['sides'][number]['lineup']; theirs: WarInfo['sides'][number]['lineup']; value: number[][] }>;
}

interface Draft {
  flag: Flag;
  /** Larger = more recent. */
  recency: number;
}

const recencyOf = (seasonIndex: number, round = 0, order = 0) => seasonIndex * 1e6 + round * 1e3 + order;
const attackRecency = (a: AttackRecord) => recencyOf(a.seasonIndex, a.round, a.order);

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const seasonsLabel = (n: number) => (n === 1 ? 'this season' : `the last ${n} seasons`);
/** The window for a title, short: "this season" / "last 3 seasons". */
const windowShort = (n: number) => (n === 1 ? 'this season' : `last ${n} seasons`);

function buildContext(
  ds: Dataset,
  model: RatingModel,
  players: PlayerSummary[],
  t: FlagThresholds,
  latest: SeasonInfo,
  eligibleMinTH: number,
): Ctx {
  const c = RULE_CONSTANTS;
  const windowStart = latest.index - t.windowSeasons + 1;
  const trendSeasons = Math.max(t.windowSeasons, c.trendWindowSeasons);
  const ctx: Ctx = {
    model,
    t,
    c,
    pred: attackPredictor(model),
    latest,
    windowStart,
    windowLabel: seasonsLabel(t.windowSeasons),
    trendStart: latest.index - trendSeasons + 1,
    trendLabel: seasonsLabel(trendSeasons),
    eligibleMinTH,
    warsByTag: new Map(ds.wars.map((w) => [w.warTag, w])),
    seasonShort: shortSeasonLabels(ds.seasons),
    ourAttacksByWar: new Map(),
    players: new Map(players.map((p) => [p.tag, p])),
    windowAttacks: new Map(),
    windowMissed: new Map(),
    trendAttacks: new Map(),
    reachCache: new Map(),
    startPlanCache: new Map(),
  };
  for (const a of ds.attacks) {
    if (!a.isOurs || a.seasonIndex < ctx.trendStart) continue;
    pushTo(ctx.trendAttacks, a.attackerTag, a);
    if (a.seasonIndex < windowStart) continue;
    pushTo(ctx.ourAttacksByWar, a.warTag, a);
    pushTo(ctx.windowAttacks, a.attackerTag, a);
  }
  for (const list of ctx.ourAttacksByWar.values()) list.sort((x, y) => x.order - y.order);
  for (const list of ctx.windowAttacks.values()) list.sort((x, y) => attackRecency(x) - attackRecency(y));
  for (const list of ctx.trendAttacks.values()) list.sort((x, y) => attackRecency(x) - attackRecency(y));
  for (const m of ds.missed) if (m.isOurs && m.seasonIndex >= windowStart) pushTo(ctx.windowMissed, m.playerTag, m);
  return ctx;
}

/** The player's name for sentences (isolated, see isolateName); Flag.playerName stays plain. */
const nameOf = (ctx: Ctx, tag: Tag, fallback: string) => isolateName(ctx.players.get(tag)?.name ?? fallback);
/** The plain name (Flag.playerName). */
const plainName = (ctx: Ctx, tag: Tag, fallback: string) => ctx.players.get(tag)?.name ?? fallback;

function ratingOf(ctx: Ctx, tag: Tag, th: number): PlayerRating {
  return ctx.players.get(tag)?.rating ?? ctx.model.rating(tag, th);
}

/** Name of the clan our side (`ourClan`) faced in a war, isolated for sentences. */
function opponentName(ctx: Ctx, warTag: Tag, ourClan: Tag): string {
  const war = ctx.warsByTag.get(warTag);
  const name = war?.sides.find((s) => s.tag !== ourClan)?.name;
  return name ? isolateName(name) : 'unknown opponent';
}

/** "Nov " for a season before the latest one, '' for the latest. */
const seasonPrefix = (ctx: Ctx, seasonIndex: number) =>
  seasonIndex === ctx.latest.index ? '' : `${ctx.seasonShort.get(seasonIndex) ?? ''} `.trimStart();

/** "R4 vs X" for the latest season, "Nov R4 vs X" for earlier ones (titles). */
const warLabel = (ctx: Ctx, a: Pick<AttackRecord, 'seasonIndex' | 'round' | 'warTag' | 'attackerClan'>) =>
  `${seasonPrefix(ctx, a.seasonIndex)}R${a.round} vs ${opponentName(ctx, a.warTag, a.attackerClan)}`;

/** Enemy lineup with our best stars / attempts on each base from our attacks with order < `beforeOrder` (default: all). */
function baseStates(ctx: Ctx, warTag: Tag, defenderClan: Tag, beforeOrder = Number.POSITIVE_INFINITY): BaseState[] {
  const war = ctx.warsByTag.get(warTag);
  const lineup = war?.sides.find((s) => s.tag === defenderClan)?.lineup ?? [];
  const best = new Map<Tag, { stars: number; attempts: number }>();
  for (const x of ctx.ourAttacksByWar.get(warTag) ?? []) {
    if (x.order >= beforeOrder) break;
    const prev = best.get(x.defenderTag) ?? { stars: 0, attempts: 0 };
    best.set(x.defenderTag, { stars: Math.max(prev.stars, x.stars), attempts: prev.attempts + 1 });
  }
  return lineup.map((m) => ({
    tag: m.tag,
    name: m.name,
    rank: m.rank,
    th: m.th,
    bestStars: best.get(m.tag)?.stars ?? 0,
    attempts: best.get(m.tag)?.attempts ?? 0,
  }));
}

/** Lineup size used for rank percentiles of a war (both lineups and the war's team size). */
function warSize(ctx: Ctx, a: AttackRecord): number {
  const war = ctx.warsByTag.get(a.warTag);
  return Math.max(a.teamSize, ...(war?.sides.map((s) => s.lineup.length) ?? [0]));
}

/** Model P(3★) for attack `a`'s attacker on base `b` of the same war (attacker effect on/off). */
function pTripleOn(ctx: Ctx, a: AttackRecord, b: BaseState, attackerEffect: boolean): number {
  const size = Math.max(a.teamSize, ctx.warsByTag.get(a.warTag)?.sides.find((s) => s.tag === a.defenderClan)?.lineup.length ?? 0);
  const m = hypotheticalMatchup(
    { tag: a.attackerTag, th: a.attackerTH, rankPct: a.attackerRankPct },
    { tag: b.tag, th: b.th, rankPct: rankPct(b.rank, size) },
    a.seasonIndex,
  );
  return pTriple(ctx.model.predict({ ...m, isCleanup: b.attempts > 0 }, { attackerEffect }));
}

/** Model P(3★) for the attacker of `a` on a generic same-TH base at their own lineup rank. */
function pTripleAtOwnRank(ctx: Ctx, a: AttackRecord): number {
  const self = { th: a.attackerTH, rankPct: a.attackerRankPct };
  return pTriple(ctx.model.predict(hypotheticalMatchup({ ...self, tag: a.attackerTag }, self, a.seasonIndex)));
}

/** War-start plan inputs for a war (our lineup × their lineup, expected stars at 0★), cached. */
function startPlan(ctx: Ctx, a: AttackRecord) {
  let plan = ctx.startPlanCache.get(a.warTag);
  if (!plan) {
    const war = ctx.warsByTag.get(a.warTag);
    const ours = war?.sides.find((s) => s.tag === a.attackerClan)?.lineup ?? [];
    const theirs = war?.sides.find((s) => s.tag === a.defenderClan)?.lineup ?? [];
    const size = warSize(ctx, a);
    const value = ours.map((m) =>
      theirs.map((d) =>
        expectedStars(
          ctx.model.predict(
            hypotheticalMatchup({ tag: m.tag, th: m.th, rankPct: rankPct(m.rank, size) }, { tag: d.tag, th: d.th, rankPct: rankPct(d.rank, size) }, a.seasonIndex),
          ),
        ),
      ),
    );
    plan = { ours, theirs, value };
    ctx.startPlanCache.set(a.warTag, plan);
  }
  return plan;
}

/**
 * How much choice the attacker of `a` had (cached per attack): every base not yet 3★'d is valued at its expected NEW
 * stars for them given the stars already on it (so a 2★ base offers at most the third star). `altGain` = the best other
 * base minus the target; `planned` = the best 1:1 plan at war start, or at that moment (our attackers still to hit ×
 * the open bases), put them on this target.
 */
function reachChoice(ctx: Ctx, a: AttackRecord): ReachInfo {
  const cached = ctx.reachCache.get(a.id);
  if (cached) return cached;
  const war = ctx.warsByTag.get(a.warTag);
  const lineup = war?.sides.find((s) => s.tag === a.attackerClan)?.lineup ?? [];
  const size = warSize(ctx, a);
  const bases = baseStates(ctx, a.warTag, a.defenderClan, a.order);
  const open = bases.filter((b) => b.bestStars < 3 || b.tag === a.defenderTag);
  const attackedBefore = new Set((ctx.ourAttacksByWar.get(a.warTag) ?? []).filter((x) => x.order < a.order).map((x) => x.attackerTag));
  const rows = lineup.filter((m) => !attackedBefore.has(m.tag) || m.tag === a.attackerTag);
  if (!rows.some((m) => m.tag === a.attackerTag)) {
    rows.push({ tag: a.attackerTag, name: a.attackerName, th: a.attackerTH, rank: a.attackerRank, mapPosition: 0 });
  }
  const dists = rows.map((m) =>
    open.map((b) => {
      const mi = hypotheticalMatchup({ tag: m.tag, th: m.th, rankPct: rankPct(m.rank, size) }, { tag: b.tag, th: b.th, rankPct: rankPct(b.rank, size) }, a.seasonIndex);
      return ctx.model.predict({ ...mi, isCleanup: b.attempts > 0 });
    }),
  );
  const value = dists.map((row) => row.map((d, j) => expectedNewStars(d, open[j]!.bestStars)));
  const me = rows.findIndex((m) => m.tag === a.attackerTag);
  const pick = open.findIndex((b) => b.tag === a.defenderTag);
  const mine = value[me]!;
  const pickValue = pick >= 0 ? mine[pick]! : 0;
  let altGain = Number.NEGATIVE_INFINITY;
  mine.forEach((v, j) => {
    if (j !== pick) altGain = Math.max(altGain, v - pickValue);
  });
  const better = open
    .map((b, j) => ({ b, value: mine[j]!, p3: dists[me]![j]![3], j }))
    .filter((x) => x.j !== pick && x.value >= pickValue + ctx.c.overreachAltMargin - 1e-9)
    .sort((x, y) => y.value - x.value || x.b.rank - y.b.rank)
    .map(({ b, value: v, p3 }) => ({ b, value: v, p3 }));
  // The plan at that moment (rows = who was still to hit) …
  const now = pick >= 0 ? choiceCounterfactual(value, me, pick) : undefined;
  let planned = !!now && now.planCol === pick;
  // … or the full plan at war start.
  if (!planned) {
    const start = startPlan(ctx, a);
    const row = start.ours.findIndex((m) => m.tag === a.attackerTag);
    const col = start.theirs.findIndex((d) => d.tag === a.defenderTag);
    if (row >= 0 && col >= 0) planned = choiceCounterfactual(start.value, row, col).planCol === col;
  }
  const info: ReachInfo = { altGain, planned, pickValue, better };
  ctx.reachCache.set(a.id, info);
  return info;
}

/** A big reach at risky own odds that was a real choice (not forced, not planned) — see isChosenReach. */
function isChosenRiskyReach(ctx: Ctx, a: AttackRecord): boolean {
  if (!isOverreach(a, ctx.t) || !isRiskyPick(pTriple(ctx.pred.own(a)), ctx.pred.env(a), ctx.t, ctx.c)) return false;
  return isChosenReach(reachChoice(ctx, a), ctx.c);
}

function draft(flag: Flag, recency: number): Draft {
  return { flag, recency };
}

const baseDesc = (rank: number, th: number) => `#${rank} (TH${th})`;
const roundVs = (ctx: Ctx, a: AttackRecord) => `R${a.round} vs ${opponentName(ctx, a.warTag, a.attackerClan)}`;
const hitDesc = (ctx: Ctx, a: AttackRecord) => `${a.stars}★ on #${a.defenderRank} from #${a.attackerRank} (${a.season} ${roundVs(ctx, a)})`;

// ───────────────────────────── rules ─────────────────────────────

function missedAttackFlags(ctx: Ctx, out: Draft[]): void {
  for (const [tag, list] of ctx.windowMissed) {
    for (const m of list) {
      const name = nameOf(ctx, tag, m.playerName);
      const opp = opponentName(ctx, m.warTag, m.clanTag);
      const thisSeason = m.seasonIndex === ctx.latest.index;
      const more = list.length > 1 ? ` That's ${plural(list.length, 'missed attack')} in ${ctx.windowLabel}.` : '';
      // One miss in an earlier season is worth watching; a miss this season, or a repeat, is a talk.
      const severity: FlagSeverity = thisSeason || list.length >= 2 ? 'high' : 'medium';
      out.push(
        draft(
          {
            id: `missed_attack:${tag}:${m.warTag}`,
            kind: 'missed_attack',
            severity,
            playerTag: tag,
            playerName: plainName(ctx, tag, m.playerName),
            season: m.season,
            round: m.round,
            warTag: m.warTag,
            title: `Missed attack (${seasonPrefix(ctx, m.seasonIndex)}R${m.round} vs ${opp})`,
            detail:
              `${name} (#${m.rank}, TH${m.th}) was in the lineup for ${m.season} R${m.round} vs ${opp} but never attacked — up to 3★ left on the table.${more}` +
              (severity === 'medium' ? ' A single miss in an earlier season — worth a word, not a bench call.' : ''),
            metrics: { rank: m.rank, th: m.th, round: m.round, missedInWindow: list.length },
          },
          recencyOf(m.seasonIndex, m.round, 999),
        ),
      );
    }
  }
}

function lowStarFlags(ctx: Ctx, out: Draft[]): void {
  for (const [tag, attacks] of ctx.windowAttacks) {
    for (const a of attacks) {
      if (!isLowStar(a)) continue;
      const name = nameOf(ctx, tag, a.attackerName);
      const avg = ctx.pred.avg(a);
      const own = pTriple(ctx.pred.own(a));
      const context: string[] = [];
      if (a.isCleanup) context.push(`It was a cleanup on a base already at ${a.priorBestStars}★.`);
      if (a.thDiff > 0) context.push(`The base was TH${a.defenderTH}, ${a.thDiff} above their TH${a.attackerTH}.`);
      else if (a.reach >= ctx.t.reachUp) context.push(`That's ${a.reach} ranks above their own spot.`);
      out.push(
        draft(
          {
            id: `low_star:${tag}:${a.id}`,
            kind: 'low_star',
            severity: a.stars === 0 ? 'high' : 'medium',
            playerTag: tag,
            playerName: plainName(ctx, tag, a.attackerName),
            season: a.season,
            round: a.round,
            warTag: a.warTag,
            attackId: a.id,
            title: `${a.stars}★ on #${a.defenderRank} from #${a.attackerRank} (${warLabel(ctx, a)})`,
            detail:
              `${name} (#${a.attackerRank}, TH${a.attackerTH}) hit ${baseDesc(a.defenderRank, a.defenderTH)} for ${a.stars}★ / ${Math.round(a.destruction)}% in ${a.season} R${a.round}. ` +
              `An average attacker 3★s that base ${pct(pTriple(avg))} of the time (${num1(expectedStars(avg))}★ expected); their own 3★ chance was ${pct(own)}.` +
              (context.length ? ` ${context.join(' ')}` : ''),
            metrics: {
              stars: a.stars,
              destruction: Math.round(a.destruction),
              attackerRank: a.attackerRank,
              defenderRank: a.defenderRank,
              attackerTH: a.attackerTH,
              defenderTH: a.defenderTH,
              reach: a.reach,
              thDiff: a.thDiff,
              pTripleAvg: r3(pTriple(avg)),
              pTripleOwn: r3(own),
              expectedStarsAvg: r3(expectedStars(avg)),
            },
          },
          attackRecency(a),
        ),
      );
    }
  }
}

/**
 * repeat_low_star: k ≤1★ hits among the window's n hits, judged against luck. Each hit's own model P(≤1★)
 * (this attacker, that target, that moment) gives a Poisson-binomial distribution for the count; p = P(K ≥ k).
 * Skipped when every one of those ≤1★ hits is already an overreach_fail (the same story, told once).
 */
function repeatLowStarFlags(ctx: Ctx, out: Draft[], fails: Map<Tag, AttackRecord[]>): void {
  const { c } = ctx;
  for (const [tag, attacks] of ctx.windowAttacks) {
    const low = attacks.filter(isLowStar);
    const k = low.length;
    if (k < ctx.t.repeatLowStar) continue;
    const failed = new Set((fails.get(tag) ?? []).map((a) => a.id));
    if (low.every((a) => failed.has(a.id))) continue;
    const ps = attacks.map((a) => pLowStar(ctx.pred.own(a)));
    const expected = sum(ps);
    const p = poissonBinomialTail(ps, k);
    if (!(p < c.repeatLowStarWatchP)) continue;
    const concerning = k >= c.repeatLowStarConcerningCount || p < c.repeatLowStarConcerningP;
    const latestHit = low.at(-1)!;
    const name = nameOf(ctx, tag, latestHit.attackerName);
    const items = [...low].reverse().map((a) => hitDesc(ctx, a));
    out.push(
      draft(
        {
          id: `repeat_low_star:${tag}:${ctx.latest.id}`,
          kind: 'repeat_low_star',
          severity: concerning ? 'high' : 'medium',
          playerTag: tag,
          playerName: plainName(ctx, tag, latestHit.attackerName),
          season: latestHit.season,
          title: `${concerning ? 'Concerning' : 'Watch'}: ${k} hits of 1★ or less in ${ctx.windowLabel}`,
          detail:
            `${name}: ${k} of ${plural(attacks.length, 'hit')} at 1★ or less in ${ctx.windowLabel}; bad luck alone explains that only ${chance(p)} of the time ` +
            `(about ${num1(expected)} expected for their skill on those targets). ${listWithMore(items)}.` +
            (concerning ? ' Worth a talk before the next lineup.' : ' Keep an eye on their next hits.'),
          metrics: {
            level: concerning ? 'concerning' : 'watch',
            lowStarHits: k,
            zeroStarHits: low.filter((a) => a.stars === 0).length,
            attacks: attacks.length,
            lowRate: r3(k / attacks.length),
            expectedLowStarHits: r3(expected),
            pBadLuck: r4(p),
          },
        },
        attackRecency(latestHit),
      ),
    );
  }
}

/** overreach_fail flags; returns the failed overreaches per player for chronic_overreach and repeat_low_star. */
function overreachFailFlags(ctx: Ctx, out: Draft[]): Map<Tag, AttackRecord[]> {
  const fails = new Map<Tag, AttackRecord[]>();
  const { c, t } = ctx;
  for (const [tag, attacks] of ctx.windowAttacks) {
    for (const a of attacks) {
      if (!isOverreach(a, t) || a.stars >= 3) continue;
      const pOwn = pTriple(ctx.pred.own(a));
      const pEnv = ctx.pred.env(a);
      if (!isRiskyPick(pOwn, pEnv, t, c)) continue;
      // Forced (nothing worth more to them was open — e.g. the last attacker with one untouched base left) or what the
      // plan asked for: not an overreach.
      const choice = reachChoice(ctx, a);
      if (!isChosenReach(choice, c)) continue;
      pushTo(fails, tag, a);
      const name = nameOf(ctx, tag, a.attackerName);
      const pHome = pTripleAtOwnRank(ctx, a);
      const best = choice.better[0]!;
      const untouched = choice.better.filter((x) => x.b.attempts === 0).length;
      const reachText =
        a.reach > 0 ? `${a.reach} ranks up to ${baseDesc(a.defenderRank, a.defenderTH)}` : `to ${baseDesc(a.defenderRank, a.defenderTH)}`;
      const thText = a.thDiff > 0 ? `, a TH+${a.thDiff} base,` : '';
      const which = untouched === choice.better.length ? 'untouched base' : 'open base';
      const bestState = best.b.attempts === 0 ? 'untouched' : `already at ${best.b.bestStars}★`;
      const altText =
        `${plural(choice.better.length, which)} ${choice.better.length === 1 ? 'was' : 'were'} worth more to them ` +
        `(best: ${baseDesc(best.b.rank, best.b.th)}, ${bestState}, ${pct(best.p3)} 3★ — ${num1(best.value)} expected stars vs ${num1(choice.pickValue)} on #${a.defenderRank})`;
      const high = pOwn < c.overreachHighPTriple && a.stars <= 1;
      out.push(
        draft(
          {
            id: `overreach_fail:${tag}:${a.id}`,
            kind: 'overreach_fail',
            severity: high ? 'high' : 'medium',
            playerTag: tag,
            playerName: plainName(ctx, tag, a.attackerName),
            season: a.season,
            round: a.round,
            warTag: a.warTag,
            attackId: a.id,
            title: `Overreach: ${a.stars}★ on #${a.defenderRank} from #${a.attackerRank} (${warLabel(ctx, a)})`,
            detail:
              `${name} (#${a.attackerRank}, TH${a.attackerTH}) went ${reachText}${thText} in ${a.season} R${a.round} and got ${a.stars}★ (${Math.round(a.destruction)}%). ` +
              `Their own 3★ odds there were ${pct(pOwn)}, against ${pct(pEnv)} for an average attacker on an average same-TH base that season ` +
              `and ${pct(pHome)} for them on a same-TH base at their own rank; ${altText}.`,
            metrics: {
              stars: a.stars,
              reach: a.reach,
              thDiff: a.thDiff,
              pTriple: r3(pOwn),
              pTripleEnv: r3(pEnv),
              logitGapVsEnv: r3(logit(pOwn) - logit(pEnv)),
              pTripleAtOwnRank: r3(pHome),
              easierOpenBases: choice.better.length,
              untouchedBasesBefore: a.untouchedBasesBefore ?? a.openBasesBefore,
              openBasesBefore: a.openBasesBefore,
              hardestOpenRankBefore: a.hardestOpenRankBefore,
              expectedStarsOnTarget: r3(choice.pickValue),
              altGain: r3(choice.altGain),
              bestAltRank: best.b.rank,
              bestAltPTriple: r3(best.p3),
              bestAltExpectedStars: r3(best.value),
            },
          },
          attackRecency(a),
        ),
      );
    }
  }
  return fails;
}

/**
 * chronic_overreach: at least chronicOverreachFails overreach_fail events (same definition) in the window, or
 * chronicOverreachMultiSeasonFails spread over two or more seasons. Dated by the latest fail.
 */
function chronicOverreachFlags(ctx: Ctx, out: Draft[], fails: Map<Tag, AttackRecord[]>): void {
  const { c, t } = ctx;
  for (const [tag, failed] of fails) {
    const seasons = new Set(failed.map((a) => a.seasonIndex)).size;
    const chronic = failed.length >= c.chronicOverreachFails || (failed.length >= c.chronicOverreachMultiSeasonFails && seasons >= 2);
    if (!chronic) continue;
    const attacks = ctx.windowAttacks.get(tag) ?? failed;
    // Every chosen big reach at under-par odds in the window, whatever the result, for context (forced and planned
    // picks left out, as for the fails).
    const risky = attacks.filter((a) => isChosenRiskyReach(ctx, a));
    const riskyTriples = risky.filter((a) => a.stars === 3).length;
    const last = failed.at(-1)!;
    const name = nameOf(ctx, tag, last.attackerName);
    const items = [...failed].reverse().map((a) => hitDesc(ctx, a));
    const pHome = pTripleAtOwnRank(ctx, last);
    out.push(
      draft(
        {
          id: `chronic_overreach:${tag}:${ctx.latest.id}`,
          kind: 'chronic_overreach',
          severity: 'high',
          playerTag: tag,
          playerName: plainName(ctx, tag, last.attackerName),
          season: last.season,
          title: `Chronic overreach: ${failed.length} failed reaches in ${ctx.windowLabel}`,
          detail:
            `${name} keeps picking targets their own odds don't support while better bases for them were open: ${riskyTriples} of ${plural(risky.length, 'such reach', 'such reaches')} in ${ctx.windowLabel} ` +
            `(${t.overreach}+ ranks up or a higher TH, at under ${pct(t.overreachMaxPTriple)} own 3★ odds or well below the season's norm) ${risky.length === 1 ? 'was' : 'were'} 3★ — ` +
            `${listWithMore(items)}. Steer them to bases near their own spot (about ${pct(pHome)} for them on a same-TH base at their own rank) or a lower TH instead of reaching up.`,
          metrics: {
            overreachFails: failed.length,
            seasons,
            riskyReaches: risky.length,
            riskyReachTriples: riskyTriples,
            attacks: attacks.length,
            pTripleAtOwnRank: r3(pHome),
          },
        },
        attackRecency(last),
      ),
    );
  }
}

interface Trend {
  attacks: number;
  stars: number;
  triples: number;
  expectedStars: number;
  starsOverExpected: number;
  perAttack: number;
  z: number;
  tripleRate: number;
  expectedTripleRate: number;
}

/** Stars over expected (vs an average attacker on the same targets) over a set of hits, with its z-score. */
function trendOf(ctx: Ctx, attacks: AttackRecord[]): Trend {
  const s = buildStatBlock(attacks, [], [], ctx.pred.avg, ctx.t, 0);
  const n = s.attacks;
  const perAttack = n ? s.starsOverExpected / n : 0;
  return {
    attacks: n,
    stars: s.stars,
    triples: s.triples,
    expectedStars: s.expectedStars,
    starsOverExpected: s.starsOverExpected,
    perAttack,
    z: n ? perAttack / (ctx.c.soePerAttackSd / Math.sqrt(n)) : 0,
    tripleRate: s.tripleRate,
    expectedTripleRate: n ? s.expectedTriples / n : 0,
  };
}

const trendMetrics = (x: Trend, seasons: number) => ({
  attacks: x.attacks,
  stars: x.stars,
  expectedStars: r3(x.expectedStars),
  starsOverExpected: r3(x.starsOverExpected),
  perAttack: r3(x.perAttack),
  z: Math.round(x.z * 100) / 100,
  tripleRate: r3(x.tripleRate),
  expectedTripleRate: r3(x.expectedTripleRate),
  seasons,
});

/**
 * underperforming: significantly below an average attacker on the same targets over the trend window
 * (n ≥ minAttacksForTrend, z < −2). Only for players active in the flag window or on the current roster — a long-gone
 * player's old trend is not actionable. The title states the window and the recent form; 'high' needs z < −3 AND the
 * flag window (≥ underperformHighMinWindowHits hits) also below expectation; when the flag window or this season is
 * at/above expectation it is an older pattern ('low'). Dated by the latest season only while this season is below
 * expectation too, so a "this season" view doesn't show an old trend.
 */
function underperformingFlags(ctx: Ctx, out: Draft[]): void {
  const { c, t } = ctx;
  const seasons = ctx.latest.index - ctx.trendStart + 1;
  for (const [tag, attacks] of ctx.trendAttacks) {
    const relevant = ctx.windowAttacks.has(tag) || ctx.windowMissed.has(tag) || ctx.players.get(tag)?.inCurrentRoster;
    if (!relevant || attacks.length < t.minAttacksForTrend) continue;
    const x = trendOf(ctx, attacks);
    if (!(x.z < c.underperformZ) || x.perAttack > t.underperformPerAttack) continue;
    const win = trendOf(ctx, ctx.windowAttacks.get(tag) ?? []);
    const cur = trendOf(ctx, attacks.filter((a) => a.seasonIndex === ctx.latest.index));
    const recentFine = (win.attacks > 0 && win.perAttack >= 0) || (cur.attacks > 0 && cur.perAttack >= 0);
    const severity: FlagSeverity = recentFine
      ? 'low'
      : x.z < c.underperformHighZ && win.attacks >= c.underperformHighMinWindowHits && win.perAttack < 0
        ? 'high'
        : 'medium';
    const last = attacks.at(-1)!;
    const name = nameOf(ctx, tag, last.attackerName);
    const form = cur.attacks
      ? `this season ${cur.triples}/${cur.attacks} 3★`
      : win.attacks
        ? `${ctx.windowLabel} ${signed2(win.perAttack)}★/hit`
        : 'no recent hits';
    const recent = [
      win.attacks ? `${ctx.windowLabel}: ${signed2(win.perAttack)}★ per hit over ${plural(win.attacks, 'hit')}` : `no hits in ${ctx.windowLabel}`,
      cur.attacks ? `this season: ${cur.triples}/${cur.attacks} 3★ (${signed2(cur.perAttack)}★ per hit)` : '',
    ].filter(Boolean);
    const flag: Flag = {
      id: `underperforming:${tag}:${ctx.latest.id}`,
      kind: 'underperforming',
      severity,
      playerTag: tag,
      playerName: plainName(ctx, tag, last.attackerName),
      title: `Below expectation over ${ctx.trendLabel}: ${signed2(x.perAttack)}★/hit in ${x.attacks} hits (${form})`,
      detail:
        `${name} scored ${x.stars}★ in ${x.attacks} hits over ${ctx.trendLabel}, where an average attacker on the same targets would expect ` +
        `${num1(x.expectedStars)}★ (${signed2(x.perAttack)}★ per hit; 3★ rate ${pct(x.tripleRate)} vs ${pct(x.expectedTripleRate)} expected). ` +
        `That gap is ${num1(-x.z)}× the usual noise for ${x.attacks} hits, so it is unlikely to be bad luck. Recent form — ${recent.join('; ')}.` +
        (recentFine ? ' An older pattern: the recent hits are fine.' : ''),
      metrics: {
        ...trendMetrics(x, seasons),
        windowAttacks: win.attacks,
        windowPerAttack: r3(win.perAttack),
        currentAttacks: cur.attacks,
        currentPerAttack: r3(cur.perAttack),
        pattern: recentFine ? 'older' : 'continuing',
      },
    };
    if (cur.attacks > 0 && cur.perAttack < 0) flag.season = ctx.latest.id;
    out.push(draft(flag, attackRecency(last)));
  }
}

/**
 * zero_value_hit: the attack added no stars. 0★/1★ hits on a base that was not yet 3★'d are already covered
 * by low_star, so they are skipped here; hits on an already-3★'d base are always flagged (medium).
 */
function zeroValueFlags(ctx: Ctx, out: Draft[]): void {
  for (const [tag, attacks] of ctx.windowAttacks) {
    for (const a of attacks) {
      if (a.newStars !== 0) continue;
      const alreadyTripled = a.priorBestStars >= 3;
      if (!alreadyTripled && isLowStar(a)) continue;
      const name = nameOf(ctx, tag, a.attackerName);
      // Untouched bases were the real alternatives (a base with stars on it is effectively taken).
      const untouched = a.untouchedBasesBefore ?? a.openBasesBefore;
      const hardest = a.untouchedBasesBefore !== undefined ? a.hardestUntouchedRankBefore ?? 0 : a.hardestOpenRankBefore;
      const title = alreadyTripled
        ? `Hit an already-3★ base: #${a.defenderRank} (${warLabel(ctx, a)})`
        : `No new stars: ${a.stars}★ on #${a.defenderRank}, already at ${a.priorBestStars}★ (${warLabel(ctx, a)})`;
      const detail = alreadyTripled
        ? `${name} (#${a.attackerRank}) attacked ${baseDesc(a.defenderRank, a.defenderTH)} in ${a.season} R${a.round} after it had already been 3★'d, so the hit could not add anything` +
          (untouched > 0
            ? `; ${plural(untouched, 'untouched base')} ${untouched === 1 ? 'was' : 'were'} still open${hardest ? ` (hardest #${hardest})` : ''}.`
            : '.')
        : `${name} (#${a.attackerRank}) got ${a.stars}★ on ${baseDesc(a.defenderRank, a.defenderTH)} in ${a.season} R${a.round}, but it already had ${a.priorBestStars}★ — the hit added nothing to the war score.`;
      out.push(
        draft(
          {
            id: `zero_value_hit:${tag}:${a.id}`,
            kind: 'zero_value_hit',
            severity: alreadyTripled ? 'medium' : 'low',
            playerTag: tag,
            playerName: plainName(ctx, tag, a.attackerName),
            season: a.season,
            round: a.round,
            warTag: a.warTag,
            attackId: a.id,
            title,
            detail,
            metrics: {
              stars: a.stars,
              priorBestStars: a.priorBestStars,
              attackerRank: a.attackerRank,
              defenderRank: a.defenderRank,
              openBasesBefore: a.openBasesBefore,
              untouchedBasesBefore: untouched,
            },
          },
          attackRecency(a),
        ),
      );
    }
  }
}

/**
 * late_top_hitter: a top hitter who habitually attacks late (mean sideOrderPct ≥ lateOrderPct) and has landed on
 * easy leftovers. Late hitters' targets are not systematically easier — the cost is opportunity (the plan cannot
 * hold the hardest bases for them). Always 'low': a prompt for a word with them, not a verdict — and never 'info',
 * which is the shoutout level. The title states the window it looked at.
 */
function lateTopHitterFlags(ctx: Ctx, out: Draft[]): void {
  const { c } = ctx;
  for (const [tag, attacks] of ctx.windowAttacks) {
    const last = attacks.at(-1)!;
    const rating = ratingOf(ctx, tag, last.attackerTH);
    if (!isTopHitter(rating, ctx.t)) continue;
    const avgOrder = attacks.reduce((s, a) => s + a.sideOrderPct, 0) / attacks.length;
    if (avgOrder < ctx.t.lateOrderPct) continue;
    const leftovers = attacks.filter((a) => isEasyLeftover(a, pTriple(ctx.pred.avg(a)), ctx.pred.env(a), c));
    if (!leftovers.length) continue;
    const name = nameOf(ctx, tag, last.attackerName);
    const avgSlot = attacks.reduce((s, a) => s + a.sideAttackIndex, 0) / attacks.length;
    const triples = attacks.filter((a) => a.stars === 3).length;
    const items = [...leftovers]
      .reverse()
      .map((a) => `${baseDesc(a.defenderRank, a.defenderTH)} in ${a.season} R${a.round} with ${plural(a.openBasesBefore, 'base')} open`);
    out.push(
      draft(
        {
          id: `late_top_hitter:${tag}:${ctx.latest.id}`,
          kind: 'late_top_hitter',
          severity: 'low',
          playerTag: tag,
          playerName: plainName(ctx, tag, last.attackerName),
          season: ctx.latest.id,
          title: `Opportunity cost: top hitter usually goes late (${pct(avgOrder)} through our order, ${windowShort(ctx.t.windowSeasons)})`,
          detail:
            `${name} (rated ${pct(rating.xTriple)} 3★; ${triples}/${attacks.length} 3★ in ${ctx.windowLabel}) usually attacks around our hit #${Math.round(avgSlot)} of ${last.teamSize}. ` +
            `The results are not the issue — by then the hardest bases are often gone, and ${leftovers.length} of ${plural(attacks.length, 'hit')} went on easy leftovers anyone could 3★: ${listWithMore(items)}. ` +
            `Sending them early at the hardest open base puts their strength where it is scarce.`,
          metrics: {
            xTriple: r3(rating.xTriple),
            avgOrderPct: r3(avgOrder),
            avgAttackSlot: r3(avgSlot),
            attacks: attacks.length,
            triples,
            easyLeftoverHits: leftovers.length,
          },
        },
        attackRecency(leftovers.at(-1)!),
      ),
    );
  }
}

/**
 * wasted_top_hitter: in an ended war, a top hitter spent their attack on an easy target (lower TH, or the bottom of
 * the lineup by the model — see isEasyTarget) while a harder same/higher-TH base was still UNTOUCHED (no stars from us
 * yet — a base with stars on it is effectively taken; not easy, and an average attacker's P(3★) at least wastedHardGap
 * below the target's), and that base then finished the war without a 3★ — i.e. the cost actually materialized. Hard
 * bases that were 3★'d later anyway are not flagged. The headline is the hardest such base by average-attacker odds.
 */
function wastedTopHitterFlags(ctx: Ctx, out: Draft[]): void {
  const { c } = ctx;
  for (const [tag, attacks] of ctx.windowAttacks) {
    const rating = ratingOf(ctx, tag, attacks.at(-1)!.attackerTH);
    if (!isTopHitter(rating, ctx.t)) continue;
    for (const a of attacks) {
      if (a.warState !== 'warEnded') continue;
      const pAvg = pTriple(ctx.pred.avg(a));
      const pEnv = ctx.pred.env(a);
      if (!isEasyTarget(a, pAvg, pEnv, c)) continue;
      const finalStars = new Map(baseStates(ctx, a.warTag, a.defenderClan).map((b) => [b.tag, b.bestStars]));
      const missedOut = baseStates(ctx, a.warTag, a.defenderClan, a.order)
        .filter((b) => b.tag !== a.defenderTag && b.attempts === 0 && b.th >= a.attackerTH && (finalStars.get(b.tag) ?? 0) < 3)
        .map((b) => ({ b, pAvg: pTripleOn(ctx, a, b, false) }))
        .filter((x) => !isEasyTarget({ thDiff: x.b.th - a.attackerTH }, x.pAvg, pEnv, c) && x.pAvg <= pAvg - c.wastedHardGap)
        .sort((x, y) => x.pAvg - y.pAvg || x.b.rank - y.b.rank);
      const hardest = missedOut[0];
      if (!hardest) continue;
      const name = nameOf(ctx, tag, a.attackerName);
      const pOwnHard = pTripleOn(ctx, a, hardest.b, true);
      const endStars = finalStars.get(hardest.b.tag) ?? 0;
      // Their strength in THAT season's environment (a TH18-era hit next to a TH18-era base average).
      const xThen = ctx.model.rating(tag, a.attackerTH, a.seasonIndex).xTriple;
      const list = missedOut.map((x) => `#${x.b.rank} (ended ${finalStars.get(x.b.tag) ?? 0}★)`).join(', ');
      out.push(
        draft(
          {
            id: `wasted_top_hitter:${tag}:${a.id}`,
            kind: 'wasted_top_hitter',
            severity: 'medium',
            playerTag: tag,
            playerName: plainName(ctx, tag, a.attackerName),
            season: a.season,
            round: a.round,
            warTag: a.warTag,
            attackId: a.id,
            title: `Top hitter on an easy base: #${a.defenderRank} while harder #${hardest.b.rank} was untouched and stayed un-3★'d (${warLabel(ctx, a)})`,
            detail:
              `${name} (#${a.attackerRank}, a top hitter: ${pct(xThen)} 3★ vs an average same-TH base that season) took ${baseDesc(a.defenderRank, a.defenderTH)} in ${a.season} R${a.round} ` +
              `(an average attacker 3★s it ${pct(pAvg)}) while harder bases nobody had hit yet were open — the war then failed to 3★ them: ${list}. ` +
              `Their own 3★ chance on #${hardest.b.rank} (untouched then) was ${pct(pOwnHard)} vs ${pct(hardest.pAvg)} for an average attacker.`,
            metrics: {
              stars: a.stars,
              defenderRank: a.defenderRank,
              defenderTH: a.defenderTH,
              pTripleAvg: r3(pAvg),
              hardOpenBases: missedOut.length,
              hardestOpenRank: hardest.b.rank,
              hardestStarsBefore: hardest.b.bestStars,
              pTripleOnHardest: r3(pOwnHard),
              pTripleAvgOnHardest: r3(hardest.pAvg),
              hardestFinalStars: endStars,
              xTripleThatSeason: r3(xThen),
            },
          },
          attackRecency(a),
        ),
      );
    }
  }
}

/** Shoutouts (info) — current-roster players at/above the clan's minimum TH only. */
function shoutoutFlags(ctx: Ctx, out: Draft[], players: PlayerSummary[]): void {
  const { c, latest } = ctx;
  const eligible = players.filter((p) => isEligiblePlayer(p, ctx.eligibleMinTH));
  for (const p of eligible) {
    // Perfect seasons in the window (no misses, every hit a 3★).
    for (const line of p.bySeason) {
      if (line.seasonIndex < ctx.windowStart) continue;
      const s = line.stats;
      if (s.attacks < c.perfectSeasonMinAttacks || s.triples !== s.attacks || s.missed > 0) continue;
      const ongoing = line.seasonIndex === latest.index && latest.state !== 'ended';
      const soe = s.starsOverExpected > 0 ? `, ${signed1(s.starsOverExpected)}★ above an average attacker on the same targets` : '';
      out.push(
        draft(
          {
            id: `shoutout:${p.tag}:${line.season}:perfect`,
            kind: 'shoutout',
            severity: 'info',
            playerTag: p.tag,
            playerName: p.name,
            season: line.season,
            title: ongoing ? `Perfect so far: ${s.triples}/${s.attacks} 3★ this season` : `Perfect season: ${s.triples}/${s.attacks} 3★ in ${line.season}`,
            detail: `${isolateName(p.name)} 3★'d every one of their ${s.attacks} attacks in ${line.season}${line.league ? ` (${line.league})` : ''}${soe}.`,
            metrics: { attacks: s.attacks, triples: s.triples, starsOverExpected: r3(s.starsOverExpected) },
          },
          recencyOf(line.seasonIndex, 8),
        ),
      );
    }
    // Long current 3★ streak (only for players active in the window). A streak counts 3★ ATTACKS, so a missed attack
    // inside it is named — the streak alone must not read as "fully reliable".
    const lastIdx = p.bySeason.at(-1)?.seasonIndex ?? -1;
    if (p.streaks.currentTriple >= c.shoutoutTripleStreak && lastIdx >= ctx.windowStart) {
      const missed = p.streaks.currentMissed ?? 0;
      const missText = missed > 0 ? ` (${plural(missed, 'missed attack')} in that span)` : '';
      out.push(
        draft(
          {
            id: `shoutout:${p.tag}:${latest.id}:streak`,
            kind: 'shoutout',
            severity: 'info',
            playerTag: p.tag,
            playerName: p.name,
            season: latest.id,
            title: `${p.streaks.currentTriple} 3★ attacks in a row${missText}`,
            detail:
              `${isolateName(p.name)} has 3★'d their last ${p.streaks.currentTriple} CWL attacks (best run: ${p.streaks.bestTriple})` +
              (missed > 0 ? ` — but missed ${plural(missed, 'attack')} along the way, which the streak doesn't count.` : '.'),
            metrics: {
              currentTriple: p.streaks.currentTriple,
              bestTriple: p.streaks.bestTriple,
              missedInStreak: missed,
              xTriple: r3(p.rating.xTriple),
            },
          },
          recencyOf(lastIdx, 8),
        ),
      );
    }
    // Long-run trend: significantly above an average attacker on the same targets.
    const trendAttacks = ctx.trendAttacks.get(p.tag) ?? [];
    if (trendAttacks.length >= ctx.t.minAttacksForTrend) {
      const x = trendOf(ctx, trendAttacks);
      if (x.z > c.outperformZ) {
        out.push(
          draft(
            {
              id: `shoutout:${p.tag}:${latest.id}:trend`,
              kind: 'shoutout',
              severity: 'info',
              playerTag: p.tag,
              playerName: p.name,
              season: latest.id,
              title: `Consistently above expectation over ${ctx.trendLabel}: ${signed2(x.perAttack)}★ per hit in ${x.attacks} hits`,
              detail:
                `${isolateName(p.name)} scored ${x.stars}★ in ${x.attacks} hits over ${ctx.trendLabel} — ${signed1(x.starsOverExpected)}★ more than an average attacker on the same targets ` +
                `(3★ rate ${pct(x.tripleRate)} vs ${pct(x.expectedTripleRate)} expected); ${num1(x.z)}× the usual noise, so it is skill, not luck.`,
              metrics: trendMetrics(x, ctx.latest.index - ctx.trendStart + 1),
            },
            recencyOf(trendAttacks.at(-1)!.seasonIndex, 8),
          ),
        );
      }
    }
  }
  // Top stars-over-expected in the current season.
  const top = eligible
    .filter((p) => (p.windows.current?.attacks ?? 0) >= c.topPerformerMinAttacks && p.windows.current!.starsOverExpected > 0)
    .sort((a, b) => b.windows.current!.starsOverExpected - a.windows.current!.starsOverExpected || a.tag.localeCompare(b.tag))
    .slice(0, c.topPerformerCount);
  top.forEach((p, i) => {
    const s = p.windows.current!;
    out.push(
      draft(
        {
          id: `shoutout:${p.tag}:${latest.id}:top`,
          kind: 'shoutout',
          severity: 'info',
          playerTag: p.tag,
          playerName: p.name,
          season: latest.id,
          title: `Top performer this season: ${signed1(s.starsOverExpected)}★ over expected`,
          detail: `${isolateName(p.name)} has ${s.stars}★ from ${s.attacks} hits in ${latest.id} — ${signed1(s.starsOverExpected)}★ more than an average attacker would get on the same targets (#${i + 1} in the clan).`,
          metrics: { attacks: s.attacks, stars: s.stars, expectedStars: r3(s.expectedStars), starsOverExpected: r3(s.starsOverExpected), rank: i + 1 },
        },
        recencyOf(latest.index, 8),
      ),
    );
  });
}

// ───────────────────────────── entry point ─────────────────────────────

/**
 * Flags for OUR clan's players (see FlagKind and the file comment for the rules and windows).
 * `players` (from computePlayerSummaries) supplies names, ratings, roster membership, per-season lines and streaks.
 */
export function computeFlags(ds: Dataset, model: RatingModel, players: PlayerSummary[], opts: FlagOptions = {}): Flag[] {
  const latest = ds.seasons.at(-1);
  if (!latest) return [];
  const t = resolveThresholds(opts.thresholds);
  const ctx = buildContext(ds, model, players, t, latest, opts.eligibleMinTH ?? DEFAULT_ELIGIBLE_MIN_TH);
  const drafts: Draft[] = [];
  missedAttackFlags(ctx, drafts);
  lowStarFlags(ctx, drafts);
  const overreachFails = overreachFailFlags(ctx, drafts);
  repeatLowStarFlags(ctx, drafts, overreachFails);
  chronicOverreachFlags(ctx, drafts, overreachFails);
  underperformingFlags(ctx, drafts);
  zeroValueFlags(ctx, drafts);
  lateTopHitterFlags(ctx, drafts);
  wastedTopHitterFlags(ctx, drafts);
  shoutoutFlags(ctx, drafts, players);

  drafts.sort(
    (a, b) =>
      SEVERITY_ORDER[a.flag.severity] - SEVERITY_ORDER[b.flag.severity] || b.recency - a.recency || a.flag.id.localeCompare(b.flag.id),
  );
  const seen = new Map<string, number>();
  return drafts.map(({ flag }) => {
    const n = seen.get(flag.id) ?? 0;
    seen.set(flag.id, n + 1);
    return n === 0 ? flag : { ...flag, id: `${flag.id}#${n + 1}` };
  });
}
