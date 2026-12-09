/**
 * War review (hindsight): replay our attacks in order and score every target choice against the model — the chosen
 * target's P(3★) / expected new stars for that attacker at that moment, what the best plan at that moment had them do
 * instead and what the choice cost the TEAM (regret), behaviour tags — then benchmark the war against the optimal 1:1
 * plan at war start and summarize it in a few concrete sentences.
 *
 * Regret is team-level: at each hit, the optimal 1:1 assignment of our attackers still to hit (this one included) to
 * the open bases (expected new stars) is compared with the best assignment once this attacker is held to the base
 * they took. The best base for the attacker ALONE is almost always the easiest open one and ignores that someone else
 * then has to take the hard base, so it is not used.
 *
 * Tags use the same rules (and thresholds) as the flags: 'overreach' = a big reach that didn't triple at risky own
 * odds AND was a real choice (isFailedOverreach: not forced, not what the plan asked for); 'late' = sideOrderPct ≥
 * lateOrderPct, for top hitters or hits under 3★ (the last few support hits that tripled are not worth a tag); easy
 * targets = isEasyTarget (a lower TH, or an average attacker's P(3★) ≥ max(70%, environment + 4)).
 *
 * Leftover signal: late attackers inherit leftovers (in Champion CWL nobody re-hits a base, so a base with stars on it
 * is effectively taken). For every attack we compare the target's average-attacker P(3★) with the hardest base still
 * OPEN at that moment — no stars from us yet, so a hit there was worth the full 3★. A top hitter is tagged
 * 'top_hitter_on_easy' only when they took an easy base while a clearly harder base was open (≥ HARD_GAP = 5 points
 * lower average-attacker P(3★), and not easy itself). The "late anchors on freebies" insight then names that open base
 * ("#2 was still open — X took it later"); a top hitter who attacked late and found only freebies left wasn't choosing
 * badly — the assignment failed — and the insight names the hard base that had been taken earlier and finished
 * without a triple ("Reserve a hard base for the anchor").
 *
 * Ratings: the rating shown and the rating that decides who is an anchor (top hitter: rating ≥ topHitterXTriple, the
 * bar the planner and the strategy tiers use) are the same number — the rating in the war's own season, so a 2023 war
 * doesn't quote today's environment and "anchor, rated 78%" can't happen. Below the bar the best hitter is "our
 * highest-rated hitter".
 *
 * Wording: plain words — "3★ odds 49%", "hit #11 of our 15" (our side's hit order), "the best plan at war start (one
 * base each)" — and every player name wrapped in bidi isolates (isolateName) so RTL names don't reorder the sentence.
 */
import { environmentTriple, isEasyTarget, isFailedOverreach } from '../analytics/matchup';
import { DEFAULT_THRESHOLDS, RULE_CONSTANTS, resolveThresholds } from '../analytics/thresholds';
import type { FlagThresholds, PlayerRating, RatingModel, ReviewedAttack, StarDist, WarReview } from '../analytics/types';
import { isolateName } from '../text';
import type { Tag, War, WarMember } from '../types';
import { choiceCounterfactual } from './counterfactual';
import { solveAssignment } from './hungarian';
import {
  baseDifficulty,
  expectedNewStars,
  expectedStars,
  formatPct,
  formatStars,
  joinNames,
  lineupSize,
  matchupFor,
  ordinal,
  progressOf,
  warStateFor,
  type BaseProgress,
} from './state';

export interface ReviewThresholds {
  /** Rating xTriple at or above which an attacker counts as a top hitter. */
  topHitterXTriple: number;
  /** Reach (ranks above own lineup position) that counts as overreach. */
  overreach: number;
  /** Side order percentile (0 = our first hit, 1 = last possible) at or above which a hit is "late". */
  lateOrderPct: number;
}

/** The review's thresholds are the flag thresholds (thresholds.ts) — derived, so they can't drift apart. */
export const DEFAULT_REVIEW_THRESHOLDS: ReviewThresholds = {
  topHitterXTriple: DEFAULT_THRESHOLDS.topHitterXTriple,
  overreach: DEFAULT_THRESHOLDS.overreach,
  lateOrderPct: DEFAULT_THRESHOLDS.lateOrderPct,
};

