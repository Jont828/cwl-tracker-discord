/**
 * War-state reconstruction and expected-stars math shared by the war planner and the war review.
 *
 * Star math assumes attack outcomes are independent given the matchup, which is what the
 * RatingModel provides: P(S = s) for s = 0..3 per attacker/base pair.
 */
import { rankPct } from '../analytics/dataset';
import type { MatchupInput, PredictOptions, RatingModel, StarDist } from '../analytics/types';
import { sidesFor } from '../normalize';
import type { Tag, War, WarMember, WarSide } from '../types';

// ───────────────────────────── War state ─────────────────────────────

/** Our side's best result on one enemy base. */
export interface BaseProgress {
  /** Best stars so far (0..3). */
  stars: number;
  /** Best destruction % so far. */
  destruction: number;
  /** Number of our attacks on this base so far. */
  attempts: number;
}

/** State of a war from our side's point of view at a point in the attack order. */
export interface OurWarState {
  us: WarSide;
  them: WarSide;
  /** Best result per enemy base (defender tag) from our attacks; bases never attacked are absent. */
  best: Map<Tag, BaseProgress>;
  /** Our members who have attacked. */
  attacked: Set<Tag>;
  /** Attacks used per our member (members without attacks are absent). */
  attacksUsed: Map<Tag, number>;
  /** Our war score from the replayed attacks: sum of best stars over the enemy bases. */
  starsSoFar: number;
}

/**
 * Replay our side's attacks (sorted by order) to reconstruct the war state.
 * Only attacks with `order < beforeOrder` count; all attacks when `beforeOrder` is undefined.
 * Attacks on a defender missing from the enemy lineup (data glitch) count as used but add no progress.
 * Works whichever side (sides[0] or sides[1]) our clan is on.
 * @throws Error when `ourTag` is not one of the two clans in the war.
 */
export function warStateFor(war: War, ourTag: Tag, beforeOrder?: number): OurWarState {
  const sides = sidesFor(war, ourTag);
  if (!sides) throw new Error(`Clan ${ourTag} is not in war ${war.warTag}`);
  const { us, them } = sides;
  const enemy = new Set(them.members.map((m) => m.tag));
  const attacks = us.members
    .flatMap((member) => member.attacks.map((attack) => ({ member, attack })))
    .filter(({ attack }) => beforeOrder === undefined || attack.order < beforeOrder)
    .sort((x, y) => x.attack.order - y.attack.order);

  const best = new Map<Tag, BaseProgress>();
  const attacked = new Set<Tag>();
  const attacksUsed = new Map<Tag, number>();
  for (const { member, attack } of attacks) {
    attacked.add(member.tag);
    attacksUsed.set(member.tag, (attacksUsed.get(member.tag) ?? 0) + 1);
    if (!enemy.has(attack.defenderTag)) continue;
    const prior = best.get(attack.defenderTag) ?? { stars: 0, destruction: 0, attempts: 0 };
    best.set(attack.defenderTag, {
      stars: Math.max(prior.stars, attack.stars),
      destruction: Math.max(prior.destruction, attack.destruction),
      attempts: prior.attempts + 1,
    });
  }
  let starsSoFar = 0;
  for (const p of best.values()) starsSoFar += p.stars;
  return { us, them, best, attacked, attacksUsed, starsSoFar };
}

/** Progress on a base, defaulting to untouched. */
export function progressOf(state: Pick<OurWarState, 'best'>, defenderTag: Tag): BaseProgress {
  return state.best.get(defenderTag) ?? { stars: 0, destruction: 0, attempts: 0 };
}

/** Lineup size used for rank percentiles: the larger of the war's teamSize and both lineups. */
export function lineupSize(war: War, us: WarSide, them: WarSide): number {
  return Math.max(1, war.teamSize || 0, us.members.length, them.members.length);
}

/**
 * Model input for `attacker` hitting `defender`. rankPct = (rank-1)/(teamSize-1) (0 = top).
 * @param attempts our earlier attacks on this base; > 0 marks the hit as a cleanup.
 */
export function matchupFor(
  attacker: WarMember,
  defender: WarMember,
  teamSize: number,
  attempts: number,
  seasonIndex?: number,
): MatchupInput {
  const m: MatchupInput = {
    attackerTag: attacker.tag,
    attackerTH: attacker.th,
    attackerRankPct: rankPct(attacker.rank, teamSize),
    defenderTag: defender.tag,
    defenderTH: defender.th,
    defenderRankPct: rankPct(defender.rank, teamSize),
    isCleanup: attempts > 0,
  };
  if (seasonIndex !== undefined) m.seasonIndex = seasonIndex;
  return m;
}

