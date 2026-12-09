/**
 * Strategy insights: how 3★ rates depend on reach, TH difference and timing (ours vs the rest of the league),
 * how our top hitters are used, per-player comfort zones and target guidance, plan efficiency, and
 * data-driven recommendations.
 *
 * Everything that names WHO should do something (topHitterUsage, comfortZones, targetGuidance, recommendations)
 * only considers eligible players: on the current CWL roster AND at/above the clan's minimum TH
 * (`eligibleMinTH`, default cwl.config.json). Rate tables describe the past and use every attack.
 * Names inside the recommendation sentences are wrapped in bidi isolates (isolateName); the name fields stay plain.
 */
import { isolateName } from '../text';
import type { Tag } from '../types';
import { rankPct } from './dataset';
import { attackPredictor, environmentTriple, hypotheticalMatchup, isEasyLeftover, isTopHitter, pTriple, type AttackPredictor } from './matchup';
import { DEFAULT_ELIGIBLE_MIN_TH, isEligiblePlayer, round4 } from './stats';
import { RULE_CONSTANTS, resolveThresholds, type RuleConstants } from './thresholds';
import type {
  AttackRecord,
  Dataset,
  FlagThresholds,
  PlayerSummary,
  RateCell,
  RatingModel,
  StrategyInsights,
  TargetGuidance,
  WarReview,
} from './types';

export interface StrategyOptions {
  /** War reviews (planner) for planEfficiency. */
  reviews?: WarReview[];
  thresholds?: Partial<FlagThresholds>;
  /** Seasons (incl. current) used for the rate tables and top-hitter usage (default 6). */
  recentSeasons?: number;
  /** Player-specific output only names current-roster players at/above this TH (default: cwl.config.json eligibleMinTH). */
  eligibleMinTH?: number;
  /**
   * Current CWL roster members with no CWL history yet (so not in `players`). Those at/above eligibleMinTH get an
   * 'unproven' target-guidance row and a comfort-zone row (rating = the model's prior), instead of being left out.
   */
  rosterOnly?: { tag: Tag; name: string; th: number }[];
}

/** Reach buckets (attackerRank - defenderRank) for the reach curve. */
export const REACH_BUCKETS: readonly { label: string; min: number; max: number }[] = Object.freeze([
  { label: '≤-5', min: Number.NEGATIVE_INFINITY, max: -5 },
  { label: '-4..-2', min: -4, max: -2 },
  { label: '-1..1', min: -1, max: 1 },
  { label: '2..4', min: 2, max: 4 },
  { label: '5..7', min: 5, max: 7 },
  { label: '≥8', min: 8, max: Number.POSITIVE_INFINITY },
]);

/** Timing buckets: quintiles of sideOrderPct (0 = our first attack, 1 = our last possible). */
export const TIMING_BUCKETS: readonly string[] = Object.freeze(['0-20%', '20-40%', '40-60%', '60-80%', '80-100%']);

/** TH differences (defender - attacker) reported in the thDiff table; values outside are clamped in. */
export const TH_DIFFS: readonly number[] = Object.freeze([-2, -1, 0, 1]);

/** Minimum attacks in a rate cell before a recommendation quotes it. */
const MIN_CELL = 10;
/** A reach costs "little" when 5+ ranks up is at most this many 3★ points below the ±1 bucket. */
const SMALL_REACH_DROP = 0.05;

const pct = (p: number) => `${Math.round(p * 100)}%`;
const num1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);

/** Label of the reach bucket containing `reach`. */
export function reachBucket(reach: number): string {
  return REACH_BUCKETS.find((b) => reach >= b.min && reach <= b.max)!.label;
}

/** Index (0..4) of the sideOrderPct quintile. */
export function timingBucket(sideOrderPct: number): number {
  return Math.min(4, Math.max(0, Math.floor(sideOrderPct * 5)));
}

/** n, 3★ rate, average stars and ≤1★ rate of a set of attacks. */
export function rateCell(attacks: AttackRecord[]): RateCell {
  const n = attacks.length;
  if (!n) return { n: 0, tripleRate: 0, avgStars: 0, lowRate: 0 };
  let triples = 0;
  let stars = 0;
  let low = 0;
  for (const a of attacks) {
    stars += a.stars;
    if (a.stars === 3) triples++;
    if (a.stars <= 1) low++;
  }
  return { n, tripleRate: round4(triples / n), avgStars: round4(stars / n), lowRate: round4(low / n) };
}