export interface ReviewWarOptions {
  /** Flag thresholds (any subset; resolved with resolveThresholds) — the same ones the flags use. */
  thresholds?: Partial<FlagThresholds>;
  /** Season index passed to the model (default: the model's latest season). */
  seasonIndex?: number;
}

/**
 * @deprecated Easy targets now use isEasyTarget (thresholds.ts: max(easyTargetPTriple, environment +
 * easyTargetEnvMargin), or a lower TH) like the flags. Kept for compatibility.
 */
export const EASY_BASE_P_TRIPLE = RULE_CONSTANTS.easyTargetPTriple;
/** A 3★ on a target below this attacker-specific P(3★) is clutch. */
const CLUTCH_P_TRIPLE = 0.5;
/** Team regret (expected stars) from which a target choice is named in the insights. */
const NOTABLE_REGRET = 0.15;
/** An open base is "clearly harder" when its average-attacker P(3★) is at least this much below the target's. */
export const HARD_GAP = RULE_CONSTANTS.wastedHardGap;
/** Late anchors named in the "late anchors on freebies" insight. */
const MAX_LATE_ANCHORS = 2;

type ReviewTag = ReviewedAttack['tags'][number];

/** Leftover signal for one attack. */
interface Leftover {
  /** Average-attacker P(3★) on the target (this attacker's TH and lineup slot, no skill term). */
  targetAvg: number;
  /** Hardest base still open right before the hit (no stars from us yet; the target excluded), if any. */
  hardest?: { member: WarMember; avg: number };
}

/** Reviewed attack plus replay context used for the insights. */
interface Replayed extends ReviewedAttack {
  attackerTH: number;
  /** 1-based position of this hit among OUR side's hits ("hit #11 of our 15"). */
  hitIndex: number;
  /** Best stars on the target before this hit. */
  priorStars: number;
  leftover: Leftover;
  /** 'top_hitter_on_easy' was set (a clearly harder base was open at the hit). */
  harderOpen: boolean;
}

/**
 * Review our side's attacks in `war` (our clan may be sides[0] or sides[1]).
 * In-progress wars are reviewed up to the latest attack; `missed` is only filled for ended wars.
 * @throws Error when `ourTag` is not in the war.
 */
