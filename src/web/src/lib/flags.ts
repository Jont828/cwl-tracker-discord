/**
 * Flag kinds: labels, explanations (built from the thresholds and rule constants the flags use), the stretch of
 * seasons each flag covers, and grouping helpers. A flag is a prompt for a conversation, not a verdict.
 */
import { RULE_CONSTANTS, type RuleConstants } from '../../../core/analytics/thresholds';
import type { Flag, FlagKind, FlagSeverity, FlagThresholds } from '../../../core/analytics/types';
import { pct } from './format';

export const SEVERITIES: readonly FlagSeverity[] = ['high', 'medium', 'low', 'info'];
export const SEVERITY_RANK: Record<FlagSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 };
/** 'info' is used for shout-outs only (every flag worth a word is high, medium or low). */
export const SEVERITY_LABEL: Record<FlagSeverity, string> = { high: 'High', medium: 'Medium', low: 'Low', info: 'Shout-out' };
/** What each severity asks of a leader — a conversation, never a verdict. */
export const SEVERITY_MEANING: Record<FlagSeverity, string> = {
  high: 'talk before the next lineup',
  medium: 'worth a word',
  low: 'keep an eye on it',
  info: 'praise',
};

export const FLAG_KINDS: readonly FlagKind[] = [
  'missed_attack',
  'low_star',
  'repeat_low_star',
  'overreach_fail',
  'chronic_overreach',
  'underperforming',
  'zero_value_hit',
  'late_top_hitter',
  'wasted_top_hitter',
  'shoutout',
];

export const FLAG_LABEL: Record<FlagKind, string> = {
  missed_attack: 'Missed attack',
  low_star: 'Low-star hit',
  repeat_low_star: 'Repeat low stars',
  overreach_fail: 'Overreach',
  chronic_overreach: 'Chronic overreach',
  underperforming: 'Underperforming',
  zero_value_hit: 'Zero-value hit',
  late_top_hitter: 'Late top hitter',
  wasted_top_hitter: 'Top hitter on an easy base',
  shoutout: 'Shout-out',
};

/**
 * The rule constants the explanations quote (core/analytics/thresholds.ts; the flags are built with the same ones).
 * chronicOverreachMultiSeasonFails is optional for older callers (default: RULE_CONSTANTS).
 */
export type FlagRuleConstants = Pick<RuleConstants, 'chronicOverreachFails' | 'trendWindowSeasons' | 'underperformZ'> &
  Partial<Pick<RuleConstants, 'chronicOverreachMultiSeasonFails'>>;

const lastSeasons = (n: number) => `the last ${n} season${n === 1 ? '' : 's'}`;

/** "Last 3 seasons" / "This season": the stretch a window-level flag covers, as a label. */
export const seasonsWindowLabel = (n: number): string => (n === 1 ? 'This season' : `Last ${n} seasons`);

/** Seasons the long-run trend rules look at (underperforming, the trend shout-out): never shorter than the flag window. */
export const trendSeasons = (t: Pick<FlagThresholds, 'windowSeasons'>, c: Pick<RuleConstants, 'trendWindowSeasons'> = RULE_CONSTANTS): number =>
  Math.max(t.windowSeasons, c.trendWindowSeasons);

/** Overreaches only count when the reach was a choice (core/analytics/flags.ts: a better base open, not the plan's pick). */
const BY_CHOICE = "only counted when a better base was open and the plan didn't send them there";

/**
 * One-sentence explanation of each kind, from the thresholds the snapshot was built with and the rule constants
 * of core/analytics/flags.ts — the same numbers the rules use, so the text can't drift from them.
 */