function splitCells<K>(attacks: AttackRecord[], keyOf: (a: AttackRecord) => K, keys: readonly K[]) {
  const ours = new Map<K, AttackRecord[]>(keys.map((k) => [k, []]));
  const league = new Map<K, AttackRecord[]>(keys.map((k) => [k, []]));
  for (const a of attacks) (a.isOurs ? ours : league).get(keyOf(a))?.push(a);
  return keys.map((k) => ({ key: k, ours: rateCell(ours.get(k)!), league: rateCell(league.get(k)!) }));
}

function mergeCells(cells: RateCell[]): RateCell {
  const n = cells.reduce((s, c) => s + c.n, 0);
  if (!n) return { n: 0, tripleRate: 0, avgStars: 0, lowRate: 0 };
  const w = (f: (c: RateCell) => number) => round4(cells.reduce((s, c) => s + f(c) * c.n, 0) / n);
  return { n, tripleRate: w((c) => c.tripleRate), avgStars: w((c) => c.avgStars), lowRate: w((c) => c.lowRate) };
}

function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** "A, B, C and 2 more" */
function someNames(names: string[], max = 4): string {
  return names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : joinNames(names);
}

// ───────────────────────────── sections ─────────────────────────────

function topHitterUsage(
  ds: Dataset,
  eligible: PlayerSummary[],
  t: FlagThresholds,
  recentStart: number,
  isLeftover: (a: AttackRecord) => boolean,
): StrategyInsights['topHitterUsage'] {
  const byPlayer = new Map<Tag, AttackRecord[]>();
  for (const a of ds.attacks) {
    if (!a.isOurs || a.seasonIndex < recentStart) continue;
    const list = byPlayer.get(a.attackerTag) ?? [];
    list.push(a);
    byPlayer.set(a.attackerTag, list);
  }
  return eligible
    .filter((p) => isTopHitter(p.rating, t) && byPlayer.has(p.tag))
    .map((p) => {
      const attacks = byPlayer.get(p.tag)!;
      const n = attacks.length;
      return {
        tag: p.tag,
        name: p.name,
        xTriple: round4(p.rating.xTriple),
        attacks: n,
        avgOrderPct: round4(attacks.reduce((s, a) => s + a.sideOrderPct, 0) / n),
        avgDefenderRank: round4(attacks.reduce((s, a) => s + a.defenderRank, 0) / n),
        easyLeftoverHits: attacks.filter(isLeftover).length,
      };
    })
    .sort((a, b) => b.xTriple - a.xTriple || a.tag.localeCompare(b.tag));
}

/** Median lineup rank and team size per player in the latest season (our side, any war state). */
function latestSeasonRanks(ds: Dataset, latestIndex: number): Map<Tag, { rank: number; teamSize: number }> {
  const ranks = new Map<Tag, { ranks: number[]; teamSize: number }>();
  for (const w of ds.wars) {
    if (w.seasonIndex !== latestIndex || w.ourSide === null) continue;
    const lineup = w.sides[w.ourSide].lineup;
    const size = Math.max(w.teamSize, lineup.length);
    for (const m of lineup) {
      const e = ranks.get(m.tag) ?? { ranks: [], teamSize: size };
      e.ranks.push(m.rank);
      e.teamSize = size;
      ranks.set(m.tag, e);
    }
  }
  const out = new Map<Tag, { rank: number; teamSize: number }>();
  for (const [tag, e] of ranks) out.set(tag, { rank: Math.round(median(e.ranks)!), teamSize: e.teamSize });
  return out;
}

/**
 * P(3★) a hitter should keep to stay in their comfort zone: max(comfortPTriple, environment + comfortEnvMargin),
 * i.e. clearly above what an average attacker gets on an average same-TH base (TH19 Dec 2026: max(75%, 68% + 10) ≈ 78%).
 */
export function comfortThreshold(pEnv: number, c: Pick<RuleConstants, 'comfortPTriple' | 'comfortEnvMargin'> = RULE_CONSTANTS): number {
  return Math.max(c.comfortPTriple, pEnv + c.comfortEnvMargin);
}

/**
 * Highest reach r (0..14) such that the model keeps P(3★) >= threshold for this attacker against a same-TH
 * base at every rank from their own up to r ranks above it (0 when even their own rank is below it).
 */
