/**
 * Shared analytics contracts. Implementations live in:
 *   dataset.ts            buildDataset()            (enriched attacks, missed hits, war index)
 *   ../model/*            fitModel()/createModel()  (rating + matchup probabilities)
 *   stats.ts, flags.ts, standings.ts, strategy.ts   (player stats, bench/talk-to flags, standings, insights)
 *   ../planner/*          war plan (live target assignment), war review (hindsight), lineup recommendation
 *   ../snapshot.ts        buildSnapshot()           (the JSON bundle consumed by the website + Discord bot)
 *
 * Positions: `rank` is 1..teamSize within the in-war lineup (1 = top). `rankPct` = (rank-1)/(teamSize-1),
 * 0 = top, 1 = bottom. `reach` = attackerRank - defenderRank (positive = hitting a higher-ranked base, i.e. "up").
 */
import type { GroupState, Tag, WarState } from '../types';

// ───────────────────────────── Dataset ─────────────────────────────

export interface SeasonInfo {
  id: string;
  /** 0 = oldest stored season. */
  index: number;
  startTime?: string;
  state: GroupState;
  league?: { id: number; name: string };
  warSize: number;
}

export interface WarInfo {
  warTag: Tag;
  season: string;
  seasonIndex: number;
  round: number;
  state: WarState;
  teamSize: number;
  startTime?: string;
  endTime?: string;
  battleModifier?: string;
  /** [clan, opponent] as in the API. */
  sides: [WarSideInfo, WarSideInfo];
  /** 0 or 1 if our clan is in this war, else null. */
  ourSide: 0 | 1 | null;
}

export interface WarSideInfo {
  tag: Tag;
  name: string;
  badgeUrl?: string;
  stars: number;
  destruction: number;
  attacksUsed: number;
  /** Lineup in rank order. */
  lineup: { tag: Tag; name: string; th: number; rank: number; mapPosition: number }[];
}

export interface AttackRecord {
  /** `${warTag}:${order}` — unique. */
  id: string;
  season: string;
  seasonIndex: number;
  round: number;
  warTag: Tag;
  warState: WarState;
  teamSize: number;
  attackerClan: Tag;
  defenderClan: Tag;
  /** Attacker belongs to our clan. */
  isOurs: boolean;

  attackerTag: Tag;
  attackerName: string;
  attackerTH: number;
  attackerRank: number;
  attackerRankPct: number;

  defenderTag: Tag;
  defenderName: string;
  defenderTH: number;
  defenderRank: number;
  defenderRankPct: number;

  stars: number;
  destruction: number;
  /** Global order in the war (both sides interleaved). */
  order: number;
  duration: number;

  /** defenderTH - attackerTH (positive = hitting a higher TH). */
  thDiff: number;
  /** attackerRank - defenderRank (positive = hitting up the map). */
  reach: number;

  /** Best stars/destruction on this defender from this side's earlier attacks (0 if first hit). */
  priorBestStars: number;
  priorBestDestruction: number;
  /** Earlier attacks by this side on this defender. */
  priorAttempts: number;
  isCleanup: boolean;
  /** Stars this attack added to the war score: max(0, stars - priorBestStars). */
  newStars: number;

  /** 1-based index of this attack among its side's attacks (by order). */
  sideAttackIndex: number;
  /** (sideAttackIndex-1)/(teamSize-1): 0 = side's first attack, 1 = last possible. */
  sideOrderPct: number;
  /** Bases on the defending lineup not yet 3-starred by this side before this attack. */
  openBasesBefore: number;
  /** Lowest rank (hardest) among those open bases before this attack; 0 if none. */
  hardestOpenRankBefore: number;
  /**
   * Bases this side had not attacked at all before this attack (the target excluded). In Champion CWL nobody
   * re-hits a base, so a base with stars on it is effectively taken: these are the real alternatives.
   */
  untouchedBasesBefore?: number;
  /** Lowest rank (top of the lineup) among those untouched bases; 0 if none. */
  hardestUntouchedRankBefore?: number;
}

