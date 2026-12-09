/**
 * Baseline matchup model — simple, robust, explainable. Used as:
 *  - a fallback when the main model is unavailable,
 *  - a test double for planner/stats code,
 *  - the "M1" comparison point in backtests.
 *
 * P(stars >= k | matchup) = sigmoid( logit(P_league(stars >= k | thDiff bucket, defender tier)) + delta_attacker )
 * where delta_attacker is an empirical-Bayes shrunk log-odds shift estimated from the attacker's
 * recency-weighted triples vs. what the league baseline expected on the same targets.
 */
import type { Tag } from '../types';
import type { AttackRecord, MatchupInput, ModelParams, PlayerRating, PredictOptions, RatingModel, StarDist } from '../analytics/types';

export interface BaselineParams extends ModelParams {
  kind: 'baseline';
  /** Cumulative P(stars>=k) k=1..3 by key `${thDiffBucket}|${tier}`; tier: 0 = top third, 1 = rest. */
  cells: Record<string, [number, number, number]>;
  attackers: Record<Tag, { delta: number; sd: number; n: number; nEff: number; th: number }>;
  hyper: { halfLifeSeasons: number; priorStrength: number };
}

const clampP = (p: number) => Math.min(1 - 1e-6, Math.max(1e-6, p));
export const logit = (p: number) => Math.log(clampP(p) / (1 - clampP(p)));
export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

export function thBucket(thDiff: number): number {
  return Math.max(-2, Math.min(1, Math.round(thDiff)));
}
const tierOf = (rankPct: number) => (rankPct <= 1 / 3 ? 0 : 1);
const cellKey = (thDiff: number, defenderRankPct: number) => `${thBucket(thDiff)}|${tierOf(defenderRankPct)}`;

/** Convert cumulative probabilities P(>=1), P(>=2), P(>=3) (non-increasing) into a star distribution. */
export function cumToDist(c: [number, number, number]): StarDist {
  const c1 = clampP(c[0]);
  const c2 = Math.min(c1, clampP(c[1]));
  const c3 = Math.min(c2, clampP(c[2]));
  return [1 - c1, c1 - c2, c2 - c3, c3];
}

