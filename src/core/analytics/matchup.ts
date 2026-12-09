/**
 * Matchup helpers shared by the analytics modules: turning attack records into model inputs,
 * reading star distributions, and the attack classifications the stats/flag/strategy rules share.
 */
import { RULE_CONSTANTS, type RuleConstants } from './thresholds';
import type { AttackRecord, FlagThresholds, MatchupInput, PlayerRating, RatingModel, StarDist } from './types';
import type { Tag } from '../types';

/** Model input for the matchup an attack record describes (attacker, target, cleanup state, season). */
export function matchupOf(a: AttackRecord): MatchupInput {
  return {
    attackerTag: a.attackerTag,
    attackerTH: a.attackerTH,
    attackerRankPct: a.attackerRankPct,
    defenderTag: a.defenderTag,
    defenderTH: a.defenderTH,
    defenderRankPct: a.defenderRankPct,
    isCleanup: a.isCleanup,
    seasonIndex: a.seasonIndex,
  };
}

/** Model input for a hypothetical attack by `attacker` on `defender` (e.g. "a same-TH base at their own rank"). */
export function hypotheticalMatchup(
  attacker: { tag?: Tag; th: number; rankPct: number },
  defender: { tag?: Tag; th: number; rankPct: number },
  seasonIndex?: number,
): MatchupInput {
  return {
    attackerTag: attacker.tag,
    attackerTH: attacker.th,
    attackerRankPct: attacker.rankPct,
    defenderTag: defender.tag,
    defenderTH: defender.th,
    defenderRankPct: defender.rankPct,
    seasonIndex,
  };
}

/** P(stars >= k) for k in 0..3 (k <= 0 gives 1, k > 3 gives 0). */
export function pAtLeast(dist: StarDist, k: number): number {
  let p = 0;
  for (let s = Math.max(0, Math.ceil(k)); s <= 3; s++) p += dist[s] ?? 0;
  return p;
}

/** Expected stars of a star distribution. */
export function expectedStars(dist: StarDist): number {
  return dist[1] + 2 * dist[2] + 3 * dist[3];
}

/**
 * Expected stars an attack adds to the war score when the base already holds `currentBest` stars:
 * sum over k > currentBest of P(stars >= k). With currentBest = 0 this equals expectedStars().
 */
export function expectedNewStars(dist: StarDist, currentBest: number): number {
  const best = Math.min(3, Math.max(0, Math.floor(currentBest)));
  let e = 0;
  for (let k = best + 1; k <= 3; k++) e += pAtLeast(dist, k);
  return e;
}

/** P(3★). */
export function pTriple(dist: StarDist): number {
  return dist[3];
}

/** P(≤1★) — a "low-star" hit. */
export function pLowStar(dist: StarDist): number {
  return dist[0] + dist[1];
}

/** log(p / (1 - p)), with p clamped to [1e-6, 1 - 1e-6]. */
export function logit(p: number): number {
  const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(q / (1 - q));
}

/**
 * Poisson-binomial upper tail: P(K >= k) where K is the number of successes of independent events with
 * probabilities `ps` (e.g. "at least k low-star hits given each hit's own model P(≤1★)"). Exact O(n·k) DP.
 */
export function poissonBinomialTail(ps: readonly number[], k: number): number {
  if (k <= 0) return 1;
  if (k > ps.length) return 0;
  // dist[j] = P(exactly j successes so far) for j < k; tail accumulates P(>= k).
  const dist = new Array<number>(k).fill(0);
  dist[0] = 1;
  let tail = 0;
  for (const raw of ps) {
    const p = Math.min(1, Math.max(0, raw));
    tail += dist[k - 1]! * p;
    for (let j = k - 1; j >= 1; j--) dist[j] = dist[j]! * (1 - p) + dist[j - 1]! * p;
    dist[0] = dist[0]! * (1 - p);
  }
  return Math.min(1, Math.max(0, tail));
}

/**
 * Memoized per-attack predictions: `avg` = an AVERAGE attacker on the same target (attacker effect off,
 * the stars-over-expected baseline), `own` = this attacker on that target (attacker effect on), `env` = the
 * season environment for the attacker's TH (see environmentTriple()).
 */
export interface AttackPredictor {
  avg(a: AttackRecord): StarDist;
  own(a: AttackRecord): StarDist;
  /** environmentTriple(model, a.attackerTH, a.seasonIndex), memoized per (TH, season). */
  env(a: Pick<AttackRecord, 'attackerTH' | 'seasonIndex'>): number;
}

/**
 * The season "environment": P(3★) of an AVERAGE attacker vs an average same-TH base mid-lineup
 * (attacker effect off, both rankPct 0.5). TH19 in the Dec 2026 Champion III season ≈ 0.677.
 */
export function environmentTriple(model: RatingModel, th: number, seasonIndex?: number): number {
  return pTriple(
    model.predict(
      { attackerTH: th, attackerRankPct: 0.5, defenderTH: th, defenderRankPct: 0.5, seasonIndex },
      { attackerEffect: false },
    ),
  );
}

/** Wrap a model with per-attack-record caches (records are immutable, so caching by identity is safe). */
export function attackPredictor(model: RatingModel): AttackPredictor {
  const avgCache = new WeakMap<AttackRecord, StarDist>();
  const ownCache = new WeakMap<AttackRecord, StarDist>();
  const envCache = new Map<string, number>();
  return {
    avg(a) {
      let d = avgCache.get(a);
      if (!d) avgCache.set(a, (d = model.predict(matchupOf(a), { attackerEffect: false })));
      return d;
    },
    own(a) {
      let d = ownCache.get(a);
      if (!d) ownCache.set(a, (d = model.predict(matchupOf(a))));
      return d;
    },
    env(a) {
      const key = `${a.attackerTH}|${a.seasonIndex}`;
      let p = envCache.get(key);
      if (p === undefined) envCache.set(key, (p = environmentTriple(model, a.attackerTH, a.seasonIndex)));
      return p;
    },
  };
}