export interface MissedAttack {
  season: string;
  seasonIndex: number;
  round: number;
  warTag: Tag;
  clanTag: Tag;
  isOurs: boolean;
  playerTag: Tag;
  playerName: string;
  th: number;
  rank: number;
  teamSize: number;
}

export interface Dataset {
  ourClanTag: Tag;
  /** Chronological (oldest first). */
  seasons: SeasonInfo[];
  wars: WarInfo[];
  /** All attacks from wars in state warEnded or inWar, every clan in the group. Sorted by seasonIndex, round, warTag, order. */
  attacks: AttackRecord[];
  /** Missed attacks in ENDED wars only (in-progress wars have pending attacks, not misses). */
  missed: MissedAttack[];
}

// ───────────────────────────── Model ─────────────────────────────

/** P(0★), P(1★), P(2★), P(3★); sums to 1. */
export type StarDist = [number, number, number, number];

export interface MatchupInput {
  attackerTag?: Tag;
  attackerTH: number;
  /** 0 = top of lineup, 1 = bottom. */
  attackerRankPct: number;
  defenderTag?: Tag;
  defenderTH: number;
  defenderRankPct: number;
  isCleanup?: boolean;
  /** Season index the matchup happens in (defaults to latest). */
  seasonIndex?: number;
}

export interface PredictOptions {
  /** Include the attacker's skill term (default true). false = "average attacker" baseline used for stars-over-expected. */
  attackerEffect?: boolean;
  /** Include the defender's base-difficulty term (default true). */
  defenderEffect?: boolean;
}

export interface PlayerRating {
  tag: Tag;
  th: number;
  /** Latent skill on the model's logit scale (0 = league-average attacker). */
  skill: number;
  skillSd: number;
  /** Expected P(3★) against an average same-TH base at mid lineup (rankPct 0.5) — the headline rating, 0..1. */
  xTriple: number;
  /** Expected P(3★) against a same-TH base in the top third of the enemy lineup (rankPct 0.1) — "can they take the hard bases?" */
  xTripleTop: number;
  /** ~80% interval for xTriple. */
  xTripleLow: number;
  xTripleHigh: number;
  /** Recency-weighted effective number of attacks behind the estimate. */
  nEff: number;
  /** Raw attack count used. */
  n: number;
  confidence: 'low' | 'medium' | 'high';
}

/** JSON-serializable model parameters. Model-specific fields are opaque to consumers. */
export interface ModelParams {
  kind: string;
  version: number;
  fittedAt: string;
  /** Latest season index in the training data. */
  latestSeasonIndex: number;
  [k: string]: unknown;
}

/** Runtime model built from ModelParams (cheap; usable in the Worker and browser). */
export interface RatingModel {
  params: ModelParams;
  predict(m: MatchupInput, opts?: PredictOptions): StarDist;
  /**
   * Rating at `th`. `seasonIndex` (optional) evaluates the P(3★) figures in that season's environment instead of the
   * model's reference (latest) season — e.g. "how strong were they in that war's season"; skill/confidence are the same.
   */
  rating(tag: Tag, th: number, seasonIndex?: number): PlayerRating;
  /** True if the model has observations for this attacker. */
  knowsAttacker(tag: Tag): boolean;
}

// ───────────────────────────── Player stats ─────────────────────────────

