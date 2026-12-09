import { describe, expect, it } from 'vitest';
import {
  environmentTriple,
  expectedNewStars,
  expectedStars,
  isEasyLeftover,
  isEasyTarget,
  isHitDown,
  isHitUp,
  isOverreach,
  isRiskyPick,
  isTopHitter,
  logit,
  matchupOf,
  pAtLeast,
  pLowStar,
  poissonBinomialTail,
  pTriple,
} from '../../src/core/analytics/matchup';
import { DEFAULT_THRESHOLDS, RULE_CONSTANTS, resolveThresholds } from '../../src/core/analytics/thresholds';
import type { AttackRecord, StarDist } from '../../src/core/analytics/types';
import { loadDataset } from '../helpers/data';
import { stubModel } from './fixtures';

describe('thresholds', () => {
  it('has the documented defaults', () => {
    expect(DEFAULT_THRESHOLDS).toEqual({
      reachUp: 3,
      overreach: 5,
      overreachMaxPTriple: 0.7,
      repeatLowStar: 2,
      minAttacksForTrend: 15,
      underperformPerAttack: -0.1,
      topHitterXTriple: 0.8,
      lateOrderPct: 0.7,
      windowSeasons: 3,
    });
    expect(Object.isFrozen(DEFAULT_THRESHOLDS)).toBe(true);
    expect(Object.isFrozen(RULE_CONSTANTS)).toBe(true);
  });

  it('encodes the research calibration', () => {
    const c = RULE_CONSTANTS;
    expect([c.overreachLogitGap, c.overreachHighPTriple, c.overreachAltMargin]).toEqual([-0.5, 0.6, 0.1]);
    // Chronic: 3 fails, or 2 in different seasons (two in one season is not a habit).
    expect([c.chronicOverreachFails, c.chronicOverreachMultiSeasonFails]).toEqual([3, 2]);
    expect(c.underperformHighMinWindowHits).toBe(6);
    expect([c.repeatLowStarWatchP, c.repeatLowStarConcerningP, c.repeatLowStarConcerningCount]).toEqual([0.1, 0.02, 3]);
    expect([c.trendWindowSeasons, c.soePerAttackSd, c.underperformZ, c.underperformHighZ, c.outperformZ]).toEqual([12, 0.5, -2, -3, 2]);
    expect([c.anchorMinPTop3, c.anchorEnvMargin, c.flexEnvMargin, c.comfortPTriple, c.comfortEnvMargin]).toEqual([0.8, 0.12, 0.04, 0.75, 0.1]);
    // TH19 Dec 2026 environment (67.7%): the z-test is stricter than the materiality floor for <= 84 hits.
    expect(-2 * (c.soePerAttackSd / Math.sqrt(84))).toBeLessThan(DEFAULT_THRESHOLDS.underperformPerAttack);
  });

  it('merges overrides and ignores undefined / non-finite values', () => {
    expect(resolveThresholds()).toEqual(DEFAULT_THRESHOLDS);
    expect(resolveThresholds()).not.toBe(DEFAULT_THRESHOLDS);
    const t = resolveThresholds({ reachUp: 4, overreach: undefined, lateOrderPct: Number.NaN, windowSeasons: 2.6 });
    expect(t.reachUp).toBe(4);
    expect(t.overreach).toBe(5);
    expect(t.lateOrderPct).toBe(0.7);
    expect(t.windowSeasons).toBe(3);
    expect(resolveThresholds({ windowSeasons: 0 }).windowSeasons).toBe(1);
  });
});