/**
 * Base difficulty: mean P(3★) of an AVERAGE attacker (no attacker skill term) from `lineup` on
 * `defender`. Lower = harder. Accounts for TH differences and the base's lineup position.
 */
export function baseDifficulty(
  model: RatingModel,
  lineup: readonly WarMember[],
  defender: WarMember,
  teamSize: number,
  seasonIndex?: number,
): number {
  if (lineup.length === 0) return 0;
  const opts: PredictOptions = { attackerEffect: false };
  let sum = 0;
  for (const a of lineup) sum += model.predict(matchupFor(a, defender, teamSize, 0, seasonIndex), opts)[3];
  return sum / lineup.length;
}

// ───────────────────────────── Star math ─────────────────────────────

const clampStars = (s: number): number => Math.max(0, Math.min(3, Math.round(s)));

/** P(stars >= k). k <= 0 → 1, k > 3 → 0. */
export function pAtLeast(dist: StarDist, k: number): number {
  if (k <= 0) return 1;
  let p = 0;
  for (let s = Math.ceil(k); s <= 3; s++) p += dist[s as 0 | 1 | 2 | 3];
  return p;
}

/** Expected stars of an attack on a fresh base: Σ_k P(stars >= k). */
export function expectedStars(dist: StarDist): number {
  return dist[1] + 2 * dist[2] + 3 * dist[3];
}

/**
 * Expected NEW stars on a base whose current best is `best`:
 * E[max(0, S − best)] = Σ_{k > best} P(stars >= k).
 */
export function expectedNewStars(dist: StarDist, best: number): number {
  let e = 0;
  for (let k = clampStars(best) + 1; k <= 3; k++) e += pAtLeast(dist, k);
  return e;
}

/** Point-mass distribution at `stars`. */
export function pointDist(stars: number): StarDist {
  const d: StarDist = [0, 0, 0, 0];
  d[clampStars(stars) as 0 | 1 | 2 | 3] = 1;
  return d;
}

/**
 * Distribution of max(best, S1, ..., Sn) for independent outcomes S_i ~ dists[i]
 * (the base's best stars after those attacks).
 */
export function maxStarsDist(best: number, dists: readonly StarDist[]): StarDist {
  const b = clampStars(best);
  const cdf = [0, 1, 2, 3].map((s) => (s < b ? 0 : dists.reduce((p, d) => p * (1 - pAtLeast(d, s + 1)), 1)));
  return [cdf[0]!, cdf[1]! - cdf[0]!, cdf[2]! - cdf[1]!, cdf[3]! - cdf[2]!];
}

/**
 * Expected stars an attack adds on top of an uncertain prior best:
 * E[max(0, S − M)] = Σ_{k=1..3} P(S >= k)·P(M < k), with S ~ dist and M ~ prior independent.
 */
export function expectedGainOver(dist: StarDist, prior: StarDist): number {
  let e = 0;
  let pBelow = 0;
  for (let k = 1; k <= 3; k++) {
    pBelow += prior[(k - 1) as 0 | 1 | 2];
    e += pAtLeast(dist, k) * pBelow;
  }
  return e;
}

// ───────────────────────────── Text helpers ─────────────────────────────

/** 0.934 → "93%". */
export function formatPct(p: number): string {
  return `${Math.round(p * 100)}%`;
}

/** Ranks as "#1–#3" when contiguous, else "#1, #4, #6" (sorted ascending, deduplicated). */
export function formatRanks(ranks: readonly number[]): string {
  const sorted = [...new Set(ranks)].sort((a, b) => a - b);
  if (sorted.length === 0) return '';
  if (sorted.length === 1) return `#${sorted[0]}`;
  const contiguous = sorted.every((r, i) => i === 0 || r === sorted[i - 1]! + 1);
  return contiguous ? `#${sorted[0]}–#${sorted.at(-1)}` : sorted.map((r) => `#${r}`).join(', ');
}

/** "A", "A and B", "A, B and C". */
export function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** 1 → "1st", 22 → "22nd", 13 → "13th". */
export function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const suffix = ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${suffix}`;
}

/** Stars with one decimal: 39.84 → "39.8★". */
export function formatStars(x: number): string {
  return `${x.toFixed(1)}★`;
}

/** ISO timestamp → "HH:MM UTC" (e.g. "2026-12-08T23:10:14.000Z" → "23:10 UTC"); '' when unparseable. */
export function formatUtcTime(iso: string | undefined): string {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}