export function maxComfortReach(
  model: RatingModel,
  player: { tag: Tag; th: number },
  ownRank: number,
  teamSize: number,
  seasonIndex?: number,
  threshold = RULE_CONSTANTS.comfortPTriple,
): number {
  const attacker = { tag: player.tag, th: player.th, rankPct: rankPct(ownRank, teamSize) };
  let best = 0;
  for (let r = 0; r <= Math.min(14, ownRank - 1); r++) {
    const target = { th: player.th, rankPct: rankPct(ownRank - r, teamSize) };
    if (pTriple(model.predict(hypotheticalMatchup(attacker, target, seasonIndex))) < threshold) break;
    best = r;
  }
  return best;
}

type ComfortZone = StrategyInsights['comfortZones'][number];

/**
 * Comfort zones for eligible players: own median lineup rank this season, P(3★) vs a same-TH base there, and the
 * highest reach that keeps P(3★) ≥ comfortThreshold(environment). -1 = no lineup this season or unknown to the model.
 */
function comfortZones(
  model: RatingModel,
  eligible: GuidancePlayer[],
  ranks: Map<Tag, { rank: number; teamSize: number }>,
  latestIndex: number,
  env: (th: number) => number,
): ComfortZone[] {
  return eligible
    .map((p): ComfortZone => {
      const r = ranks.get(p.tag);
      const base = { tag: p.tag, name: p.name, xTriple: round4(p.rating.xTriple) };
      if (!r || !model.knowsAttacker(p.tag)) return { ...base, maxComfortReach: -1 };
      const self = { tag: p.tag, th: p.th, rankPct: rankPct(r.rank, r.teamSize) };
      const pAtOwnRank = pTriple(model.predict(hypotheticalMatchup(self, { th: p.th, rankPct: self.rankPct }, latestIndex)));
      return {
        ...base,
        maxComfortReach: maxComfortReach(model, p, r.rank, r.teamSize, latestIndex, comfortThreshold(env(p.th))),
        ownRank: r.rank,
        pAtOwnRank: round4(pAtOwnRank),
      };
    })
    .sort((a, b) => b.xTriple - a.xTriple || a.tag.localeCompare(b.tag));
}

const TIER_ORDER: Record<TargetGuidance['tier'], number> = { anchor: 0, flex: 1, support: 2, unproven: 3 };

/** What guidance and comfort zones need to know about a player (a PlayerSummary, or a roster-only player). */
export type GuidancePlayer = Pick<PlayerSummary, 'tag' | 'name' | 'th' | 'rating'> & {
  /** On the roster with no CWL hits at all yet (rating = the model's prior). */
  noHits?: boolean;
};

/**
 * Target guidance for eligible players (latest season environment):
 *  - pSameTH: vs an average same-TH base (defender rankPct 0.5), attacker at their median lineup rank this season (else 0.5);
 *  - pTop3 / pBottom3: vs a same-TH base at enemy rank `top3Rank` (2 of 15 → 1/14) / the mirror rank from the bottom (14 of 15);
 *  - pLowerTH: vs a base one TH lower (rankPct 0.5); pLeagueAvg: the environment (average attacker, same TH, 0.5/0.5).
 * Tiers: unproven if the rating has low confidence; anchor if pTop3 ≥ max(anchorMinPTop3, env + anchorEnvMargin)
 * (TH19: ≥ 80%); flex if pSameTH ≥ env + flexEnvMargin (TH19: ≥ ≈ 72%); otherwise support.
 * "Hardest bases" in the advice means what the planner means: the lowest 3★ odds for an average attacker (🔒 in
 * /cwl plan) — usually, but not always, near the top of the enemy lineup.
 */