describe('matchup helpers', () => {
  const dist: StarDist = [0.1, 0.2, 0.3, 0.4];

  it('reads star distributions', () => {
    expect(pTriple(dist)).toBe(0.4);
    expect(expectedStars(dist)).toBeCloseTo(2.0, 10);
    expect(pAtLeast(dist, 0)).toBeCloseTo(1, 10);
    expect(pAtLeast(dist, 2)).toBeCloseTo(0.7, 10);
    expect(pAtLeast(dist, 4)).toBe(0);
  });

  it('expectedNewStars only counts stars above the current best', () => {
    expect(expectedNewStars(dist, 0)).toBeCloseTo(expectedStars(dist), 10);
    expect(expectedNewStars(dist, 1)).toBeCloseTo(0.7 + 0.4, 10);
    expect(expectedNewStars(dist, 2)).toBeCloseTo(0.4, 10);
    expect(expectedNewStars(dist, 3)).toBe(0);
    expect(expectedNewStars(dist, -1)).toBeCloseTo(2.0, 10);
  });

  it('classifies attacks', () => {
    const t = DEFAULT_THRESHOLDS;
    expect(isHitUp({ reach: 3, thDiff: 0 }, t)).toBe(true);
    expect(isHitUp({ reach: 0, thDiff: 1 }, t)).toBe(true);
    expect(isHitUp({ reach: 2, thDiff: 0 }, t)).toBe(false);
    expect(isHitDown({ reach: -3, thDiff: 0 }, t)).toBe(true);
    expect(isHitDown({ reach: 0, thDiff: -1 }, t)).toBe(true);
    expect(isOverreach({ reach: 5, thDiff: 0 }, t)).toBe(true);
    expect(isOverreach({ reach: 4, thDiff: 0 }, t)).toBe(false);
    expect(isOverreach({ reach: -3, thDiff: 1 }, t)).toBe(true);
    expect(isTopHitter({ xTriple: 0.8, confidence: 'medium' }, t)).toBe(true);
    expect(isTopHitter({ xTriple: 0.79, confidence: 'high' }, t)).toBe(false);
    expect(isTopHitter({ xTriple: 0.9, confidence: 'low' }, t)).toBe(false);
  });

  it('risky picks: own odds under 70%, or clearly under the environment on the logit scale', () => {
    const t = DEFAULT_THRESHOLDS;
    expect(isRiskyPick(0.69, 0.677, t)).toBe(true); // TH19 environment: the 70% rule
    expect(isRiskyPick(0.72, 0.677, t)).toBe(false);
    // Easy environment (90%): 80% is > 70% but logit(0.8) - logit(0.9) = -0.81 < -0.5.
    expect(isRiskyPick(0.8, 0.9, t)).toBe(true);
    expect(isRiskyPick(0.86, 0.9, t)).toBe(false); // gap -0.38
  });

  it('easy targets are relative to the environment; rank alone is not easy', () => {
    // TH19 Dec 2026: threshold max(0.70, 0.677 + 0.04) ≈ 0.717 — the bottom 3 (71-76%) and TH18s (84%).
    expect(isEasyTarget({ thDiff: 0 }, 0.76, 0.677)).toBe(true);
    expect(isEasyTarget({ thDiff: 0 }, 0.7, 0.677)).toBe(false);
    expect(isEasyTarget({ thDiff: -1 }, 0.1, 0.677)).toBe(true); // a lower TH is always easy
    expect(isEasyTarget({ thDiff: 0 }, 0.85, 0.85)).toBe(false); // easy environment: needs ≥ 0.89
    expect(isEasyTarget({ thDiff: 0 }, 0.7)).toBe(true); // no environment: absolute 70%
    const leftover = { openBasesBefore: 2, thDiff: 0 };
    expect(isEasyLeftover(leftover, 0.76, 0.677)).toBe(true);
    expect(isEasyLeftover(leftover, 0.68, 0.677)).toBe(false); // #1-#12 are equally hard: not easy
    expect(isEasyLeftover({ ...leftover, thDiff: -1 }, 0.1, 0.677)).toBe(true);
    expect(isEasyLeftover({ ...leftover, openBasesBefore: 4 }, 0.95, 0.677)).toBe(false); // not a leftover
  });

  it('logit, P(≤1★) and the Poisson-binomial tail', () => {
    expect(logit(0.5)).toBe(0);
    expect(logit(0.75)).toBeCloseTo(Math.log(3), 10);
    expect(Number.isFinite(logit(0))).toBe(true);
    expect(Number.isFinite(logit(1))).toBe(true);
    expect(pLowStar([0.1, 0.2, 0.3, 0.4])).toBeCloseTo(0.3, 10);
    expect(poissonBinomialTail([0.5, 0.5], 0)).toBe(1);
    expect(poissonBinomialTail([0.5, 0.5], 1)).toBeCloseTo(0.75, 10);
    expect(poissonBinomialTail([0.5, 0.5], 2)).toBeCloseTo(0.25, 10);
    expect(poissonBinomialTail([0.5, 0.5], 3)).toBe(0);
    // Matches the binomial when all p are equal: P(X >= 2), X ~ Bin(15, 0.03).
    const binom = 1 - 0.97 ** 15 - 15 * 0.03 * 0.97 ** 14;
    expect(poissonBinomialTail(Array(15).fill(0.03), 2)).toBeCloseTo(binom, 10);
    // Mixed probabilities, brute force over all 2^4 outcomes.
    const ps = [0.1, 0.4, 0.05, 0.7];
    let brute = 0;
    for (let mask = 0; mask < 16; mask++) {
      let p = 1;
      let k = 0;
      ps.forEach((q, i) => {
        const hit = (mask >> i) & 1;
        p *= hit ? q : 1 - q;
        k += hit;
      });
      if (k >= 2) brute += p;
    }
    expect(poissonBinomialTail(ps, 2)).toBeCloseTo(brute, 10);
  });

  it('environment = average attacker vs average same-TH base, mid-lineup', () => {
    const model = stubModel({ skills: { '#X': 0.2 } });
    expect(environmentTriple(model, 19, 3)).toBeCloseTo(0.7, 10);
    const call = model.calls.at(-1)!;
    expect(call.o).toEqual({ attackerEffect: false });
    expect(call.m).toEqual({ attackerTH: 19, attackerRankPct: 0.5, defenderTH: 19, defenderRankPct: 0.5, seasonIndex: 3 });
  });

  it('maps an attack record to a model input', () => {
    const a = loadDataset().attacks.find((x) => x.isCleanup)!;
    const m = matchupOf(a as AttackRecord);
    expect(m).toEqual({
      attackerTag: a.attackerTag,
      attackerTH: a.attackerTH,
      attackerRankPct: a.attackerRankPct,
      defenderTag: a.defenderTag,
      defenderTH: a.defenderTH,
      defenderRankPct: a.defenderRankPct,
      isCleanup: true,
      seasonIndex: a.seasonIndex,
    });
  });
});