/** 0★ or 1★. */
export function isLowStar(a: Pick<AttackRecord, 'stars'>): boolean {
  return a.stars <= 1;
}

/** "Hitting up": reach >= reachUp ranks above own position, or a higher TH. */
export function isHitUp(a: Pick<AttackRecord, 'reach' | 'thDiff'>, t: Pick<FlagThresholds, 'reachUp'>): boolean {
  return a.reach >= t.reachUp || a.thDiff > 0;
}

/** "Hitting down": reach <= -reachUp (well below own position), or a lower TH. */
export function isHitDown(a: Pick<AttackRecord, 'reach' | 'thDiff'>, t: Pick<FlagThresholds, 'reachUp'>): boolean {
  return a.reach <= -t.reachUp || a.thDiff < 0;
}

/** Big reach (overreach candidate): reach >= overreach ranks, or a higher TH. Reach alone is not a failure signal. */
export function isOverreach(a: Pick<AttackRecord, 'reach' | 'thDiff'>, t: Pick<FlagThresholds, 'overreach'>): boolean {
  return a.reach >= t.overreach || a.thDiff > 0;
}

/**
 * A risky pick for THIS attacker: own P(3★) below overreachMaxPTriple (70%), or clearly below the season
 * environment on the logit scale (logit(own) − logit(env) < overreachLogitGap = −0.5).
 */
export function isRiskyPick(
  pOwn: number,
  pEnv: number,
  t: Pick<FlagThresholds, 'overreachMaxPTriple'>,
  c: Pick<RuleConstants, 'overreachLogitGap'> = RULE_CONSTANTS,
): boolean {
  return pOwn < t.overreachMaxPTriple || logit(pOwn) - logit(pEnv) < c.overreachLogitGap;
}

/** How much choice an attacker had at the moment of a hit (flags.ts reachChoice, review.ts). */
export interface ReachChoice {
  /** Best expected (new) stars for this attacker on another open base, minus on the chosen target (stars already on a base count). */
  altGain: number;
  /** The best plan — at war start or at the moment of the hit — had this attacker on the chosen target. */
  planned: boolean;
}

/**
 * The reach was a real choice: not forced (another open base was worth at least overreachAltMargin more expected
 * stars to the attacker — a base with stars on it is worth little, nobody re-hits) and not what the plan asked for.
 */
export function isChosenReach(x: ReachChoice, c: Pick<RuleConstants, 'overreachAltMargin'> = RULE_CONSTANTS): boolean {
  return !x.planned && x.altGain >= c.overreachAltMargin - 1e-9;
}

/**
 * A failed overreach (overreach_fail flag, the war review's 'overreach' tag): a big reach (isOverreach) that didn't
 * triple, at risky own odds (isRiskyPick), and a real choice (isChosenReach).
 */
export function isFailedOverreach(
  a: Pick<AttackRecord, 'reach' | 'thDiff' | 'stars'>,
  pOwn: number,
  pEnv: number,
  choice: ReachChoice,
  t: Pick<FlagThresholds, 'overreach' | 'overreachMaxPTriple'>,
  c: Pick<RuleConstants, 'overreachLogitGap' | 'overreachAltMargin'> = RULE_CONSTANTS,
): boolean {
  return isOverreach(a, t) && a.stars < 3 && isRiskyPick(pOwn, pEnv, t, c) && isChosenReach(choice, c);
}

/** Top hitter: rating at/above topHitterXTriple with at least medium confidence. */
export function isTopHitter(r: Pick<PlayerRating, 'xTriple' | 'confidence'>, t: Pick<FlagThresholds, 'topHitterXTriple'>): boolean {
  return r.xTriple >= t.topHitterXTriple && r.confidence !== 'low';
}

/**
 * Easy target: a lower TH, or an AVERAGE attacker's P(3★) on it (`pAvgTriple`) of at least
 * max(easyTargetPTriple, pEnv + easyTargetEnvMargin) — TH19 Dec 2026 ≈ 72%: the bottom 3 and TH18s.
 * Lineup rank alone does not make a base easy (#1–#12 are about equally hard).
 * @param pEnv the season environment for the attacker's TH (environmentTriple); 0 = absolute threshold only
 */
export function isEasyTarget(
  a: Pick<AttackRecord, 'thDiff'>,
  pAvgTriple: number,
  pEnv = 0,
  c: Pick<RuleConstants, 'easyTargetPTriple' | 'easyTargetEnvMargin'> = RULE_CONSTANTS,
): boolean {
  return a.thDiff < 0 || pAvgTriple >= Math.max(c.easyTargetPTriple, pEnv + c.easyTargetEnvMargin);
}

/**
 * "Easy leftover" hit: made with few bases still open (<= RULE_CONSTANTS.leftoverMaxOpenBases) on an easy target
 * (see isEasyTarget).
 */
export function isEasyLeftover(
  a: Pick<AttackRecord, 'openBasesBefore' | 'thDiff'>,
  pAvgTriple: number,
  pEnv = 0,
  c: Pick<RuleConstants, 'leftoverMaxOpenBases' | 'easyTargetPTriple' | 'easyTargetEnvMargin'> = RULE_CONSTANTS,
): boolean {
  return a.openBasesBefore <= c.leftoverMaxOpenBases && isEasyTarget(a, pAvgTriple, pEnv, c);
}
