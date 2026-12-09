/** War planner: live target assignment, hindsight war review and lineup recommendation. */
export { solveAssignment, type AssignmentResult } from './hungarian';
export { CHOICE_EPS, choiceCounterfactual, type ChoiceCounterfactual } from './counterfactual';
export {
  baseDifficulty,
  expectedGainOver,
  expectedNewStars,
  expectedStars,
  formatPct,
  formatRanks,
  formatStars,
  joinNames,
  lineupSize,
  matchupFor,
  maxStarsDist,
  ordinal,
  pAtLeast,
  pointDist,
  progressOf,
  warStateFor,
  type BaseProgress,
  type OurWarState,
} from './state';
export { buildWarPlan, LOW_P_TRIPLE, type BuildWarPlanOptions } from './plan';
export {
  DEFAULT_REVIEW_THRESHOLDS,
  EASY_BASE_P_TRIPLE,
  reviewWar,
  type ReviewThresholds,
  type ReviewWarOptions,
} from './review';
export {
  assessStakes,
  CWL_ROUNDS,
  ONE_WAR_SWING,
  recommendLineup,
  STAKES_BAND,
  type LineupMode,
  type RecommendLineupInput,
} from './lineup';