export interface StatBlock {
  /** Ended wars in lineup. */
  wars: number;
  attacks: number;
  missed: number;
  stars: number;
  newStars: number;
  triples: number;
  twos: number;
  ones: number;
  zeros: number;
  avgStars: number;
  avgDestruction: number;
  tripleRate: number;
  /** Share of attacks with <= 1 star. */
  lowRate: number;
  /** Model expectation for an AVERAGE attacker on the same targets (context-only). */
  expectedStars: number;
  expectedTriples: number;
  /** stars - expectedStars (total). Positive = better than an average attacker on the same targets. */
  starsOverExpected: number;
  triplesOverExpected: number;
  avgReach: number;
  avgThDiff: number;
  /** Attacks with reach >= thresholds.reachUp or thDiff > 0. */
  hitsUp: number;
  hitsUpTriples: number;
  /** Attacks with reach <= -thresholds.reachUp or thDiff < 0. */
  hitsDown: number;
  hitsDownTriples: number;
  /** Mean sideOrderPct (0 = hits first, 1 = hits last). */
  avgOrderPct: number;
  cleanups: number;
  /** Attacks that added no stars to the war score. */
  zeroValueHits: number;
  defense: {
    defended: number;
    starsAllowed: number;
    triplesAllowed: number;
    avgStarsAllowed: number;
    tripleAllowedRate: number;
  };
}

export interface PlayerSeasonLine {
  season: string;
  seasonIndex: number;
  league?: string;
  th: number;
  stats: StatBlock;
}

export interface PlayerSummary {
  tag: Tag;
  name: string;
  /** Latest known TH. */
  th: number;
  /** In the current season's CWL roster for our clan. */
  inCurrentRoster: boolean;
  /** Currently a member of the clan (from the clan's member list when available; undefined = unknown). */
  inClan?: boolean;
  firstSeason: string;
  lastSeason: string;
  seasonsPlayed: number;
  rating: PlayerRating;
  windows: {
    /** Current (latest) season, if they played in it. */
    current?: StatBlock;
    /** Last 3 seasons (incl. current). */
    recent: StatBlock;
    all: StatBlock;
  };
  /** Per-season lines (ascending). Omitted from snapshot.json (see SnapshotPlayer); present in players/<tag>.json. */
  bySeason: PlayerSeasonLine[];
  /**
   * Consecutive 3★ CWL attacks (missed attacks are flagged separately and do not break the streak). currentMissed /
   * bestMissed: missed attacks inside that run (present only when the run spans a miss).
   */
  streaks: { currentTriple: number; bestTriple: number; currentMissed?: number; bestMissed?: number };
  /** Stars contributed (new stars) this season — 8+ earns full league medals. */
  starsThisSeason?: number;
}

// ───────────────────────────── Flags ─────────────────────────────

export type FlagKind =
  | 'missed_attack'
  | 'low_star' // a 0★/1★ hit
  | 'repeat_low_star' // >= N low-star hits in the window
  | 'overreach_fail' // hit far above own rank / a higher TH at risky own odds and failed to triple — by choice (a better base was open, and the plan didn't send them there)
  | 'chronic_overreach' // repeated overreach with poor results (3+, or 2 in different seasons)
  | 'underperforming' // significantly below expectation over the trend window (12 seasons; 'low' when recent hits are fine)
  | 'zero_value_hit' // attack added no stars (e.g. already-tripled base)
  | 'late_top_hitter' // strong attacker habitually hits late and lands on easy leftovers
  | 'wasted_top_hitter' // strong attacker spent on an easy base while hard bases needed them
  | 'shoutout'; // positive callout (perfect season, long triple streak, top over-expected)

export type FlagSeverity = 'high' | 'medium' | 'low' | 'info';

export interface Flag {
  /** Stable id, e.g. `${kind}:${playerTag}:${attackId ?? season}` */
  id: string;
  kind: FlagKind;
  severity: FlagSeverity;
  playerTag: Tag;
  playerName: string;
  /**
   * The season the flag is about: the event's season, or for window-level flags the season of their latest event.
   * A long-run trend whose recent hits are fine (underperforming, 'low') is undated — it is not a "this season" call.
   */
  season?: string;
  round?: number;
  warTag?: Tag;
  attackId?: string;
  /** Short headline, e.g. "1★ on #2 from #12"; events from an earlier season name it ("… (Nov R2 vs X)"). */
  title: string;
  /** One or two sentences of evidence/explanation. */
  detail: string;
  metrics?: Record<string, number | string>;
}

