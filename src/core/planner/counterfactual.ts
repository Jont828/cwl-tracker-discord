/**
 * Team-level value of one target choice: at the moment of a hit, compare the best 1:1 assignment of the attackers
 * still to hit (rows) to the open bases (columns) with the best assignment once this attacker is held to the base
 * they actually took. The difference is what the choice cost the TEAM — unlike "the best base for this attacker
 * alone", which is almost always the easiest open base and ignores that someone else then has to take the hard one.
 *
 * Shared by the war review (regret / "what the best plan had instead") and the overreach flags (a reach the best
 * plan at that moment would have made is not an overreach). value[row][col] is typically the expected NEW stars of
 * that attacker on that base given the stars already on it.
 */
import { solveAssignment } from './hungarian';

/** Below this, a choice is treated as matching the plan (float noise / exact ties). */
export const CHOICE_EPS = 1e-9;

export interface ChoiceCounterfactual {
  /** Best total over all rows (the plan at that moment). */
  optimal: number;
  /** value[row][pick] + the best total of the other rows on the other columns. */
  chosen: number;
  /** max(0, optimal − chosen); 0 when the choice is (tied with) the plan. */
  regret: number;
  /** Column the plan gives `row` (-1 when it leaves the row unassigned). */
  planCol: number;
  /** Row the plan puts on `pick` (-1 when none). */
  planRowOnPick: number;
}

/**
 * Counterfactual of `row` taking column `pick`.
 * @param value value[row][col]; -Infinity = forbidden (see solveAssignment).
 */
export function choiceCounterfactual(value: number[][], row: number, pick: number): ChoiceCounterfactual {
  const plan = solveAssignment(value);
  const rest = value.filter((_, r) => r !== row).map((r) => r.filter((_, c) => c !== pick));
  const chosen = (value[row]?.[pick] ?? 0) + solveAssignment(rest).total;
  const gap = plan.total - chosen;
  return {
    optimal: plan.total,
    chosen,
    regret: gap > CHOICE_EPS ? gap : 0,
    planCol: plan.assignment[row] ?? -1,
    planRowOnPick: plan.assignment.indexOf(pick),
  };
}
