/**
 * Flag / analysis thresholds — the single place to tune them.
 *
 * `DEFAULT_THRESHOLDS` holds the tunable `FlagThresholds` contract values (overridable per call via
 * `resolveThresholds()`); `RULE_CONSTANTS` holds the secondary constants the flag, strategy and guidance rules
 * share.
 *
 * Calibration reference (model research, ordinal cumulative-logit model validated on 32.6k attacks with a
 * rolling-origin backtest; out-of-sample P(3★) log loss 0.519 vs 0.735 naive):
 *  - "Environment" = an AVERAGE attacker vs an average same-TH base. First TH19 CWL (Dec 2026), Champion III:
 *    ≈ 67.7% 3★ for enemy positions #1–#12 (they are about equally hard), bottom 3 easier (#13 ≈ 71%,
 *    #14 ≈ 74%, #15 ≈ 76%), one TH lower (TH18 for a TH19) ≈ 84%, one TH higher ≈ 48%. TH19 hit rates run
 *    ≈ 4 points below the TH18 era.
 *  - Reach (ranks above own position) costs only ≈ 0.3 pp of 3★ per rank league-wide, so reaching up is not a
 *    failure signal by itself — the risk is player-specific (a low own P(3★) on the chosen target).
 *  - Best roster attackers ≈ 84–88% vs an average same-TH base.
 */
import type { FlagThresholds } from './types';

/** Default flag thresholds. */
export const DEFAULT_THRESHOLDS: FlagThresholds = Object.freeze({
  /** "Hitting up" for the stat blocks / rate tables: 3+ ranks above own position (or a higher TH). */
  reachUp: 3,
  /** A reach that can make a failed hit an overreach: 5+ ranks up (or any higher TH). */
  overreach: 5,
  /**
   * Own P(3★) on the target below which a failed 5+ reach is an overreach. 70% sits just above the TH19
   * environment (≈ 67.7%), so an average hitter who reaches 5+ and fails is flagged, a strong one is not.
   */
  overreachMaxPTriple: 0.7,
  /** Minimum low-star (≤1★) hits in the window before repeat_low_star is considered at all. */
  repeatLowStar: 2,
  /** Minimum hits in the trend window (RULE_CONSTANTS.trendWindowSeasons) for underperforming / trend shoutouts. */
  minAttacksForTrend: 15,
  /**
   * Materiality floor: mean stars-over-expected per hit must also be at or below this for underperforming.
   * With ≤ 84 hits in 12 seasons the z-test (z < −2 ⇒ ≤ −0.11★/hit) is always stricter, so this only matters
   * for longer windows.
   */
  underperformPerAttack: -0.1,
  /**
   * Rating xTriple at/above which a player counts as a top hitter: ≈ environment + 12 points (TH19: 0.677 + 0.12).
   * Dec 2026: Ikkyo 0.88, Ciribaski 0.87, Lord Thanatos 0.84 (a statistical tie), then Dawsy ≈ 0.80.
   */
  topHitterXTriple: 0.8,
  /** sideOrderPct at/above which an attack counts as "late" (last ~third of our attacks). */
  lateOrderPct: 0.7,
  /** Seasons in the rolling flag window (including current). */
  windowSeasons: 3,
});

/**
 * Merge partial overrides onto `DEFAULT_THRESHOLDS`.
 * Undefined or non-finite override values are ignored; `windowSeasons` is coerced to an integer >= 1.
 */
export function resolveThresholds(partial?: Partial<FlagThresholds>): FlagThresholds {
  const out: FlagThresholds = { ...DEFAULT_THRESHOLDS };
  if (partial) {
    for (const key of Object.keys(DEFAULT_THRESHOLDS) as (keyof FlagThresholds)[]) {
      const v = partial[key];
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    }
  }
  out.windowSeasons = Math.max(1, Math.round(out.windowSeasons));
  return out;
}

/** Secondary constants shared by flags.ts and strategy.ts (not part of the FlagThresholds contract). */
export interface RuleConstants {
  // ── overreach ──
  /** logit(own P3) − logit(environment P3) below which a failed 5+ reach is an overreach even at ≥ 70% odds. */
  overreachLogitGap: number;
  /** A failed overreach is high severity when own P(3★) was below this and the hit got ≤1★. */
  overreachHighPTriple: number;
  /**
   * A reach is only an overreach when it was a CHOICE: another open base was worth at least this many more expected
   * (new) stars to the attacker. Otherwise the pick was forced (e.g. the last attacker with one untouched base left —
   * bases with stars on them are effectively taken, nobody re-hits in Champion CWL).
   */
  overreachAltMargin: number;
  /** overreach_fail flags in the window that make an overreach chronic … */
  chronicOverreachFails: number;
  /** … or this many when they fall in at least two different seasons (two misses in one season is not "chronic"). */
  chronicOverreachMultiSeasonFails: number;

  // ── repeat low-star (Poisson-binomial tail of the window's ≤1★ hits) ──
  /** 'watch' (medium) when P(this many or more ≤1★ hits by bad luck) is below this. */
  repeatLowStarWatchP: number;
  /** 'concerning' (high) when the bad-luck probability is below this … */
  repeatLowStarConcerningP: number;
  /** … or when there are at least this many ≤1★ hits (and the bad-luck probability is below the watch level). */
  repeatLowStarConcerningCount: number;