export function computeTargetGuidance(
  model: RatingModel,
  eligible: GuidancePlayer[],
  opts: {
    seasonIndex?: number;
    /** Median lineup rank this season (and the war size it was seen in), per player. */
    ranks?: Map<Tag, { rank: number; teamSize: number }>;
    /** Enemy war size for "top 3" / "bottom 3" (default 15). */
    teamSize?: number;
    constants?: RuleConstants;
  } = {},
): TargetGuidance[] {
  const c = opts.constants ?? RULE_CONSTANTS;
  const size = Math.max(2, opts.teamSize || c.defaultTeamSize);
  const top3Pct = rankPct(Math.min(c.top3Rank, size), size);
  const bottom3Pct = rankPct(Math.max(1, size - c.top3Rank + 1), size);
  return eligible
    .map((p): TargetGuidance => {
      const r = opts.ranks?.get(p.tag);
      const attacker = { tag: p.tag, th: p.th, rankPct: r ? rankPct(r.rank, r.teamSize) : 0.5 };
      const p3 = (th: number, defPct: number) =>
        pTriple(model.predict(hypotheticalMatchup(attacker, { th, rankPct: defPct }, opts.seasonIndex)));
      const pSameTH = p3(p.th, 0.5);
      const pTop3 = p3(p.th, top3Pct);
      const pBottom3 = p3(p.th, bottom3Pct);
      const pLowerTH = p3(p.th - 1, 0.5);
      const pLeagueAvg = environmentTriple(model, p.th, opts.seasonIndex);
      const tier: TargetGuidance['tier'] =
        p.rating.confidence === 'low'
          ? 'unproven'
          : pTop3 >= Math.max(c.anchorMinPTop3, pLeagueAvg + c.anchorEnvMargin)
            ? 'anchor'
            : pSameTH >= pLeagueAvg + c.flexEnvMargin
              ? 'flex'
              : 'support';
      const advice =
        tier === 'anchor'
          ? `Take one of their hardest bases early (lowest odds for an average attacker, 🔒 in /cwl plan; ≈${pct(pTop3)} 3★ on a top same-TH base).`
          : tier === 'flex'
            ? `Any same-TH base (≈${pct(pSameTH)}); avoid the last-minute leftovers.`
            : tier === 'support'
              ? `Best on TH${p.th - 1}s / bottom-3 bases (≈${pct(pLowerTH)} / ≈${pct(pBottom3)}); avoid reaching up.`
              : p.noHits
                ? 'No CWL hits yet — start on mid/bottom bases.'
                : 'Not enough CWL hits yet — start on mid/bottom bases.';
      return {
        tag: p.tag,
        name: p.name,
        th: p.th,
        tier,
        pSameTH: round4(pSameTH),
        pTop3: round4(pTop3),
        pBottom3: round4(pBottom3),
        pLowerTH: round4(pLowerTH),
        pLeagueAvg: round4(pLeagueAvg),
        advice,
      };
    })
    .sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || b.pTop3 - a.pTop3 || b.pSameTH - a.pSameTH || a.tag.localeCompare(b.tag));
}

function planEfficiency(ds: Dataset, reviews: WarReview[] = []): StrategyInsights['planEfficiency'] {
  const seasonIndex = new Map(ds.seasons.map((s) => [s.id, s.index]));
  return [...reviews]
    .sort((a, b) => (seasonIndex.get(a.season) ?? -1) - (seasonIndex.get(b.season) ?? -1) || a.round - b.round)
    .map((r) => ({
      season: r.season,
      round: r.round,
      opponent: r.opponent.name,
      actualStars: r.ourStars,
      expectedGivenChoices: round4(r.expectedGivenChoices),
      optimalExpected: round4(r.optimalExpected),
    }));
}

// ───────────────────────────── recommendations ─────────────────────────────

interface RecInput {
  t: FlagThresholds;
  seasonsLabel: string;
  windowLabel: string;
  reach: StrategyInsights['reachCurve'];
  thDiff: StrategyInsights['thDiff'];
  timing: StrategyInsights['timing'];
  /** Our first / last timing fifths against the model: Σ own P(3★) (and Σp(1−p)), Σ average-attacker P(3★), as rates. */
  timingExpected?: { first?: TimingExpectation; last?: TimingExpectation };
  usage: StrategyInsights['topHitterUsage'];
  guidance: TargetGuidance[];
  plan: StrategyInsights['planEfficiency'];
  /** The dominant TH of the eligible roster and this season's environment for it. */
  env?: { th: number; pSame: number; pLower: number };
  /** Our / the rest of our groups' attacks in the flag window. */
  windowOurs: RateCell;
  windowLeague: RateCell;
  windowMissed: number;
  /** Eligible players with ≥ 2 low-star hits or any missed attack in the flag window. */
  offenders: { name: string; low: number; missed: number }[];
}

interface TimingExpectation {
  n: number;
  /** Mean own (attacker-specific) model P(3★). */
  own: number;
  /** Σ own p(1−p) — the variance of the triple count. */
  ownVar: number;
  /** Mean average-attacker P(3★) on the same targets. */
  avg: number;
}

/** Own / average-attacker model expectation for a set of our hits. */
function timingExpectation(attacks: AttackRecord[], pred: AttackPredictor): TimingExpectation {
  let own = 0;
  let ownVar = 0;
  let avg = 0;
  for (const a of attacks) {
    const p = pTriple(pred.own(a));
    own += p;
    ownVar += p * (1 - p);
    avg += pTriple(pred.avg(a));
  }
  const n = attacks.length;
  return { n, own: n ? own / n : 0, ownVar, avg: n ? avg / n : 0 };
}