export function fitBaselineModel(
  attacks: AttackRecord[],
  opts: { halfLifeSeasons?: number; priorStrength?: number; fittedAt?: string } = {},
): BaselineParams {
  const halfLife = opts.halfLifeSeasons ?? 8;
  const kappa = opts.priorStrength ?? 12;
  const latest = attacks.reduce((m, a) => Math.max(m, a.seasonIndex), 0);
  const w = (a: AttackRecord) => Math.pow(0.5, (latest - a.seasonIndex) / halfLife);

  // League cells with a weak prior toward the global distribution.
  const global = [0, 0, 0, 0];
  for (const a of attacks) global[a.stars] = (global[a.stars] ?? 0) + w(a);
  const gTot = global.reduce((s, x) => s + x, 0) || 1;
  const gCum: [number, number, number] = [
    (global[1]! + global[2]! + global[3]!) / gTot,
    (global[2]! + global[3]!) / gTot,
    global[3]! / gTot,
  ];
  const acc = new Map<string, number[]>();
  for (const a of attacks) {
    const k = cellKey(a.thDiff, a.defenderRankPct);
    const v = acc.get(k) ?? [0, 0, 0, 0];
    v[a.stars] = (v[a.stars] ?? 0) + w(a);
    acc.set(k, v);
  }
  const cells: BaselineParams['cells'] = {};
  const prior = 20;
  for (const b of [-2, -1, 0, 1]) {
    for (const t of [0, 1]) {
      const v = acc.get(`${b}|${t}`) ?? [0, 0, 0, 0];
      const tot = v.reduce((s, x) => s + x, 0);
      // Shift the prior for TH-diff buckets: hitting down is easier, up is harder.
      const shift = b * 1.0;
      const pc = gCum.map((p) => sigmoid(logit(p) - shift)) as [number, number, number];
      cells[`${b}|${t}`] = [
        (v[1]! + v[2]! + v[3]! + prior * pc[0]) / (tot + prior),
        (v[2]! + v[3]! + prior * pc[1]) / (tot + prior),
        (v[3]! + prior * pc[2]) / (tot + prior),
      ];
    }
  }
  const base = (a: { thDiff: number; defenderRankPct: number }) => cells[cellKey(a.thDiff, a.defenderRankPct)] ?? gCum;

  // Attacker shifts.
  const per = new Map<Tag, { t: number; e: number; n: number; nEff: number; th: number; lastSeason: number }>();
  for (const a of attacks) {
    const wt = w(a);
    const p3 = base(a)[2];
    const s = per.get(a.attackerTag) ?? { t: 0, e: 0, n: 0, nEff: 0, th: a.attackerTH, lastSeason: -1 };
    s.t += wt * (a.stars === 3 ? 1 : 0);
    s.e += wt * p3;
    s.n += 1;
    s.nEff += wt;
    if (a.seasonIndex >= s.lastSeason) {
      s.lastSeason = a.seasonIndex;
      s.th = a.attackerTH;
    }
    per.set(a.attackerTag, s);
  }
  const attackers: BaselineParams['attackers'] = {};
  for (const [tag, s] of per) {
    const eMean = s.nEff > 0 ? s.e / s.nEff : 0.5;
    const shrunk = (s.t + kappa * eMean) / (s.nEff + kappa);
    const delta = logit(shrunk) - logit(eMean);
    const sd = 1 / Math.sqrt(Math.max(1e-6, (s.nEff + kappa) * shrunk * (1 - shrunk)));
    attackers[tag] = { delta, sd, n: s.n, nEff: s.nEff, th: s.th };
  }
  return {
    kind: 'baseline',
    version: 1,
    fittedAt: opts.fittedAt ?? new Date().toISOString(),
    latestSeasonIndex: latest,
    cells,
    attackers,
    hyper: { halfLifeSeasons: halfLife, priorStrength: kappa },
  };
}

export function createBaselineModel(params: BaselineParams): RatingModel {
  const gCum = params.cells['0|1'] ?? [0.97, 0.85, 0.5];
  const predict = (m: MatchupInput, opts: PredictOptions = {}): StarDist => {
    const c = params.cells[cellKey(m.defenderTH - m.attackerTH, m.defenderRankPct)] ?? gCum;
    const d = opts.attackerEffect === false || !m.attackerTag ? 0 : params.attackers[m.attackerTag]?.delta ?? 0;
    return cumToDist([sigmoid(logit(c[0]) + d), sigmoid(logit(c[1]) + d), sigmoid(logit(c[2]) + d)]);
  };
  // The baseline has no season effects, so a seasonIndex (RatingModel.rating's optional third argument) changes nothing.
  const rating = (tag: Tag, th: number): PlayerRating => {
    const a = params.attackers[tag];
    const d = a?.delta ?? 0;
    const sd = a?.sd ?? 0.6;
    const mid = params.cells['0|1'] ?? gCum;
    const top = params.cells['0|0'] ?? gCum;
    const nEff = a?.nEff ?? 0;
    return {
      tag,
      th,
      skill: d,
      skillSd: sd,
      xTriple: sigmoid(logit(mid[2]) + d),
      xTripleTop: sigmoid(logit(top[2]) + d),
      xTripleLow: sigmoid(logit(mid[2]) + d - 1.2816 * sd),
      xTripleHigh: sigmoid(logit(mid[2]) + d + 1.2816 * sd),
      nEff,
      n: a?.n ?? 0,
      confidence: nEff >= 15 ? 'high' : nEff >= 6 ? 'medium' : 'low',
    };
  };
  return { params, predict, rating, knowsAttacker: (tag) => !!params.attackers[tag] };
}