  // ── long-run trend (underperforming / trend shoutout) ──
  /** Seasons in the trend window. */
  trendWindowSeasons: number;
  /** Typical sd of stars-over-expected per hit; z = mean / (sd / √n). */
  soePerAttackSd: number;
  /** underperforming (medium) when z is below this. */
  underperformZ: number;
  /** underperforming (high) when z is below this … */
  underperformHighZ: number;
  /**
   * … and the flag window (windowSeasons) has at least this many hits, also below expectation. When the flag window or
   * this season is at/above expectation the trend is an older pattern: 'low' (a note), not a bench call.
   */
  underperformHighMinWindowHits: number;
  /** Trend shoutout when z is above this (current eligible roster only). */
  outperformZ: number;

  // ── easy targets / top hitters / leftovers ──
  /**
   * Easy target: a lower TH, or an average-attacker P(3★) of at least max(easyTargetPTriple, environment +
   * easyTargetEnvMargin). TH19 Dec 2026: max(70%, 67.7% + 4) ≈ 72% — the bottom 3 (#13 ≈ 71%, #14 ≈ 74%,
   * #15 ≈ 76%) and TH18s (≈ 84%). Rank alone does not make a base easy: #1–#12 are about equally hard.
   */
  easyTargetPTriple: number;
  easyTargetEnvMargin: number;
  /** A hit made with at most this many enemy bases still open counts as a "leftover" hit. */
  leftoverMaxOpenBases: number;
  /**
   * @deprecated No longer used: late_top_hitter is always 'low' (never 'info', the shoutout level). Kept so existing
   * RuleConstants objects stay valid.
   */
  lateTopHitterLowLeftovers: number;
  /** An open base is "easier" than the chosen target when its P(3★) is higher by more than this. */
  easierBaseMargin: number;
  /**
   * wasted_top_hitter: a still-open base counts as harder than the easy target when an average attacker's P(3★)
   * on it is at least this much lower (same margin as the war review's "hard" bases).
   */
  wastedHardGap: number;

  // ── shoutouts ──
  /** Current 3★ streak that earns a shoutout. */
  shoutoutTripleStreak: number;
  /** Minimum attacks for a perfect-season shoutout. */
  perfectSeasonMinAttacks: number;
  /** Minimum current-season attacks to compete for a top stars-over-expected shoutout. */
  topPerformerMinAttacks: number;
  /** How many top stars-over-expected performers get a shoutout. */
  topPerformerCount: number;

  // ── target guidance / comfort zones ──
  /** anchor: P(3★) on a top-3 same-TH base at least this … */
  anchorMinPTop3: number;
  /** … and at least this far above the environment (TH19: max(0.80, 0.677 + 0.12) = 0.80). */
  anchorEnvMargin: number;
  /** flex: P(3★) on an average same-TH base at least this far above the environment (TH19: ≥ ≈ 72%). */
  flexEnvMargin: number;
  /** Comfort zone: keep P(3★) ≥ max(comfortPTriple, environment + comfortEnvMargin) (TH19: ≥ ≈ 78%). */
  comfortPTriple: number;
  comfortEnvMargin: number;
  /** Enemy rank used for "a top-3 base" (2 of 15 → rankPct 1/14) and, counted from the bottom, a bottom-3 base. */
  top3Rank: number;
  /** Team size assumed when the season's war size is unknown. */
  defaultTeamSize: number;
}

/** Default secondary constants (tunable here, in one place). */
export const RULE_CONSTANTS: Readonly<RuleConstants> = Object.freeze({
  overreachLogitGap: -0.5, // TH19 environment 67.7% → flags own odds under ≈ 56% even if the 70% rule did not
  overreachHighPTriple: 0.6,
  overreachAltMargin: 0.1,
  chronicOverreachFails: 3,
  chronicOverreachMultiSeasonFails: 2,

  repeatLowStarWatchP: 0.1,
  repeatLowStarConcerningP: 0.02,
  repeatLowStarConcerningCount: 3,

  trendWindowSeasons: 12,
  soePerAttackSd: 0.5,
  underperformZ: -2,
  underperformHighZ: -3,
  underperformHighMinWindowHits: 6,
  outperformZ: 2,

  easyTargetPTriple: 0.7,
  easyTargetEnvMargin: 0.04,
  leftoverMaxOpenBases: 3,
  lateTopHitterLowLeftovers: 2,
  easierBaseMargin: 0.02,
  wastedHardGap: 0.05,

  shoutoutTripleStreak: 7,
  perfectSeasonMinAttacks: 4,
  topPerformerMinAttacks: 3,
  topPerformerCount: 3,

  anchorMinPTop3: 0.8,
  anchorEnvMargin: 0.12,
  flexEnvMargin: 0.04,
  comfortPTriple: 0.75,
  comfortEnvMargin: 0.1,
  top3Rank: 2,
  defaultTeamSize: 15,
});