export interface FlagThresholds {
  /** Reach (ranks above own) that counts as "hitting up". */
  reachUp: number;
  /** Reach that counts as a big overreach for overreach_fail. */
  overreach: number;
  /** Expected P(3★) on the chosen target (for this attacker) below which a failed hit counts as overreach. */
  overreachMaxPTriple: number;
  /** Low-star hits in the window to trigger repeat_low_star. */
  repeatLowStar: number;
  /** Min attacks in window before underperforming can trigger. */
  minAttacksForTrend: number;
  /** Stars-over-expected per attack at or below which underperforming triggers. */
  underperformPerAttack: number;
  /** xTriple at or above which a player counts as a top hitter. */
  topHitterXTriple: number;
  /** sideOrderPct at or above which an attack counts as "late". */
  lateOrderPct: number;
  /** Seasons in the rolling window (including current). */
  windowSeasons: number;
}

// ───────────────────────────── Standings ─────────────────────────────

export interface StandingRow {
  clanTag: Tag;
  name: string;
  badgeUrl?: string;
  rank: number;
  warsPlayed: number;
  wins: number;
  losses: number;
  ties: number;
  stars: number;
  /** +10 per war win. */
  bonusStars: number;
  totalStars: number;
  /** Sum of the clan's war destruction % over its wars. */
  destruction: number;
  remainingWars: number;
  /** Includes the in-progress war's current score when `includeLive`. */
  live?: { warTag: Tag; stars: number; destruction: number; opponentStars: number };
  promotionChance?: number;
  demotionChance?: number;
  /** Mean simulated final total stars (when simulated). */
  projectedTotalStars?: number;
}

export interface Standings {
  season: string;
  league?: { id: number; name: string };
  /** Highest round with an ended war. */
  roundsCompleted: number;
  rows: StandingRow[];
  promotionSpots?: number;
  demotionSpots?: number;
  ourRank?: number;
  outlook: string;
  /** Group wars stored (ended) and expected for the whole season (clans / 2 × rounds). */
  warsStored?: number;
  warsExpected?: number;
  /**
   * True for an ENDED season with wars missing from the stored data (fewer than warsExpected, or a clan short of the
   * rounds): the table is not the real final one, so the outlook says "data incomplete" instead of "finished".
   */
  partial?: boolean;
}

// ───────────────────────────── Planner ─────────────────────────────

export interface PlanRow {
  attackerTag: Tag;
  attackerName: string;
  attackerRank: number;
  attackerTH: number;
  defenderTag: Tag;
  defenderName: string;
  defenderRank: number;
  defenderTH: number;
  /** Best stars already on this base before this hit. */
  currentStars: number;
  pTriple: number;
  expectedNewStars: number;
  /** Suggested sequence (1 = go first). */
  sequence: number;
  /** 1 = first attempt on this base, 2+ = backup/cleanup slot. */
  slot?: number;
  /**
   * Attack wave: 1 = go early (anchors on the hardest bases, and support hitters on lower-TH "freebies" so
   * no top hitter ends up on them), 2 = flex hitters on the remaining same-TH bases, 3 = everyone else.
   */
  wave?: 1 | 2 | 3;
  /** This base is reserved for this attacker (others shouldn't take it) until WarPlan.releaseAt. */
  reserved?: boolean;
  /** Who takes the base if it is still open at releaseAt (next-best option among the other attackers). */
  backupTag?: Tag;
  backupName?: string;
  /** Skill premium: this attacker's P(3★) here minus the best alternative attacker's P(3★) here. */
  premium?: number;
  note?: string;
  /**
   * How hard this base is within the WHOLE enemy lineup: 1 = their hardest (lowest P(3★) for an average attacker
   * from our lineup — what "hardest" means everywhere: plan, review, guidance), tripled bases included.
   */
  hardness?: number;
  /** An average attacker's P(3★) on this base (no skill term; our lineup average) — the number behind `hardness`. */
  avgPTriple?: number;
  /**
   * This attacker is the named backup of a reserved base: they hold their own hit (this row) until WarPlan.releaseAt,
   * then take the reserved base if it is still open, else this row's base.
   */
  backupFor?: { defenderTag: Tag; defenderRank: number; attackerTag: Tag; attackerName: string };
  /**
   * Reservations had lapsed when the plan was made: this row's attacker (the base's named backup) takes, now, a base
   * that was held for `attackerName` — who, if they still attack, has this attacker's old slot instead.
   */
  takesOverFrom?: { attackerTag: Tag; attackerName: string };
}