function anchorRec(x: RecInput): string | undefined {
  if (!x.env) return undefined;
  const ranked = x.guidance.filter((g) => g.tier !== 'unproven').sort((a, b) => b.pTop3 - a.pTop3 || a.tag.localeCompare(b.tag));
  const anchors = ranked.filter((g) => g.tier === 'anchor').slice(0, 4);
  const list = (gs: TargetGuidance[]) => joinNames(gs.map((g) => `${isolateName(g.name)} (${pct(g.pTop3)})`));
  const env = `vs ${pct(x.env.pSame)} for an average attacker on a same-TH base this season`;
  // "Hardest" = what the planner reserves: the lowest 3★ odds for an average attacker (usually, not always, near the top).
  const hardest = 'the hardest bases (lowest 3★ odds for an average attacker — 🔒 in /cwl plan; usually but not always near the top)';
  if (anchors.length) {
    const backups = ranked.filter((g) => g.tier !== 'anchor').slice(0, 2);
    const backupText = backups.length ? `, with ${list(backups)} next in line` : '';
    return `Reserve ${hardest} for ${list(anchors)} and send them early${backupText} — model 3★ odds on a top TH${x.env.th} base, ${env}.`;
  }
  const best = ranked.slice(0, 3);
  if (!best.length) return undefined;
  return `Nobody on the eligible roster clears the anchor bar (≥${pct(RULE_CONSTANTS.anchorMinPTop3)} on a top same-TH base); the best bets for ${hardest} are ${list(best)}, ${env}.`;
}

function topHitterRec(x: RecInput): string | undefined {
  const used = x.usage.filter((u) => u.attacks > 0);
  const n = used.reduce((s, u) => s + u.attacks, 0);
  if (!used.length || n < 5) return undefined;
  const late = used.filter((u) => u.avgOrderPct >= x.t.lateOrderPct);
  if (late.length) {
    const order = late.map((u) => pct(u.avgOrderPct)).join(' / ');
    const leftovers = late.reduce((s, u) => s + u.easyLeftoverHits, 0);
    const hits = late.reduce((s, u) => s + u.attacks, 0);
    return (
      `Opportunity cost, not results: ${joinNames(late.map((u) => isolateName(u.name)))} usually attack${late.length === 1 ? 's' : ''} late ` +
      `(${order} through our order over ${x.seasonsLabel}; ${leftovers} of ${hits} hits went on easy leftovers) — while a top hitter waits, the hardest bases are taken ` +
      `or left to weaker hitters and the hit can land on a base anyone could 3★, so send anchors in the first wave at the hardest open bases.`
    );
  }
  const leftovers = used.reduce((s, u) => s + u.easyLeftoverHits, 0);
  const avgOrder = used.reduce((s, u) => s + u.avgOrderPct * u.attacks, 0) / n;
  return (
    `Our top hitters (${someNames(used.map((u) => isolateName(u.name)))}) attack on average ${pct(avgOrder)} of the way through our order, ` +
    `with ${leftovers} easy leftover${leftovers === 1 ? '' : 's'} in ${n} hits over ${x.seasonsLabel} — keep sending them early at the hardest open bases.`
  );
}

function thRec(x: RecInput): string | undefined {
  if (!x.env) return undefined;
  const row = (d: number) => x.thDiff.find((r) => r.thDiff === d);
  const same = row(0);
  const down = row(-1);
  const observed =
    same && down && down.league.n >= MIN_CELL && same.league.n >= MIN_CELL
      ? ` (league-wide over ${x.seasonsLabel}: ${pct(down.league.tripleRate)} vs ${pct(same.league.tripleRate)}, n=${down.league.n})`
      : '';
  // Weakest first: a lower-TH base adds the most 3★ probability for hitters near 50% (logit scale).
  const support = x.guidance
    .filter((g) => g.tier === 'support')
    .sort((a, b) => a.pSameTH - b.pSameTH || a.tag.localeCompare(b.tag))
    .map((g) => isolateName(g.name));
  const anchors = x.guidance.filter((g) => g.tier === 'anchor').map((g) => isolateName(g.name));
  const who = [
    support.length ? `give them to support hitters (${someNames(support)})` : 'give them to the weaker hitters',
    anchors.length ? `keep anchors (${someNames(anchors, 3)}) off them` : 'keep the strongest hitters off them',
  ].join(' and ');
  return (
    `A lower-TH base is the cheapest 3★: an average TH${x.env.th} attacker gets ≈${pct(x.env.pLower)} on a TH${x.env.th - 1} vs ≈${pct(x.env.pSame)} on a same-TH base this season${observed} — ` +
    `${who}.`
  );
}

