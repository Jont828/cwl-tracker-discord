/**
 * Bonus-medal presentation helpers (pure; rendered by components/Bonus.tsx and pages/Bonus.tsx).
 *
 * Bonus count = league base + 1 per war win, so while the season runs the count (and with it the
 * cutoff) is "so far" and can still grow; `final` marks the season's end.
 */
import type { BonusRecommendation } from '../../../core/analytics/types';

export type BonusCandidate = BonusRecommendation['candidates'][number];

export interface BonusView {
  /** Recommended players, best score first. */
  recommended: BonusCandidate[];
  /** Eligible but not (yet) recommended, best score first — the first one gets the next bonus. */
  next: BonusCandidate[];
  /** Ruled out (with `disqualified` reasons), best score first. */
  disqualified: BonusCandidate[];
  /** Lowest recommended score: the line to beat. */
  cutoff?: number;
  /** Wars still to play this season (only while the season runs). */
  remainingWars?: number;
  /** Bonuses if every remaining war is won (only while the season runs and wars are left). */
  maxCount?: number;
}

const scoreOf = (c: BonusCandidate): number => (Number.isFinite(c.score) ? c.score : Number.NEGATIVE_INFINITY);

/**
 * Best score first, then more 3★ hits (the core's first tie-break); otherwise the given order is kept (use with
 * a stable sort: the core lists candidates already ranked, including its further tie-breaks).
 */
export function compareCandidates(a: BonusCandidate, b: BonusCandidate): number {
  const d = scoreOf(b) - scoreOf(a);
  return d > 0 ? 1 : d < 0 ? -1 : b.triples - a.triples;
}

/** Split candidates into recommended / next in line / ruled out (a disqualification always wins). */
export function bonusView(bonus: BonusRecommendation, remainingWars?: number): BonusView {
  const disqualified = bonus.candidates.filter((c) => !!c.disqualified).sort(compareCandidates);
  const eligible = bonus.candidates.filter((c) => !c.disqualified);
  const recommended = eligible.filter((c) => c.recommended).sort(compareCandidates);
  const next = eligible.filter((c) => !c.recommended).sort(compareCandidates);
  const last = recommended.at(-1);
  const left = !bonus.final && remainingWars !== undefined && Number.isFinite(remainingWars) && remainingWars > 0 ? remainingWars : undefined;
  return {
    recommended,
    next,
    disqualified,
    cutoff: last && Number.isFinite(last.score) ? last.score : undefined,
    remainingWars: left,
    maxCount: left !== undefined ? bonus.count + left : undefined,
  };
}

/** Score still needed to reach the cutoff (0 = level with it); undefined without a cutoff. */
export function gapToCutoff(c: BonusCandidate, cutoff: number | undefined): number | undefined {
  if (cutoff === undefined || !Number.isFinite(c.score)) return undefined;
  return Math.max(0, cutoff - c.score);
}

/**
 * True when the data follows "a missed attack rules you out" (every candidate with a miss is
 * disqualified), so the page can state that rule without contradicting the recommendation.
 */
export const missesDisqualify = (bonus: BonusRecommendation): boolean =>
  bonus.candidates.some((c) => c.missed > 0) && bonus.candidates.every((c) => c.missed === 0 || !!c.disqualified);

/** State the missed-attack rule separately only when the data follows it and the method sentence doesn't say so. */
export const missRuleNeedsStating = (bonus: BonusRecommendation): boolean => missesDisqualify(bonus) && !/\bmiss/i.test(bonus.method);