export interface WarPlan {
  warTag: Tag;
  season: string;
  round: number;
  state: WarState;
  opponent: { tag: Tag; name: string };
  generatedAt: string;
  ourStars: number;
  theirStars: number;
  attacksLeft: number;
  theirAttacksLeft?: number;
  /** When reservations lapse (war end - 2h by default), ISO. */
  releaseAt?: string;
  /** Current stars + expected gain from the plan. */
  expectedFinalStars: number;
  rows: PlanRow[];
  /** Bases still not tripled, with the best remaining option. */
  openBases: {
    defenderTag: Tag;
    name: string;
    rank: number;
    th: number;
    currentStars: number;
    bestAttacker?: string;
    bestAttackerTag?: Tag;
    bestPTriple?: number;
  }[];
  notes: string[];
}

export interface ReviewedAttack {
  attackId: string;
  order: number;
  attackerTag: Tag;
  attackerName: string;
  attackerRank: number;
  attackerTH?: number;
  defenderTag: Tag;
  defenderName: string;
  defenderRank: number;
  defenderTH: number;
  stars: number;
  destruction: number;
  newStars: number;
  /** Best stars on the target before this attack. */
  priorStars?: number;
  sideOrderPct?: number;
  /** Model P(3★) / expected new stars for the chosen target at that moment. */
  pTriple: number;
  expectedNewStars: number;
  /**
   * The base the best plan AT THAT MOMENT gave this attacker — the optimal 1:1 assignment of our attackers still to hit
   * to the open bases (expected new stars) — when it differs from the chosen target and the choice cost the team
   * something. Not "the best base for this attacker alone" (almost always the easiest open base, ignoring that someone
   * else then has to take the hard one). expectedNewStars / pTriple are this attacker's on that base.
   */
  bestAlt?: { defenderTag: Tag; defenderName: string; defenderRank: number; expectedNewStars: number; pTriple: number };
  /**
   * Team-level cost of the choice in expected stars: (best plan for everyone still to hit) − (this hit + the best plan
   * for the others on the remaining bases); 0 when the choice was the plan (or tied with it).
   */
  regret: number;
  /** Who the best plan at that moment had on the base this attacker took (when that was someone else). */
  planOnTarget?: { attackerTag: Tag; attackerName: string; attackerRank: number };
  tags: Array<'overreach' | 'low_star' | 'zero_value' | 'late' | 'top_hitter_on_easy' | 'clutch' | 'cleanup'>;
}

export interface WarReview {
  warTag: Tag;
  season: string;
  round: number;
  state: WarState;
  opponent: { tag: Tag; name: string };
  result: 'win' | 'loss' | 'tie' | 'inProgress';
  ourStars: number;
  theirStars: number;
  ourDestruction: number;
  theirDestruction: number;
  /** Sum of model expected new stars given the targets actually chosen (sequentially). */
  expectedGivenChoices: number;
  /** Expected stars of the optimal 1:1 plan computed at war start (hindsight benchmark). */
  optimalExpected: number;
  /** The optimal 1:1 plan behind optimalExpected. */
  optimalPlan?: { attackerTag: Tag; attackerName: string; defenderTag: Tag; defenderRank: number; pTriple: number; expectedStars: number }[];
  attacks: ReviewedAttack[];
  missed: { playerTag: Tag; playerName: string; rank: number }[];
  insights: string[];
}