function reachRec(x: RecInput): string | undefined {
  const cell = (label: string) => x.reach.find((r) => r.bucket === label);
  const near = cell('-1..1');
  const far = [cell('5..7'), cell('≥8')].filter((c): c is NonNullable<typeof c> => !!c);
  if (!near || far.length === 0) return undefined;
  const farOurs = mergeCells(far.map((c) => c.ours));
  const farLeague = mergeCells(far.map((c) => c.league));
  if (near.ours.n < MIN_CELL || farOurs.n < MIN_CELL || near.league.n < MIN_CELL || farLeague.n < MIN_CELL) return undefined;
  const ourDrop = near.ours.tripleRate - farOurs.tripleRate;
  const leagueDrop = near.league.tripleRate - farLeague.tripleRate;
  const conclusion =
    ourDrop <= SMALL_REACH_DROP
      ? 'so judge a reach by the hitter’s own odds (target guidance, overreach flags), not by the distance'
      : ourDrop > leagueDrop + SMALL_REACH_DROP
        ? 'our reaches cost far more than the league’s, so keep 5+ rank reaches for anchors'
        : 'so 5+ rank reaches should go to hitters whose own odds stay high (anchors / comfort zones)';
  return (
    `Reach: same-TH hits 5+ ranks up 3★ ${pct(farOurs.tripleRate)} for us (n=${farOurs.n}) vs ${pct(near.ours.tripleRate)} within ±1 rank (n=${near.ours.n}); ` +
    `league-wide ${pct(farLeague.tripleRate)} vs ${pct(near.league.tripleRate)} over ${x.seasonsLabel} — ${conclusion}.`
  );
}

/** Signed percentage points: +1.7 → "+2 pts", −0.4 → "0 pts". */
const pts = (x: number) => {
  const v = Math.round(x * 100);
  return v === 0 ? '0 pts' : `${v > 0 ? '+' : '−'}${Math.abs(v)} pts`;
};

/**
 * Timing: our first vs last fifth of hits — judged against each hitter's OWN odds on their targets (the model), not
 * the raw 3★ rates: a late drop is only blamed on leftovers when the late hits fall short of their own odds by more
 * than luck explains (z < −2, SE from Σp(1−p)). When the hitters' own expected rate drops just as much, weaker hitters
 * attack late; otherwise there is no clear timing effect.
 */
function timingRec(x: RecInput): string | undefined {
  const first = x.timing[0];
  const last = x.timing.at(-1);
  if (!first || !last || first.ours.n < MIN_CELL || last.ours.n < MIN_CELL) return undefined;
  const head =
    `Our first fifth of hits 3★ ${pct(first.ours.tripleRate)} vs ${pct(last.ours.tripleRate)} for the last fifth ` +
    `(league: ${pct(first.league.tripleRate)} vs ${pct(last.league.tripleRate)}) over ${x.seasonsLabel}`;
  const e = x.timingExpected;
  const ef = e?.first;
  const el = e?.last;
  if (!ef || !el || !ef.n || !el.n) return `${head}.`;
  const resFirst = first.ours.tripleRate - ef.own;
  const resLast = last.ours.tripleRate - el.own;
  const se = Math.sqrt(ef.ownVar / (ef.n * ef.n) + el.ownVar / (el.n * el.n));
  const z = se > 0 ? (resLast - resFirst) / se : 0;
  if (z < -2) {
    return `${head} — and against their own odds the late hits fall short (${pts(resLast)} vs ${pts(resFirst)} early, beyond luck), so the leftovers at the end are where we lose stars.`;
  }
  const rawGap = first.ours.tripleRate - last.ours.tripleRate;
  const targets =
    el.avg >= ef.avg - 0.01
      ? `their targets no harder (an average attacker ${pct(el.avg)} vs ${pct(ef.avg)})`
      : `their targets a little harder (an average attacker ${pct(el.avg)} vs ${pct(ef.avg)})`;
  if (rawGap > 0.03 && ef.own - el.own > 0.01) {
    return (
      `${head} — but our late hitters are weaker (their own expected 3★ ${pct(el.own)} vs ${pct(ef.own)} early) and ${targets}: ` +
      `it's who attacks late, not the leftovers (late hits ${pts(resLast)} vs their own odds).`
    );
  }
  return `${head} — no clear timing effect once each hitter's own odds are counted (late hits ${pts(resLast)} vs their odds, early ${pts(resFirst)}).`;
}