export function reviewWar(war: War, ourTag: Tag, model: RatingModel, opts: ReviewWarOptions = {}): WarReview {
  const t = resolveThresholds(opts.thresholds);
  const c = RULE_CONSTANTS;
  const { us, them } = warStateFor(war, ourTag);
  const size = lineupSize(war, us, them);
  const si = opts.seasonIndex;
  const enemy = new Map(them.members.map((m) => [m.tag, m]));
  // The war season's rating is both what is shown and what decides who is an anchor (top hitter); the reference-season
  // rating (time-invariant skill) only breaks ties when ordering.
  const ratings = new Map<Tag, PlayerRating>(us.members.map((m) => [m.tag, model.rating(m.tag, m.th)]));
  const seasonRatings = new Map<Tag, PlayerRating>(us.members.map((m) => [m.tag, si === undefined ? ratings.get(m.tag)! : model.rating(m.tag, m.th, si)]));
  const isTop = (tag: Tag) => (seasonRatings.get(tag)?.xTriple ?? 0) >= t.topHitterXTriple;
  const ended = war.state === 'warEnded';
  const apm = war.attacksPerMember || 1;

  const envCache = new Map<number, number>();
  const envOf = (th: number) => {
    let p = envCache.get(th);
    if (p === undefined) envCache.set(th, (p = environmentTriple(model, th, si)));
    return p;
  };
  // Model distributions per (attacker, base, cleanup?) — cached for the whole war.
  const distCache = new Map<string, StarDist>();
  const distOf = (a: WarMember, d: WarMember, attempts: number): StarDist => {
    const key = `${a.tag}|${d.tag}|${attempts > 0 ? 1 : 0}`;
    let dist = distCache.get(key);
    if (!dist) distCache.set(key, (dist = model.predict(matchupFor(a, d, size, attempts, si))));
    return dist;
  };
  // Average-attacker P(3★) (no skill term) from an attacker's TH and lineup slot on a fresh base — cached.
  const avgCache = new Map<string, number>();
  const avgP3 = (attacker: WarMember, d: WarMember): number => {
    const key = `${attacker.tag}|${d.tag}`;
    let p = avgCache.get(key);
    if (p === undefined) {
      p = model.predict(matchupFor(attacker, d, size, 0, si), { attackerEffect: false })[3];
      avgCache.set(key, p);
    }
    return p;
  };

  // Hindsight benchmark: optimal 1:1 plan at war start (whole lineup vs every base at 0★).
  const startValue = us.members.map((a) => them.members.map((d) => expectedStars(distOf(a, d, 0))));
  const optimal = solveAssignment(startValue);

  const ours = us.members
    .flatMap((member) => member.attacks.map((attack) => ({ member, attack })))
    .filter(({ attack }) => enemy.has(attack.defenderTag))
    .sort((x, y) => x.attack.order - y.attack.order);

  const attacks: Replayed[] = [];
  ours.forEach(({ member, attack }, i) => {
    const defender = enemy.get(attack.defenderTag)!;
    const state = warStateFor(war, ourTag, attack.order); // state right before this hit
    const { best } = state;
    const prior = progressOf(state, defender.tag);
    const dist = distOf(member, defender, prior.attempts);
    const chosen = expectedNewStars(dist, prior.stars);
    const newStars = Math.max(0, attack.stars - prior.stars);
    const sideOrderPct = size > 1 ? Math.min(1, i / (size - 1)) : 0;
    const leftover = leftoverFor(member, defender, them.members, best, avgP3);

    // The plan at that moment: our attackers still to hit × the open bases, valued at expected NEW stars.
    const remaining = us.members.filter((m) => (state.attacksUsed.get(m.tag) ?? 0) < apm || m.tag === member.tag);
    const open = them.members.filter((d) => progressOf(state, d.tag).stars < 3 || d.tag === defender.tag);
    const value = remaining.map((a) =>
      open.map((d) => {
        const p = progressOf(state, d.tag);
        return expectedNewStars(distOf(a, d, p.attempts), p.stars);
      }),
    );
    const me = remaining.indexOf(member);
    const pick = open.indexOf(defender);
    const cf = choiceCounterfactual(value, me, pick);
    const altGain = Math.max(Number.NEGATIVE_INFINITY, ...value[me]!.filter((_, j) => j !== pick).map((v) => v - chosen));
    const plannedAtStart = optimal.assignment[us.members.indexOf(member)] === them.members.indexOf(defender);
    const choice = { altGain, planned: cf.planCol === pick || plannedAtStart };

    const tags: ReviewTag[] = [];
    const reach = member.rank - defender.rank;
    const thDiff = defender.th - member.th;
    const top = isTop(member.tag);
    if (isFailedOverreach({ reach, thDiff, stars: attack.stars }, dist[3], envOf(member.th), choice, t, c)) tags.push('overreach');
    if (attack.stars <= 1) tags.push('low_star');
    if (newStars === 0) tags.push('zero_value');
    if (sideOrderPct >= t.lateOrderPct - 1e-9 && (top || attack.stars < 3)) tags.push('late');
    const harderOpen = top && onEasyWhileHarderOpen(member, defender, leftover, envOf(member.th));
    if (harderOpen) tags.push('top_hitter_on_easy');
    if (attack.stars === 3 && newStars > 0 && (dist[3] < CLUTCH_P_TRIPLE || prior.attempts > 0)) tags.push('clutch');
    if (prior.attempts > 0) tags.push('cleanup');

    const reviewed: Replayed = {
      attackId: `${war.warTag}:${attack.order}`,
      order: attack.order,
      attackerTag: member.tag,
      attackerName: member.name,
      attackerRank: member.rank,
      defenderTag: defender.tag,
      defenderName: defender.name,
      defenderRank: defender.rank,
      defenderTH: defender.th,
      stars: attack.stars,
      destruction: attack.destruction,
      newStars,
      pTriple: dist[3],
      expectedNewStars: chosen,
      regret: cf.regret,
      tags,
      attackerTH: member.th,
      hitIndex: i + 1,
      priorStars: prior.stars,
      leftover,
      harderOpen,
    };
    if (cf.regret > 0 && cf.planCol >= 0 && cf.planCol !== pick) {
      const alt = open[cf.planCol]!;
      const p = progressOf(state, alt.tag);
      const altDist = distOf(member, alt, p.attempts);
      reviewed.bestAlt = {
        defenderTag: alt.tag,
        defenderName: alt.name,
        defenderRank: alt.rank,
        expectedNewStars: expectedNewStars(altDist, p.stars),
        pTriple: altDist[3],
      };
      if (cf.planRowOnPick >= 0 && cf.planRowOnPick !== me) {
        const holder = remaining[cf.planRowOnPick]!;
        reviewed.planOnTarget = { attackerTag: holder.tag, attackerName: holder.name, attackerRank: holder.rank };
      }
    }
    attacks.push(reviewed);
  });

  const expectedGivenChoices = attacks.reduce((s, a) => s + a.expectedNewStars, 0);

  const missed = ended
    ? us.members
        .filter((m) => m.attacks.length < apm)
        .map((m) => ({ playerTag: m.tag, playerName: m.name, rank: m.rank }))
    : [];

  const result: WarReview['result'] = !ended
    ? 'inProgress'
    : us.stars !== them.stars
      ? us.stars > them.stars
        ? 'win'
        : 'loss'
      : us.destruction !== them.destruction
        ? us.destruction > them.destruction
          ? 'win'
          : 'loss'
        : 'tie';

  const insights = reviewInsights({
    model,
    size,
    seasonIndex: si,
    isTop,
    rating: (tag) => ratings.get(tag)?.xTriple ?? 0,
    seasonRating: (tag) => seasonRatings.get(tag)?.xTriple ?? 0,
    us: us.members,
    them: them.members,
    attacks,
    missed,
    result,
    ourStars: us.stars,
    theirStars: them.stars,
    expectedGivenChoices,
    optimalExpected: optimal.total,
    optimalValueOf: (tag) => {
      const row = us.members.findIndex((m) => m.tag === tag);
      const col = row >= 0 ? optimal.assignment[row]! : -1;
      return col >= 0 ? startValue[row]![col]! : 0;
    },
    ourHits: us.members.length * apm,
  });

  return {
    warTag: war.warTag,
    season: war.season,
    round: war.round,
    state: war.state,
    opponent: { tag: them.tag, name: them.name },
    result,
    ourStars: us.stars,
    theirStars: them.stars,
    ourDestruction: us.destruction,
    theirDestruction: them.destruction,
    expectedGivenChoices,
    optimalExpected: optimal.total,
    attacks: attacks.map(toReviewedAttack),
    missed,
    insights,
  };
}