export interface LineupCandidate {
  tag: Tag;
  name: string;
  th: number;
  xTriple: number;
  xTripleTop: number;
  confidence: PlayerRating['confidence'];
  warsThisSeason: number;
  missedThisSeason: number;
  lowStarsRecent: number;
  /** New stars this season (8+ = full league medals). */
  starsThisSeason?: number;
  /** Ranking score used for selection. */
  strength?: number;
  /**
   * In the lineup currently set in-game for this round. Only present when that lineup is known
   * (the round's war is in preparation and live data was merged).
   */
  inCurrentLineup?: boolean;
  selected: boolean;
  reason: string;
}

export interface LineupRecommendation {
  season: string;
  /** Round this lineup is for. */
  round: number;
  mode: 'strongest' | 'rotation' | 'balanced';
  why: string;
  size: number;
  candidates: LineupCandidate[];
  /**
   * Where the target round stands: 'preparation' = preparation day now (the lineup can still be edited
   * until battle day starts); 'upcoming' = not scheduled yet. Absent when the caller didn't say.
   */
  roundStatus?: 'preparation' | 'upcoming';
  /** Swaps vs the lineup currently set in-game for this round (only when that lineup is known). */
  changes?: { in: { tag: Tag; name: string }[]; out: { tag: Tag; name: string }[] };
}

// ───────────────────────────── Strategy ─────────────────────────────

export interface RateCell {
  n: number;
  tripleRate: number;
  avgStars: number;
  lowRate: number;
  /**
   * Model expectation for the same hits (our timing cells only): mean P(3★) of the hitters themselves on their targets,
   * and of an average attacker on the same targets — so a late drop can be split into "weaker hitters go late" vs
   * "harder leftovers" vs execution.
   */
  expectedOwnTripleRate?: number;
  expectedAvgTripleRate?: number;
}

export interface StrategyInsights {
  /** 3★ rate by reach bucket, ours vs the rest of the league (same-TH hits). */
  reachCurve: { bucket: string; ours: RateCell; league: RateCell }[];
  /** By TH difference (defender - attacker). */
  thDiff: { thDiff: number; ours: RateCell; league: RateCell }[];
  /** 3★ rate by attack timing (sideOrderPct buckets). */
  timing: { bucket: string; ours: RateCell; league: RateCell }[];
  /** How our top hitters' attacks were used. */
  topHitterUsage: { tag: Tag; name: string; xTriple: number; attacks: number; avgOrderPct: number; avgDefenderRank: number; easyLeftoverHits: number }[];
  /** Per-player "comfort zone": highest reach (ranks above self) where the model still gives >= 80% P(3★) vs a same-TH base. */
  comfortZones: { tag: Tag; name: string; xTriple: number; maxComfortReach: number; ownRank?: number; pAtOwnRank?: number }[];
  /**
   * Per eligible roster player: model 3★ odds on the kinds of bases they might pick, and a tier.
   * anchor = can be trusted on the hardest same-TH bases; flex = solid on typical same-TH bases;
   * support = best used on easier bases (lower TH / bottom of the lineup); unproven = too little data.
   */
  targetGuidance?: TargetGuidance[];
  /** Plan efficiency per recent war: actual vs expected-given-choices vs optimal. */
  planEfficiency: { season: string; round: number; opponent: string; actualStars: number; expectedGivenChoices: number; optimalExpected: number }[];
  recommendations: string[];
}

export interface TargetGuidance {
  tag: Tag;
  name: string;
  th: number;
  tier: 'anchor' | 'flex' | 'support' | 'unproven';
  /** P(3★) vs an average same-TH base mid-lineup (mirror-ish hit). */
  pSameTH: number;
  /** P(3★) vs a same-TH base in the top 3 of the enemy lineup. */
  pTop3: number;
  /** P(3★) vs a same-TH base in the bottom 3. */
  pBottom3: number;
  /** P(3★) vs a base one TH lower (e.g. TH18 for a TH19). */
  pLowerTH: number;
  /** Season environment: an average attacker's P(3★) vs an average same-TH base. */
  pLeagueAvg: number;
  /** One short sentence, e.g. "Anchor: take a top-3 base early." */
  advice: string;
}