function planRec(x: RecInput): string | undefined {
  if (!x.plan.length) return undefined;
  const n = x.plan.length;
  const actual = x.plan.reduce((s, p) => s + p.actualStars, 0) / n;
  const chosen = x.plan.reduce((s, p) => s + p.expectedGivenChoices, 0) / n;
  const optimal = x.plan.reduce((s, p) => s + p.optimalExpected, 0) / n;
  return (
    `Over the last ${n} reviewed war${n === 1 ? '' : 's'} we scored ${num1(actual)}★ per war vs ${num1(chosen)}★ expected from the targets actually chosen and ` +
    `${num1(optimal)}★ from the optimal plan — better targeting is worth about ${num1(Math.max(0, optimal - chosen))}★ per war.`
  );
}

function lowStarRec(x: RecInput): string | undefined {
  if (x.windowOurs.n < MIN_CELL || x.windowLeague.n < MIN_CELL) return undefined;
  const low = Math.round(x.windowOurs.lowRate * x.windowOurs.n);
  const names = x.offenders.map((o) => {
    const name = isolateName(o.name);
    return [o.low >= 2 ? `${name} ${o.low} low-star hits` : '', o.missed ? `${name} ${o.missed} missed` : ''].filter(Boolean).join(', ');
  });
  const who = names.length ? `; on the eligible roster: ${someNames(names, 5)}` : '';
  return (
    `Over ${x.windowLabel} we had ${low} hit${low === 1 ? '' : 's'} of 1★ or less (${pct(x.windowOurs.lowRate)} of ${x.windowOurs.n}, vs ${pct(x.windowLeague.lowRate)} for the rest of our groups) ` +
    `and ${x.windowMissed} missed attack${x.windowMissed === 1 ? '' : 's'}${who}.`
  );
}

function recommendations(x: RecInput): string[] {
  const generators = [anchorRec, topHitterRec, thRec, reachRec, planRec, lowStarRec, timingRec];
  return generators.map((g) => g(x)).filter((s): s is string => !!s).slice(0, 8);
}

/** Most common TH among players (ties → higher TH). */
function dominantTH(players: PlayerSummary[]): number | undefined {
  const counts = new Map<number, number>();
  for (const p of players) counts.set(p.th, (counts.get(p.th) ?? 0) + 1);
  let best: number | undefined;
  for (const [th, n] of counts) if (best === undefined || n > counts.get(best)! || (n === counts.get(best)! && th > best)) best = th;
  return best;
}

// ───────────────────────────── entry point ─────────────────────────────

/**
 * Strategy insights for our clan. Rate tables use the last `recentSeasons` seasons (default 6); the reach curve
 * covers same-TH hits only. Player-specific sections and recommendations only name eligible players (current
 * roster, TH ≥ eligibleMinTH). Recommendations are generated only from sections with enough data (n >= 10 per cell).
 */