/** Strip the replay-only fields. */
function toReviewedAttack(a: Replayed): ReviewedAttack {
  const { attackerTH: _th, hitIndex: _i, priorStars: _p, leftover: _l, harderOpen: _h, ...rest } = a;
  return rest;
}

/**
 * The leftover signal: the target's average-attacker P(3★) and the hardest base still open right before the hit —
 * no stars from us yet (a base with stars is effectively taken: in Champion CWL nobody re-hits), target excluded;
 * hardest = lowest average-attacker P(3★), ties → higher in the lineup.
 */
function leftoverFor(
  attacker: WarMember,
  target: WarMember,
  bases: readonly WarMember[],
  best: Map<Tag, BaseProgress>,
  avgP3: (attacker: WarMember, d: WarMember) => number,
): Leftover {
  const out: Leftover = { targetAvg: avgP3(attacker, target) };
  for (const d of bases) {
    if (d.tag === target.tag || progressOf({ best }, d.tag).stars > 0) continue;
    const avg = avgP3(attacker, d);
    if (!out.hardest || avg < out.hardest.avg - 1e-12 || (Math.abs(avg - out.hardest.avg) <= 1e-12 && d.rank < out.hardest.member.rank)) {
      out.hardest = { member: d, avg };
    }
  }
  return out;
}