/**
 * League bonus medals: count = league base (Champion 15v15: 4) + 1 per war won; any roster member can receive one.
 * Scored by difficulty-adjusted contribution so taking hard bases is never penalised.
 */
export interface BonusRecommendation {
  season: string;
  /** Bonuses available so far (base + wins so far); may grow with remaining wins. */
  count: number;
  base: number;
  wins: number;
  /** Medals per bonus for this league (when known). */
  medalsEach?: number;
  /** True once the season has ended AND every war of it is stored (final). */
  final: boolean;
  /**
   * The season has ended but wars are missing from the stored data (see Standings.partial): wins — and so the count —
   * and scores may still change, so it is not final ("data incomplete"). Absent otherwise.
   */
  partial?: boolean;
  /** One sentence to show with the recommendation when `partial` ("Data incomplete: …"). */
  note?: string;
  /** How the score is computed, one sentence. */
  method: string;
  candidates: {
    tag: Tag;
    name: string;
    /** Ranking score (higher = more deserving). */
    score: number;
    newStars: number;
    attacks: number;
    triples: number;
    starsOverExpected: number;
    missed: number;
    /** Recommended to receive a bonus (top `count` eligible). */
    recommended: boolean;
    /** Not eligible (e.g. missed an attack), with reason. */
    disqualified?: string;
    reason: string;
  }[];
}

// ───────────────────────────── Snapshot (website + bot) ─────────────────────────────

export interface SeasonSummary {
  id: string;
  index: number;
  startTime?: string;
  state: GroupState;
  league?: { id: number; name: string };
  warSize: number;
  rank?: number;
  stars?: number;
  totalStars?: number;
  destruction?: number;
  wins: number;
  losses: number;
  ties: number;
  warsStored: number;
  ourWarsStored: number;
  ourAttacks: number;
  ourTripleRate: number;
  ourMissed: number;
  /** Group wars a complete season has (clans / 2 × rounds), when known. */
  warsExpected?: number;
  /** Ended season with wars missing from the stored data (see Standings.partial): rank and totals are not final. */
  partial?: boolean;
}

export interface WarSummary {
  warTag: Tag;
  season: string;
  round: number;
  state: WarState;
  startTime?: string;
  endTime?: string;
  opponent: { tag: Tag; name: string; badgeUrl?: string };
  ourStars: number;
  theirStars: number;
  ourDestruction: number;
  theirDestruction: number;
  ourAttacksUsed: number;
  theirAttacksUsed: number;
  teamSize: number;
  result: 'win' | 'loss' | 'tie' | 'inProgress' | 'preparation';
}

/** PlayerSummary without the per-season lines (kept in players/<tag>.json). */
export type SnapshotPlayer = Omit<PlayerSummary, 'bySeason'>;

/** One lineup slot in a war. */
export interface LineupEntry {
  tag: Tag;
  name: string;
  th: number;
  rank: number;
  mapPosition: number;
}

/** One attack in a war, either direction. */
export interface WarAttackRow {
  order: number;
  /** Attacker is from our clan. */
  isOurs: boolean;
  attackerTag: Tag;
  attackerName: string;
  attackerRank: number;
  attackerTH: number;
  defenderTag: Tag;
  defenderName: string;
  defenderRank: number;
  defenderTH: number;
  stars: number;
  destruction: number;
  newStars: number;
  duration: number;
}

/** Full detail of one of our wars (website war pages). */
export interface WarDetail extends WarSummary {
  lineups: { ours: LineupEntry[]; theirs: LineupEntry[] };
  /** Both directions, sorted by order. */
  attacks: WarAttackRow[];
  review?: WarReview;
}

/** site: data/seasons/<seasonId>.json */
export interface SeasonDetail {
  season: SeasonSummary;
  standings?: Standings;
  /** Our wars, by round. */
  wars: WarDetail[];
}