export function computeStrategyInsights(
  ds: Dataset,
  model: RatingModel,
  players: PlayerSummary[],
  opts: StrategyOptions = {},
): StrategyInsights {
  const t = resolveThresholds(opts.thresholds);
  const latest = ds.seasons.at(-1);
  const recentSeasons = Math.max(1, Math.round(opts.recentSeasons ?? 6));
  const recentStart = (latest?.index ?? 0) - recentSeasons + 1;
  const windowStart = (latest?.index ?? 0) - t.windowSeasons + 1;
  const recent = ds.attacks.filter((a) => a.seasonIndex >= recentStart);
  const eligibleMinTH = opts.eligibleMinTH ?? DEFAULT_ELIGIBLE_MIN_TH;
  const eligible = players.filter((p) => isEligiblePlayer(p, eligibleMinTH));
  // Roster players with no CWL hits yet: 'unproven' guidance rows (rating = the model's prior), not left out.
  const known = new Set(players.map((p) => p.tag));
  const newcomers: GuidancePlayer[] = (opts.rosterOnly ?? [])
    .filter((r, i, all) => !known.has(r.tag) && r.th >= eligibleMinTH && all.findIndex((x) => x.tag === r.tag) === i)
    .map((r) => ({ tag: r.tag, name: r.name, th: r.th, rating: model.rating(r.tag, r.th), noHits: true }));

  const reachCurve = splitCells(
    recent.filter((a) => a.thDiff === 0),
    (a) => reachBucket(a.reach),
    REACH_BUCKETS.map((b) => b.label),
  ).map((c) => ({ bucket: c.key, ours: c.ours, league: c.league }));
  const thDiff = splitCells(recent, (a) => Math.max(-2, Math.min(1, a.thDiff)), TH_DIFFS).map((c) => ({
    thDiff: c.key,
    ours: c.ours,
    league: c.league,
  }));
  const pred = attackPredictor(model);
  const oursByTiming = [0, 1, 2, 3, 4].map((k) => recent.filter((a) => a.isOurs && timingBucket(a.sideOrderPct) === k));
  const timingExp = oursByTiming.map((list) => timingExpectation(list, pred));
  const timing = splitCells(recent, (a) => timingBucket(a.sideOrderPct), [0, 1, 2, 3, 4]).map((c) => {
    const e = timingExp[c.key]!;
    const ours: RateCell = e.n ? { ...c.ours, expectedOwnTripleRate: round4(e.own), expectedAvgTripleRate: round4(e.avg) } : c.ours;
    return { bucket: TIMING_BUCKETS[c.key]!, ours, league: c.league };
  });
  const plan = planEfficiency(ds, opts.reviews);

  let usage: StrategyInsights['topHitterUsage'] = [];
  let comfort: ComfortZone[] = [];
  let guidance: TargetGuidance[] = [];
  let env: RecInput['env'];
  if (latest) {
    const envCache = new Map<number, number>();
    const envOf = (th: number) => {
      let p = envCache.get(th);
      if (p === undefined) envCache.set(th, (p = environmentTriple(model, th, latest.index)));
      return p;
    };
    const ranks = latestSeasonRanks(ds, latest.index);
    const isLeftover = (a: AttackRecord) => isEasyLeftover(a, pTriple(pred.avg(a)), pred.env(a));
    usage = topHitterUsage(ds, eligible, t, recentStart, isLeftover);
    comfort = comfortZones(model, [...eligible, ...newcomers], ranks, latest.index, envOf);
    guidance = computeTargetGuidance(model, [...eligible, ...newcomers], {
      seasonIndex: latest.index,
      ranks,
      teamSize: latest.warSize || undefined,
    });
    const th = dominantTH(eligible);
    if (th !== undefined) {
      const pLower = pTriple(
        model.predict(
          { attackerTH: th, attackerRankPct: 0.5, defenderTH: th - 1, defenderRankPct: 0.5, seasonIndex: latest.index },
          { attackerEffect: false },
        ),
      );
      env = { th, pSame: envOf(th), pLower };
    }
  }

  const inWindow = ds.attacks.filter((a) => a.seasonIndex >= windowStart);
  const missedInWindow = ds.missed.filter((m) => m.isOurs && m.seasonIndex >= windowStart);
  const offenders = eligible
    .map((p) => ({
      name: p.name,
      low: inWindow.filter((a) => a.isOurs && a.attackerTag === p.tag && a.stars <= 1).length,
      missed: missedInWindow.filter((m) => m.playerTag === p.tag).length,
    }))
    .filter((o) => o.low >= 2 || o.missed > 0)
    .sort((a, b) => b.low + b.missed - (a.low + a.missed) || a.name.localeCompare(b.name));

  const recs = latest
    ? recommendations({
        t,
        seasonsLabel: recentSeasons === 1 ? 'this season' : `the last ${recentSeasons} seasons`,
        windowLabel: t.windowSeasons === 1 ? 'this season' : `the last ${t.windowSeasons} seasons`,
        reach: reachCurve,
        thDiff,
        timing,
        timingExpected: { first: timingExp[0], last: timingExp[4] },
        usage,
        guidance,
        plan,
        env,
        windowOurs: rateCell(inWindow.filter((a) => a.isOurs)),
        windowLeague: rateCell(inWindow.filter((a) => !a.isOurs)),
        windowMissed: missedInWindow.length,
        offenders,
      })
    : [];
  return {
    reachCurve,
    thDiff,
    timing,
    topHitterUsage: usage,
    comfortZones: comfort,
    targetGuidance: guidance,
    planEfficiency: plan,
    recommendations: recs,
  };
}