/** Easy for this attacker (the flags' rule): a lower TH, or an average attacker's P(3★) ≥ max(70%, environment + 4). */
const isEasyFor = (attacker: WarMember, d: WarMember, avg: number, env: number) => isEasyTarget({ thDiff: d.th - attacker.th }, avg, env);

/**
 * True when the target was easy while a clearly harder base was still open: the hardest open base is not easy
 * itself and its average-attacker P(3★) is at least HARD_GAP below the target's.
 */
function onEasyWhileHarderOpen(attacker: WarMember, target: WarMember, leftover: Leftover, env: number): boolean {
  if (!isEasyFor(attacker, target, leftover.targetAvg, env)) return false;
  const hard = leftover.hardest;
  return !!hard && !isEasyFor(attacker, hard.member, hard.avg, env) && leftover.targetAvg - hard.avg >= HARD_GAP - 1e-12;
}

interface InsightContext {
  model: RatingModel;
  size: number;
  seasonIndex?: number;
  /** Anchor / top hitter: the war season's rating at or above topHitterXTriple. */
  isTop: (tag: Tag) => boolean;
  /** Reference-season rating xTriple (tie-break when ordering). */
  rating: (tag: Tag) => number;
  /** Rating xTriple in the war's own season (shown, ordering, and the anchor bar). */
  seasonRating: (tag: Tag) => number;
  us: WarMember[];
  them: WarMember[];
  attacks: Replayed[];
  missed: WarReview['missed'];
  result: WarReview['result'];
  ourStars: number;
  theirStars: number;
  expectedGivenChoices: number;
  optimalExpected: number;
  /** Expected stars the optimal war-start plan gave this member. */
  optimalValueOf: (tag: Tag) => number;
  /** Our side's possible hits (lineup × attacks each): the "15" in "hit #11 of our 15". */
  ourHits: number;
}

const thLabel = (d: { defenderTH: number }, attackerTH: number) => (d.defenderTH !== attackerTH ? `, TH${d.defenderTH}` : '');

/** Enemy bases by difficulty (average-attacker P(3★) over our lineup, lower = harder; ties → higher in the lineup). */
function basesByDifficulty(ctx: InsightContext): { d: WarMember; difficulty: number }[] {
  return ctx.them
    .map((d) => ({ d, difficulty: baseDifficulty(ctx.model, ctx.us, d, ctx.size, ctx.seasonIndex) }))
    .sort((x, y) => x.difficulty - y.difficulty || x.d.rank - y.d.rank);
}

/**
 * "their hardest base at 55% for an average attacker" / "their 5th-hardest base at 63% …" — "hardest" is what the
 * planner means by it: the lowest 3★ odds for an average attacker (not the lineup rank).
 */
function hardnessText(ranked: { d: WarMember; difficulty: number }[], tag: Tag): string {
  const i = ranked.findIndex((b) => b.d.tag === tag);
  if (i < 0) return '';
  const which = i === 0 ? 'their hardest base' : `their ${ordinal(i + 1)}-hardest base`;
  return `${which} at ${formatPct(ranked[i]!.difficulty)} for an average attacker`;
}

/** "Lord Thanatos (#1)": an isolated name and lineup rank. */
const who = (name: string, rank: number) => `${isolateName(name)} (#${rank})`;

/**
 * Up to 6 concrete sentences: score vs benchmarks, how the best hitter was used, late anchors on freebies, what the
 * best plan had instead, overreach, misses, low stars, clutch.
 */