export function flagExplanations(t: FlagThresholds, c: FlagRuleConstants = RULE_CONSTANTS): Record<FlagKind, string> {
  const window = lastSeasons(t.windowSeasons);
  const trend = lastSeasons(trendSeasons(t, c));
  const multiSeason = c.chronicOverreachMultiSeasonFails ?? RULE_CONSTANTS.chronicOverreachMultiSeasonFails;
  const risky = `under ${pct(t.overreachMaxPTriple)} 3★ odds for them (or odds well below the season's norm)`;
  return {
    missed_attack: 'In the war lineup but never attacked — up to 3★ left on the table.',
    low_star: 'A 0★ or 1★ attack.',
    repeat_low_star: `${t.repeatLowStar}+ hits of 1★ or less in ${window}, more than bad luck explains for their skill on those targets — a pattern, not a one-off.`,
    overreach_fail: `Hit ${t.overreach}+ spots above their own rank or a higher TH at ${risky} and didn't triple — ${BY_CHOICE}.`,
    chronic_overreach: `${c.chronicOverreachFails}+ failed overreaches in ${window}, or ${multiSeason} in different seasons — ${BY_CHOICE}.`,
    underperforming: `${t.minAttacksForTrend}+ hits over ${trend} clearly below an average attacker on the same targets — a gap more than ${Math.abs(c.underperformZ)}× the normal luck for that many hits.`,
    zero_value_hit: 'The attack added no stars to the war score (for example, hitting a base that was already tripled).',
    late_top_hitter: `A top hitter (rating ${pct(t.topHitterXTriple)}+) who usually attacks late (${pct(t.lateOrderPct)}+ through our order) and ends up on easy leftovers.`,
    wasted_top_hitter: "A top hitter took an easy base (a lower TH or the bottom of the lineup) while a harder base was still open — one the war then failed to 3★.",
    shoutout: 'Positive callout: a perfect season, a long 3★ streak or the best stars over expected.',
  };
}

/**
 * How many seasons a flag looks back over, for the flags that sum up a stretch of play: habits use the flag window
 * (windowSeasons), long-run trends (underperforming, the trend shout-out) the longer trend window. Undefined for a
 * flag about one war or one season — its own season (and round) date it.
 */
export function flagWindowSeasons(
  flag: Pick<Flag, 'kind' | 'id'>,
  t: Pick<FlagThresholds, 'windowSeasons'>,
  c: Pick<RuleConstants, 'trendWindowSeasons'> = RULE_CONSTANTS,
): number | undefined {
  switch (flag.kind) {
    case 'repeat_low_star':
    case 'chronic_overreach':
    case 'late_top_hitter':
      return t.windowSeasons;
    case 'underperforming':
      return trendSeasons(t, c);
    case 'shoutout':
      // Shout-out ids end in what they are for (core/analytics/flags.ts): ':trend' is the long-run one.
      return flag.id.endsWith(':trend') ? trendSeasons(t, c) : undefined;
    default:
      return undefined;
  }
}

export interface PlayerFlagGroup {
  playerTag: string;
  playerName: string;
  flags: Flag[];
  worst: FlagSeverity;
}

/**
 * Severity only. Use with a stable sort on flags as the snapshot lists them (already most recent first
 * within a severity — season ids aren't chronologically sortable as strings, so recency isn't recomputed).
 */
export function compareFlags(a: Flag, b: Flag): number {
  return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
}

/** Group by player; groups ordered by worst severity, then number of serious flags, then name. */
export function groupByPlayer(flags: readonly Flag[]): PlayerFlagGroup[] {
  const groups = new Map<string, PlayerFlagGroup>();
  for (const f of flags) {
    const g = groups.get(f.playerTag) ?? { playerTag: f.playerTag, playerName: f.playerName, flags: [], worst: 'info' as FlagSeverity };
    g.flags.push(f);
    if (SEVERITY_RANK[f.severity] < SEVERITY_RANK[g.worst]) g.worst = f.severity;
    groups.set(f.playerTag, g);
  }
  const serious = (g: PlayerFlagGroup) => g.flags.filter((f) => f.severity === 'high' || f.severity === 'medium').length;
  return [...groups.values()]
    .map((g) => ({ ...g, flags: [...g.flags].sort(compareFlags) }))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.worst] - SEVERITY_RANK[b.worst] || serious(b) - serious(a) || b.flags.length - a.flags.length || a.playerName.localeCompare(b.playerName),
    );
}

/** Group by severity (high → info); flags keep the snapshot's (recency) order inside a group. */
export function groupBySeverity(flags: readonly Flag[]): { severity: FlagSeverity; flags: Flag[] }[] {
  return SEVERITIES.map((severity) => ({
    severity,
    flags: flags.filter((f) => f.severity === severity).sort(compareFlags),
  })).filter((g) => g.flags.length > 0);
}

export const isSeverity = (x: string): x is FlagSeverity => (SEVERITIES as readonly string[]).includes(x);
export const isFlagKind = (x: string): x is FlagKind => (FLAG_KINDS as readonly string[]).includes(x);