/** site: data/players/<tag without #>.json */
export interface PlayerDetail {
  summary: PlayerSummary;
  /** Our player's attacks, newest first. */
  attacks: AttackRecord[];
  missed: MissedAttack[];
  /**
   * Attacks against this player's base (as a defender), newest first — only the newest PLAYER_DETAIL_DEFENSES (30) to
   * keep the file small; the summary's defense stats are computed from all of them (see defensesTotal).
   */
  defenses: AttackRecord[];
  /** How many attacks on this player's base are stored in all (defenses holds the newest of them). */
  defensesTotal?: number;
  /** All flags for this player (not just the rolling window). */
  flags: Flag[];
}

/**
 * site: data/manifest.json — index of the detail files for the website.
 * Season files: data/seasons/<id>.json (ids are file-safe as stored); player files: data/players/<tag without '#'>.json.
 */
export interface SiteManifest {
  generatedAt: string;
  schemaVersion: 1;
  /** Season ids, oldest first (same order as Snapshot.seasons). */
  seasons: string[];
  /** Player tags with '#', in Snapshot.players order. */
  players: Tag[];
}

/**
 * site: data/snapshot.json — the compact bundle the Discord bot loads (keep it well under 1 MB:
 * the Worker free plan has a 10 ms CPU budget per request). The website loads it first and lazy-loads
 * data/seasons/<id>.json and data/players/<tag>.json for detail pages.
 */
export interface Snapshot {
  schemaVersion: 1;
  generatedAt: string;
  clan: { tag: Tag; name: string; badgeUrl?: string };
  config: { eligibleMinTH: number; siteUrl: string; thresholds: FlagThresholds };
  sources: { clashking: boolean; officialLive: boolean; liveFetchedAt?: string };
  seasons: SeasonSummary[];
  current?: {
    season: string;
    state: GroupState;
    league?: { id: number; name: string };
    standings: Standings;
    wars: WarSummary[];
    /** War currently in battle day, if any. */
    battleWar?: WarSummary;
    /** War currently in preparation, if any. */
    prepWar?: WarSummary;
    plan?: WarPlan;
    nextPlan?: WarPlan;
    reviews: WarReview[];
    lineup?: LineupRecommendation;
    /**
     * Round on battle day right now. From live data when present; otherwise inferred from the schedule
     * (scheduled rounds whose wars aren't stored yet: the latest is in preparation, the one before is on battle day).
     */
    liveRound?: number;
    /** Round in preparation right now (same sources as liveRound). The next lineup decision when present. */
    prepRound?: number;
    /**
     * True when live data (data/live.json) was merged and contains our in-progress wars, i.e. battleWar /
     * prepWar / plan / nextPlan reflect them. False means liveRound / prepRound are inferred and those wars
     * are not in the snapshot. Always set by buildSnapshot().
     */
    liveDataAvailable?: boolean;
    /**
     * Group clans we haven't finished a war against yet (season not ended), with the round when known
     * (in-progress wars, or by elimination when only one round and one opponent are left).
     * thCounts = their TH mix (TH level → bases): from their side of their latest stored war this season
     * (thCountsFrom 'war' — the 15 they actually field), else from their season roster (thCountsFrom 'roster' —
     * everyone registered, which can be more than the war size). Absent when neither is known.
     */
    remainingOpponents?: {
      tag: Tag;
      name: string;
      badgeUrl?: string;
      round?: number;
      thCounts?: Record<number, number>;
      thCountsFrom?: 'war' | 'roster';
    }[];
    /** Bonus-medal recommendation for this season (so far). */
    bonus?: BonusRecommendation;
  };
  /** Every player who has attacked for us (current roster first), without per-season lines. */
  players: SnapshotPlayer[];
  /** Rolling-window flags (see config.thresholds.windowSeasons). */
  flags: Flag[];
  strategy: StrategyInsights;
  /** Model params pruned to players relevant for live planning (our roster + current group). */
  model: ModelParams;
}