function reviewInsights(ctx: InsightContext): string[] {
  const out: string[] = [];
  const { attacks } = ctx;

  // 1. Actual vs expected vs optimal (a perfect war says so first).
  if (ctx.result === 'inProgress') {
    out.push(
      `In progress: ${ctx.ourStars}★ from ${attacks.length} attacks vs ${formatStars(ctx.expectedGivenChoices)} expected from the targets chosen; the best plan at war start (one base each) projected ${formatStars(ctx.optimalExpected)} for all ${ctx.us.length} hits.`,
    );
  } else {
    const verdict = ctx.result === 'win' ? 'Won' : ctx.result === 'loss' ? 'Lost' : 'Tied';
    const perfect = attacks.length >= ctx.us.length && ctx.missed.length === 0 && attacks.length > 0 && attacks.every((a) => a.stars === 3);
    out.push(
      `${perfect ? `Perfect war: ${attacks.length}/${attacks.length} 3★. ` : ''}${verdict} ${ctx.ourStars}–${ctx.theirStars}: ${ctx.ourStars}★ vs ${formatStars(ctx.expectedGivenChoices)} expected from the targets chosen; the best plan at war start (one base each) projected ${formatStars(ctx.optimalExpected)}.`,
    );
  }

  // 2. How the best hitter was used, unless the late-anchor sentence (3) already covers that hit.
  const ranked = basesByDifficulty(ctx);
  const late = lateAnchorInsight(ctx, ranked);
  const top = topHitterSentence(ctx, ranked, late?.covered ?? new Set());
  if (top) out.push(top);

  // 3. Late anchors that landed on freebies.
  if (late) out.push(late.text);

  // 4. What the best plan at that moment had instead (team-level regret; never a 3★ hit; one alternative per base).
  const used = new Set<Tag>();
  const regrets = attacks
    .filter((a) => a.regret >= NOTABLE_REGRET && a.bestAlt && a.priorStars < 3 && a.stars < 3)
    .sort((x, y) => y.regret - x.regret)
    .filter((a) => {
      if (used.has(a.bestAlt!.defenderTag)) return false;
      used.add(a.bestAlt!.defenderTag);
      return true;
    })
    .slice(0, 2);
  if (regrets.length) {
    const parts = regrets.map((a) => {
      const other = a.planOnTarget ? ` and ${who(a.planOnTarget.attackerName, a.planOnTarget.attackerRank)} on #${a.defenderRank}` : '';
      return `${who(a.attackerName, a.attackerRank)} took #${a.defenderRank}${a.priorStars > 0 ? ` (already ${a.priorStars}★)` : ''} for ${a.stars}★; the plan at that moment had them on #${a.bestAlt!.defenderRank}${other} — about ${a.regret.toFixed(1)}★ for the team`;
    });
    out.push(`What the best plan had instead: ${parts.join('; ')}.`);
  }

  // 5. Overreach that failed (same rule as the overreach flags).
  const over = attacks.filter((a) => a.tags.includes('overreach')).sort((x, y) => x.pTriple - y.pTriple);
  if (over.length) {
    const parts = over
      .slice(0, 3)
      .map((a) => `${who(a.attackerName, a.attackerRank)} → #${a.defenderRank}${thLabel(a, a.attackerTH)} for ${a.stars}★ (3★ odds ${formatPct(a.pTriple)})`);
    const more = over.length > 3 ? ` and ${over.length - 3} more` : '';
    out.push(`Overreach without a triple: ${parts.join('; ')}${more}.`);
  }

  // 6. Missed attacks.
  if (ctx.missed.length) {
    const lost = ctx.missed.reduce((s, m) => s + ctx.optimalValueOf(m.playerTag), 0);
    out.push(
      `Missed attacks: ${joinNames(ctx.missed.map((m) => who(m.playerName, m.rank)))} — about ${formatStars(lost)} of expected stars left on the table.`,
    );
  }

  // 7. Low-star hits not already explained by overreach.
  const low = attacks.filter((a) => a.tags.includes('low_star') && !a.tags.includes('overreach'));
  if (low.length) {
    const parts = low
      .slice(0, 3)
      .map((a) => `${who(a.attackerName, a.attackerRank)} ${a.stars}★ on #${a.defenderRank} (3★ odds ${formatPct(a.pTriple)})`);
    out.push(`Low-star hits: ${parts.join('; ')}${low.length > 3 ? ` and ${low.length - 3} more` : ''}.`);
  }

  // 8. Wasted hits on bases that were already tripled.
  const wasted = attacks.filter((a) => a.tags.includes('zero_value') && a.priorStars >= 3);
  if (wasted.length) {
    out.push(`Zero-value hits on already-3★ bases: ${joinNames(wasted.map((a) => `${who(a.attackerName, a.attackerRank)} on #${a.defenderRank}`))}.`);
  }

  // 9. Clutch shout-outs.
  const clutch = attacks.filter((a) => a.tags.includes('clutch')).sort((x, y) => x.pTriple - y.pTriple);
  if (clutch.length) {
    const parts = clutch
      .slice(0, 3)
      .map((a) =>
        a.tags.includes('cleanup')
          ? `${who(a.attackerName, a.attackerRank)} finished #${a.defenderRank} (cleanup, 3★ odds ${formatPct(a.pTriple)})`
          : `${who(a.attackerName, a.attackerRank)} 3★'d #${a.defenderRank} with ${formatPct(a.pTriple)} 3★ odds`,
      );
    out.push(`Clutch: ${parts.join('; ')}.`);
  }

  return out.slice(0, 6);
}

/**
 * How our best hitter (highest rating in the war's season) was used, e.g. "Lord Thanatos (#1, anchor, rated 86%) took
 * #5 (TH19) for 3★ as hit #11 of our 15 — their 2nd-hardest base at 61% for an average attacker, exactly where an
 * anchor belongs." "anchor" only at/above the top-hitter bar, else "our highest-rated hitter". Skipped when their hit is
 * in `covered`.
 */
function topHitterSentence(ctx: InsightContext, bases: { d: WarMember; difficulty: number }[], covered: ReadonlySet<string>): string | undefined {
  const byRating = [...ctx.us].sort(
    (x, y) => ctx.seasonRating(y.tag) - ctx.seasonRating(x.tag) || ctx.rating(y.tag) - ctx.rating(x.tag) || x.rank - y.rank,
  );
  const hitter = byRating.find((m) => ctx.attacks.some((a) => a.attackerTag === m.tag));
  if (!hitter || ctx.them.length === 0) return undefined;
  const hit = ctx.attacks.find((a) => a.attackerTag === hitter.tag)!;
  if (covered.has(hit.attackId)) return undefined;

  const hardest = bases[0]!;
  // "Top base" = among the hardest third of the enemy lineup (model-agnostic; robust to coarse models).
  const targetIdx = bases.findIndex((b) => b.d.tag === hit.defenderTag);
  const topCount = Math.max(1, Math.ceil(bases.length / 3));

  const anchor = ctx.isTop(hitter.tag);
  const name = isolateName(hitter.name);
  const head =
    `${name} (#${hitter.rank}, ${anchor ? 'anchor' : 'our highest-rated hitter'}, rated ${formatPct(ctx.seasonRating(hitter.tag))}) ` +
    `took #${hit.defenderRank} (TH${hit.defenderTH}) for ${hit.stars}★ as hit #${hit.hitIndex} of our ${ctx.ourHits}`;
  if (targetIdx >= 0 && targetIdx < topCount) {
    const where = hardnessText(bases, hit.defenderTag);
    const fit = anchor ? 'exactly where an anchor belongs' : 'where the best available hitter belongs';
    return hit.tags.includes('late')
      ? `${head} — ${where}, but late: hitting early lets the rest re-plan around failures.`
      : `${head} — ${where}, ${fit}.`;
  }
  const pOnHardest = ctx.model.predict(matchupFor(hitter, hardest.d, ctx.size, 0, ctx.seasonIndex))[3];
  const first = ctx.attacks.find((a) => a.defenderTag === hardest.d.tag);
  const other = first
    ? `, while ${who(first.attackerName, first.attackerRank)} took it with ${formatPct(first.pTriple)} and got ${first.stars}★`
    : ', and nobody attacked it';
  return `${head} — ${name} had ${formatPct(pOnHardest)} 3★ odds on #${hardest.d.rank} (${hardnessText(bases, hardest.d.tag)})${other}.`;
}

/**
 * Late anchors on freebies: anchors whose late hit (tag 'late') landed on a lower-TH base, each paired with a hard base
 * and what happened to it — only when that base finished without a 3★ (otherwise nothing was lost):
 *  - a clearly harder base was still OPEN at the hit (tagged 'top_hitter_on_easy'): that base, e.g. "#2 (TH19) was
 *    still open; X took it later with 61% 3★ odds and it ended 2★" — the anchor should have taken it;
 *  - nothing harder was open (the assignment failed them): the hardest same-or-higher-TH base that finished without a
 *    3★, e.g. "#2 (TH19) had been taken by X with 61% 3★ odds and ended 2★" — reserve a hard base for the anchor.
 * Distinct per anchor. `covered` = the attack ids described.
 */
function lateAnchorInsight(ctx: InsightContext, ranked: { d: WarMember; difficulty: number }[]): { text: string; covered: Set<string> } | undefined {
  const hits = ctx.attacks
    .filter((a) => ctx.isTop(a.attackerTag) && a.tags.includes('late') && a.defenderTH < a.attackerTH)
    .sort((x, y) => ctx.seasonRating(y.attackerTag) - ctx.seasonRating(x.attackerTag) || ctx.rating(y.attackerTag) - ctx.rating(x.attackerTag) || x.order - y.order);
  if (hits.length === 0) return undefined;

  const finalStars = new Map<Tag, number>();
  const firstOn = new Map<Tag, Replayed>();
  for (const a of ctx.attacks) {
    finalStars.set(a.defenderTag, Math.max(finalStars.get(a.defenderTag) ?? 0, a.stars));
    if (!firstOn.has(a.defenderTag)) firstOn.set(a.defenderTag, a);
  }
  const ended = ctx.result !== 'inProgress';
  const paired = new Set<Tag>();
  const covered = new Set<string>();
  const sentences: string[] = [];
  let assignmentFailed = 0;
  let tookFreebie = 0;
  let extra = 0;
  for (const hit of hits) {
    const anchor = ctx.us.find((m) => m.tag === hit.attackerTag);
    if (!anchor) continue;
    const open = hit.harderOpen ? hit.leftover.hardest?.member : undefined;
    const pick = open
      ? (finalStars.get(open.tag) ?? 0) < 3 && !paired.has(open.tag)
        ? open
        : undefined
      : ranked.find((b) => b.d.th >= anchor.th && !paired.has(b.d.tag) && (finalStars.get(b.d.tag) ?? 0) < 3)?.d;
    if (!pick) continue;
    if (sentences.length >= MAX_LATE_ANCHORS) {
      extra++;
      continue;
    }
    paired.add(pick.tag);
    covered.add(hit.attackId);
    if (open) tookFreebie++;
    else assignmentFailed++;

    const name = isolateName(anchor.name);
    const base = `#${pick.rank} (TH${pick.th}), ${hardnessText(ranked, pick.tag)},`;
    const stars = finalStars.get(pick.tag) ?? 0;
    const end = ended ? `ended ${stars}★` : `is at ${stars}★ so far`;
    const taker = firstOn.get(pick.tag);
    const fate = !taker
      ? open
        ? `${base} was still open and never attacked`
        : `${base} was never attacked`
      : taker.order < hit.order
        ? `${base} had been taken by ${isolateName(taker.attackerName)} with ${formatPct(taker.pTriple)} 3★ odds and ${end}`
        : `${base} was still open; ${isolateName(taker.attackerName)} took it later with ${formatPct(taker.pTriple)} 3★ odds and it ${end}`;
    const pOwn = ctx.model.predict(matchupFor(anchor, pick, ctx.size, 0, ctx.seasonIndex))[3];
    sentences.push(
      `${name} took #${hit.defenderRank} (TH${hit.defenderTH}), a freebie, as hit #${hit.hitIndex} of our ${ctx.ourHits}; ${fate} (${name} would have had ${formatPct(pOwn)} there).`,
    );
  }
  if (sentences.length === 0) return undefined;
  const more = extra > 0 ? ` ${extra} more late anchor${extra > 1 ? 's' : ''} landed on freebies.` : '';
  const advice: string[] = [];
  if (assignmentFailed) {
    advice.push(
      assignmentFailed + (extra > 0 ? extra : 0) > 1
        ? 'Reserve the hard bases for the anchors and send support hitters to the freebies early.'
        : 'Reserve a hard base for the anchor and send support hitters to the freebies early.',
    );
  }
  if (tookFreebie) advice.push('With a hard base still open, an anchor should take it rather than a freebie.');
  return { text: `${sentences.join(' ')}${more} ${advice.join(' ')}`, covered };
}
