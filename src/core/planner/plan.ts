/**
 * War plan: who should hit which base, and in what order.
 *
 * Assignment
 * - Preparation (or battle day before our first hit): full plan — every attacker vs every base at 0★,
 *   solved as a 1:1 assignment maximizing expected stars.
 * - Battle day: live re-plan — only our members with an attack left; bases start from the best stars
 *   our earlier attacks got; value = expected NEW stars. When more attackers remain than open bases, the first slots
 *   are solved 1:1 (every open base covered), then the leftover attackers get backup (cleanup) slots, one depth at a
 *   time, valued as the expected gain on top of the earlier slots' outcome distribution, E[max(0, S2 − max(best, S1))].
 *   A few refinement passes may then improve the joint assignment; a candidate is only kept when it plans every
 *   attacker and covers every open base.
 *
 * Reservations, waves and sequence. In Champion CWL cleanups essentially never happen, so a war is a one-shot
 * 15→15 assignment, and late attackers inherit leftovers while 3★ rates by attack sequence are flat — waiting
 * isn't the problem, the assignment is. So every row says how irreplaceable its attacker is there, which bases
 * are held for whom, and when to go:
 * - premium = the attacker's P(3★) on the assigned base − the best P(3★) among the OTHER remaining attackers there.
 * - reserved (first slots only): a top hitter (rating xTriple ≥ TOP_HITTER_XTRIPLE) on a same-or-higher-TH base, or
 *   any row with premium ≥ RESERVE_PREMIUM. Nobody else takes the base until WarPlan.releaseAt (war end − 2h;
 *   remind the anchor at end − 4h, when their note turns to "hit now").
 * - backup: one named attacker per reserved base who HOLDS their own hit until releaseAt (their own row moves to the
 *   end of wave 3 with a "hold" note and `backupFor`) — with one attack each, a backup who has already hit can't take
 *   over. Backup = the non-reserved attacker with the highest P(3★) there, preferring one whose own hit can wait
 *   (already a backup slot, else not a wave-1 freebie), distinct across reserved bases while possible.
 * - wave 1: reserved anchors (hardest base first), then support hitters on lower-TH "freebie" bases (TH below our
 *   remaining attackers' main TH) — early, so no top hitter ends up on them; wave 2: everyone else on same-TH
 *   bases, hardest first; wave 3: cleanups of partly starred bases, backup slots, top hitters left on freebies
 *   (only when nothing harder was worth more) and the holding backups. `sequence` follows the waves.
 * - Once reservations have lapsed (battle day, now ≥ releaseAt) the plan makes the same re-deal /cwl plan makes on a
 *   plan from before the release, so the dashboard and the bot show the same rows: each reserved base still open goes
 *   to its named backup NOW ("Take #X now", wave 1, first), and the anchor who hasn't hit takes the backup's own slot
 *   ("if you still attack, take #Y instead", last); a base whose backup isn't free stays with its anchor, open to anyone
 *   free. It is a swap — nobody is planned twice, everyone else keeps their base. No reservations.
 *
 * "Hardest" = lowest P(3★) for an average attacker from our lineup (baseDifficulty), ranked over the WHOLE enemy
 * lineup (PlanRow.hardness / avgPTriple) — a live re-plan's open bases are not "top bases" just because they're left.
 *
 * Medal tie-break (opts.starsThisSeason): a support hitter (not a top hitter) short of FULL_MEDAL_STARS (8★ = full
 * league medals) gets a tiny additive bonus, MEDAL_TIE_BONUS = 0.02 expected stars, in the value matrix — ONLY on the
 * first slot of freebie columns — so near-ties (within 0.02 expected stars) on freebies go to players who still need
 * stars. It never costs more than MEDAL_MAX_COST = 0.05 expected stars versus the plan without it: if the bonus plan
 * falls short by more, the bonus is scaled to 0.05 / k (k = bonus cells that can stack, which bounds the loss of
 * an exact 1:1 solve), and if that still falls short (multi-slot heuristic) the plain plan is kept.
 * Expected stars, pTriple and premium are always the model's values — the bonus only breaks ties.
 */
import { DEFAULT_THRESHOLDS } from '../analytics/thresholds';
import type { PlanRow, PlayerRating, RatingModel, StarDist, WarPlan } from '../analytics/types';
import { isolateName } from '../text';
import { toMs } from '../time';
import type { Tag, War, WarMember } from '../types';
import { solveAssignment } from './hungarian';
import { FULL_MEDAL_STARS } from './lineup';
import {
  baseDifficulty,
  expectedGainOver,
  expectedNewStars,
  formatPct,
  formatStars,
  formatUtcTime,
  joinNames,
  lineupSize,
  matchupFor,
  maxStarsDist,
  ordinal,
  progressOf,
  warStateFor,
} from './state';

export interface BuildWarPlanOptions {
  /** ISO timestamp stamped on the plan (default: now). Also decides whether reservations have lapsed. */
  generatedAt?: string;
  /** Season index passed to the model (default: the model's latest season). */
  seasonIndex?: number;
  /** Assignment refinement passes when bases get backup slots (default 3). */
  maxPasses?: number;
  /**
   * New stars per player this season (PlayerSummary.starsThisSeason). Enables the medal tie-break on freebie bases
   * (see MEDAL_TIE_BONUS); players missing from the record count as 0★.
   */
  starsThisSeason?: Record<Tag, number>;
  /** Rating xTriple at/above which an attacker counts as a top hitter (default TOP_HITTER_XTRIPLE). */
  topHitterXTriple?: number;
}

/** P(3★) below which an assignment gets a "low odds" warning. */
export const LOW_P_TRIPLE = 0.5;
/** Rating xTriple at/above which an attacker is a top hitter (anchor): their same-or-higher-TH base is reserved. */
export const TOP_HITTER_XTRIPLE = 0.8;
/** Skill premium (P(3★) over the best alternative attacker on the base) from which any first slot is reserved. */
export const RESERVE_PREMIUM = 0.08;
/** Reservations lapse this long before the war ends; the named backups then take reserved bases still open. */
export const RELEASE_BEFORE_END_MS = 2 * 3_600_000;
/** Anchors who haven't hit yet get a reminder this long before the war ends. */
export const REMIND_BEFORE_END_MS = 4 * 3_600_000;
/** Medal tie-break: value bonus (expected stars) for a support hitter short of 8★ on the first slot of a freebie. */
export const MEDAL_TIE_BONUS = 0.02;
/** The medal tie-break never lowers the plan's expected stars by more than this (vs the plan without it). */
export const MEDAL_MAX_COST = 0.05;
/** "Top base" note: a base among this many hardest of the WHOLE enemy lineup. */
const TOP_BASES = 3;
/** Among equal values, stronger attackers take harder bases. Far below any meaningful value difference. */
const TIE_EPS = 1e-7;

interface PlanAttacker {
  member: WarMember;
  rating: PlayerRating;
  /** 0 = strongest remaining attacker (xTripleTop, then lineup rank). */
  strengthOrder: number;
}

interface PlanBase {
  member: WarMember;
  /** Best stars our side already has on it. */
  stars: number;
  attempts: number;
  /** Lineup-average P(3★) without attacker skill; lower = harder. */
  difficulty: number;
  /** 0 = hardest open base (difficulty, then rank). */
  hardnessOrder: number;
  /** 0 = hardest base of the whole enemy lineup (tripled ones included). */
  lineupHardness: number;
}

/** Attacker indices per base (index into PlanBase[]), slot 1 first. */
type Occupancy = number[][];

/** Extra solver value for attacker `a` holding the FIRST slot of base `b` (tie-breaks only, never reported). */
type FirstSlotBonus = (a: number, b: number) => number;

/** Expected-value oracle for one plan: distributions are predicted once and cached. */
class SlotValues {
  private constructor(
    readonly attackers: PlanAttacker[],
    readonly bases: PlanBase[],
    private readonly first: StarDist[][],
    private readonly cleanup: StarDist[][],
  ) {}

  static create(attackers: PlanAttacker[], bases: PlanBase[], model: RatingModel, teamSize: number, seasonIndex?: number): SlotValues {
    const first = attackers.map((a) => bases.map((b) => model.predict(matchupFor(a.member, b.member, teamSize, b.attempts, seasonIndex))));
    // A hit after one of our earlier slots is a cleanup even on an untouched base.
    const cleanup = attackers.map((a, i) =>
      bases.map((b, j) => (b.attempts > 0 ? first[i]![j]! : model.predict(matchupFor(a.member, b.member, teamSize, 1, seasonIndex)))),
    );
    return new SlotValues(attackers, bases, first, cleanup);
  }

  /** Outcome distribution of attacker `a` on base `b` when hitting at slot position `pos` (0 = first). */
  dist(a: number, b: number, pos: number): StarDist {
    return pos === 0 ? this.first[a]![b]! : this.cleanup[a]![b]!;
  }

  /** Expected new stars if `a` hits `b` right now (first remaining slot). */
  firstGain(a: number, b: number): number {
    return expectedNewStars(this.first[a]![b]!, this.bases[b]!.stars);
  }

  /** Expected stars `a` adds on `b` after the attackers in `before` (in order) have hit it. */
  gainAfter(a: number, b: number, before: readonly number[]): number {
    if (before.length === 0) return this.firstGain(a, b);
    const prior = maxStarsDist(
      this.bases[b]!.stars,
      before.map((x, pos) => this.dist(x, b, pos)),
    );
    return expectedGainOver(this.cleanup[a]![b]!, prior);
  }

  /** Total expected new stars of an occupancy (exact under independent outcomes). */
  objective(occ: Occupancy): number {
    let total = 0;
    occ.forEach((list, b) => list.forEach((a, pos) => (total += this.gainAfter(a, b, list.slice(0, pos)))));
    return total;
  }

  /** Remaining attacker with the most expected new stars on base `b` right now (ties → higher P(3★)); -1 if none. */
  bestAttackerFor(b: number): number {
    let best = -1;
    for (let a = 0; a < this.attackers.length; a++) {
      if (best < 0) {
        best = a;
        continue;
      }
      const diff = this.firstGain(a, b) - this.firstGain(best, b);
      if (diff > 1e-12 || (Math.abs(diff) <= 1e-12 && this.first[a]![b]![3] > this.first[best]![b]![3])) best = a;
    }
    return best;
  }

  /** Order each base's attackers so the best first attempt goes first (frees backups most often). */
  canonical(occ: Occupancy): Occupancy {
    return occ.map((list, b) =>
      [...list].sort(
        (x, y) =>
          this.firstGain(y, b) - this.firstGain(x, b) ||
          this.first[y]![b]![3] - this.first[x]![b]![3] ||
          this.attackers[x]!.strengthOrder - this.attackers[y]!.strengthOrder,
      ),
    );
  }
}

/**
 * Give the attackers in `pool` slots on top of `occ`, one depth at a time: each round is a 1:1 solve of the attackers
 * still unplaced × the bases, valued as the gain over the holders already placed there (uncovered bases first: their
 * first slot is worth far more than any backup slot).
 */
function fillSlots(values: SlotValues, occ: Occupancy, pool: number[], extra: (a: number, b: number, depth: number) => number): Occupancy {
  const out = occ.map((list) => [...list]);
  let left = [...pool];
  while (left.length) {
    const matrix = left.map((a) => out.map((list, b) => values.gainAfter(a, b, list) + extra(a, b, list.length)));
    const { assignment } = solveAssignment(matrix);
    const placed = new Set<number>();
    assignment.forEach((b, i) => {
      if (b >= 0) {
        out[b]!.push(left[i]!);
        placed.add(left[i]!);
      }
    });
    if (!placed.size) break;
    left = left.filter((a) => !placed.has(a));
  }
  return values.canonical(out);
}

/** Every attacker in `pool` planned, and every base covered when there are at least as many attackers as bases. */
function complete(occ: Occupancy, pool: number): boolean {
  const planned = occ.reduce((s, list) => s + list.length, 0);
  return planned === pool && (pool < occ.length || occ.every((list) => list.length > 0));
}

/**
 * Assign attackers to base slots. With `slots` = 1 this is a plain 1:1 Hungarian; with more slots, the first slots are
 * solved 1:1 (covering every base), the leftovers fill backup slots depth by depth (fillSlots), and up to `maxPasses`
 * joint re-solves may improve it — slot-k columns valued as the gain over the current holders of the earlier slots,
 * forbidden when fewer than k other holders are there — keeping the best complete plan by solver score
 * (objective + first-slot bonuses).
 */
function assignSlots(values: SlotValues, slots: number, maxPasses: number, bonus?: FirstSlotBonus): Occupancy {
  const { attackers, bases } = values;
  const nB = bases.length;
  const tie = (a: number, b: number) => -TIE_EPS * Math.abs(attackers[a]!.strengthOrder - bases[b]!.hardnessOrder);
  const firstExtra = (a: number, b: number) => tie(a, b) + (bonus ? bonus(a, b) : 0);
  const score = (occ: Occupancy) =>
    values.objective(occ) + (bonus ? occ.reduce((s, list, b) => s + (list.length ? bonus(list[0]!, b) : 0), 0) : 0);
  const group = (assignment: number[]): Occupancy => {
    const bySlot: { a: number; slot: number }[][] = bases.map(() => []);
    assignment.forEach((col, a) => {
      if (col >= 0) bySlot[col % nB]!.push({ a, slot: Math.floor(col / nB) });
    });
    return bySlot.map((list) => list.sort((x, y) => x.slot - y.slot).map((x) => x.a));
  };

  const firstOnly = attackers.map((_, a) => bases.map((__, b) => values.firstGain(a, b) + firstExtra(a, b)));
  let occ = values.canonical(group(solveAssignment(firstOnly).assignment));
  if (slots <= 1) return occ;

  // Leftover attackers (more attackers than bases): backup slots conditioned on the holders already placed.
  const placed = new Set(occ.flat());
  occ = fillSlots(
    values,
    occ,
    attackers.map((_, a) => a).filter((a) => !placed.has(a)),
    (a, b, depth) => (depth === 0 ? firstExtra(a, b) : tie(a, b)),
  );

  let best = occ;
  let bestValue = score(occ);
  for (let pass = 0; pass < maxPasses; pass++) {
    const current = occ;
    const matrix = attackers.map((_, a) => {
      const row: number[] = [];
      for (let k = 0; k < slots; k++) {
        for (let b = 0; b < nB; b++) {
          const before = current[b]!.filter((x) => x !== a);
          // Slot k needs k holders before it: otherwise the value would count a first hit twice.
          row.push(k > before.length ? Number.NEGATIVE_INFINITY : values.gainAfter(a, b, before.slice(0, k)) + (k === 0 ? firstExtra(a, b) : tie(a, b)));
        }
      }
      return row;
    });
    occ = values.canonical(group(solveAssignment(matrix).assignment));
    const value = score(occ);
    if (complete(occ, attackers.length) && value > bestValue + 1e-12) {
      best = occ;
      bestValue = value;
    }
    if (sameOccupancy(occ, current)) break;
  }
  return best;
}

function sameOccupancy(a: Occupancy, b: Occupancy): boolean {
  return a.length === b.length && a.every((list, i) => list.length === b[i]!.length && list.every((x, j) => x === b[i]![j]));
}

/** Most common TH among the attackers (ties → higher TH). */
function mainTH(members: readonly WarMember[]): number {
  const counts = new Map<number, number>();
  for (const m of members) counts.set(m.th, (counts.get(m.th) ?? 0) + 1);
  let th = 0;
  let max = 0;
  for (const [t, c] of counts) if (c > max || (c === max && t > th)) [th, max] = [t, c];
  return th;
}

/** Who is a top hitter and which bases are freebies, for one plan. */
interface Roles {
  /** Per base index: TH below the remaining attackers' main TH. */
  freebie: boolean[];
  /** Per attacker index. */
  top: boolean[];
}

/**
 * Medal tie-break cells: support hitters short of FULL_MEDAL_STARS on freebie columns. `k` = how many such cells
 * one assignment can hold (bounds the bonus's cost). Undefined when the tie-break can't apply.
 */
function medalCells(
  attackers: PlanAttacker[],
  roles: Roles,
  stars: Record<Tag, number> | undefined,
): { cell: (a: number, b: number) => boolean; k: number } | undefined {
  if (!stars) return undefined;
  const short = attackers.map((x, a) => !roles.top[a] && (stars[x.member.tag] ?? 0) < FULL_MEDAL_STARS);
  const k = Math.min(roles.freebie.filter(Boolean).length, short.filter(Boolean).length);
  if (k === 0) return undefined;
  return { cell: (a, b) => short[a]! && roles.freebie[b]!, k };
}

/** Solve the assignment, with the medal tie-break when it costs at most MEDAL_MAX_COST expected stars. */
function chooseOccupancy(
  values: SlotValues,
  slots: number,
  maxPasses: number,
  medal: ReturnType<typeof medalCells>,
): Occupancy {
  const plain = assignSlots(values, slots, maxPasses);
  if (!medal) return plain;
  const plainValue = values.objective(plain);
  const tries = [MEDAL_TIE_BONUS];
  if (MEDAL_MAX_COST / medal.k < MEDAL_TIE_BONUS) tries.push(MEDAL_MAX_COST / medal.k);
  for (const bonus of tries) {
    const occ = assignSlots(values, slots, maxPasses, (a, b) => (medal.cell(a, b) ? bonus : 0));
    if (plainValue - values.objective(occ) <= MEDAL_MAX_COST + 1e-9) return occ;
  }
  return plain;
}

/**
 * After the release time: the same re-deal /cwl plan does on a plan made before it, so a plan made after the release
 * shows the same rows. In sequence order (hardest reserved base first), the named backup of each reserved base takes it
 * NOW and the anchor who hasn't hit takes the backup's own slot ("if you still attack") — a swap, so nobody is planned
 * twice and everyone else keeps their base. A reserved base whose backup isn't free (none named, an anchor themselves,
 * or already taking another base) stays with its anchor. Returns the new occupancy and, per base, who it was held for.
 */
function redealOccupancy(occ: Occupancy, planned: readonly PlannedSlot[]): { occ: Occupancy; heldFor: Map<number, number> } {
  const out = occ.map((list) => [...list]);
  const reserved = planned.filter((s) => s.reserved);
  const anchors = new Set(reserved.map((s) => s.a));
  const heldFor = new Map(reserved.map((s) => [s.b, s.a]));
  const taken = new Set<number>();
  for (const s of reserved) {
    const backup = s.backup;
    if (backup === undefined || anchors.has(backup) || taken.has(backup)) continue;
    const b = out.findIndex((list) => list.includes(backup));
    if (b < 0) continue;
    const pos = out[b]!.indexOf(backup);
    out[s.b]![s.pos] = backup;
    out[b]![pos] = s.a;
    taken.add(backup);
  }
  return { occ: out, heldFor };
}

interface PlannedSlot {
  a: number;
  b: number;
  pos: number;
  gain: number;
  dist: StarDist;
  /** P(3★) here minus the best other remaining attacker's P(3★) here (undefined when nobody else remains). */
  premium?: number;
  reserved: boolean;
  wave: 1 | 2 | 3;
  /** Reserved anchor on a non-freebie base (goes first in wave 1). */
  anchor: boolean;
  /** Attacker index of the named backup (reserved rows). */
  backup?: number;
  /** This attacker holds their hit as the backup of the reserved slot on base `holdFor` (base index). */
  holdFor?: number;
  /** Lapsed plan: this slot's base was reserved for attacker index `takesOverFrom`. */
  takesOverFrom?: number;
  /** Lapsed plan: this attacker's reservation (on base index `lapsedFrom`) lapsed. */
  lapsedFrom?: number;
}

/** Premium, reservation, wave and backup for every planned slot; returns them in sequence order. */
function annotate(values: SlotValues, occ: Occupancy, roles: Roles, opts: { reserve: boolean } = { reserve: true }): PlannedSlot[] {
  const { attackers, bases } = values;
  const planned: PlannedSlot[] = [];
  occ.forEach((list, b) =>
    list.forEach((a, pos) => {
      const dist = values.dist(a, b, pos);
      let bestOther = -1;
      for (let x = 0; x < attackers.length; x++) if (x !== a) bestOther = Math.max(bestOther, values.dist(x, b, pos)[3]);
      const premium = bestOther >= 0 ? dist[3] - bestOther : undefined;
      const base = bases[b]!;
      const attacker = attackers[a]!.member;
      const reserved =
        opts.reserve &&
        pos === 0 &&
        ((roles.top[a]! && base.member.th >= attacker.th) || (premium !== undefined && premium >= RESERVE_PREMIUM));
      const wave: PlannedSlot['wave'] =
        pos > 0 ? 3 : reserved ? 1 : base.stars > 0 ? 3 : roles.freebie[b] ? (roles.top[a] ? 3 : 1) : 2;
      const slot: PlannedSlot = { a, b, pos, gain: values.gainAfter(a, b, list.slice(0, pos)), dist, reserved, wave, anchor: reserved && !roles.freebie[b] };
      if (premium !== undefined) slot.premium = premium;
      planned.push(slot);
    }),
  );
  const order = () =>
    planned.sort(
      (x, y) =>
        x.wave - y.wave ||
        Number(x.holdFor !== undefined) - Number(y.holdFor !== undefined) ||
        Number(y.anchor) - Number(x.anchor) ||
        x.pos - y.pos ||
        bases[x.b]!.hardnessOrder - bases[y.b]!.hardnessOrder,
    );
  order();

  // Backups: in sequence order (hardest reserved base first), the best non-reserved alternative not yet named —
  // preferring one whose own hit can wait (only backup slots, else not a wave-1 freebie row).
  const reservedBy = new Set(planned.filter((s) => s.reserved).map((s) => s.a));
  const ownRows = new Map<number, PlannedSlot[]>();
  for (const s of planned) ownRows.set(s.a, [...(ownRows.get(s.a) ?? []), s]);
  const canWait = (x: number) => (ownRows.get(x) ?? []).every((s) => s.pos > 0) ? 0 : (ownRows.get(x) ?? []).some((s) => s.pos === 0 && s.wave === 1) ? 2 : 1;
  const named = new Set<number>();
  for (const s of planned) {
    if (!s.reserved) continue;
    const p3 = (x: number) => values.dist(x, s.b, 0)[3];
    const pick = (pool: number[]) =>
      pool.reduce(
        (best, x) =>
          best < 0 ||
          canWait(x) < canWait(best) ||
          (canWait(x) === canWait(best) &&
            (p3(x) > p3(best) + 1e-12 || (Math.abs(p3(x) - p3(best)) <= 1e-12 && attackers[x]!.strengthOrder < attackers[best]!.strengthOrder)))
            ? x
            : best,
        -1,
      );
    const others = attackers.map((_, x) => x).filter((x) => x !== s.a);
    const free = others.filter((x) => !reservedBy.has(x));
    let backup = pick(free.filter((x) => !named.has(x)));
    if (backup < 0) backup = pick(free);
    if (backup < 0) backup = pick(others);
    if (backup >= 0) {
      s.backup = backup;
      // The first backup role a player gets is the one they hold for (one attack: they can only cover one base).
      if (!named.has(backup) && !reservedBy.has(backup)) {
        for (const own of ownRows.get(backup) ?? []) {
          own.holdFor = s.b;
          own.wave = 3;
        }
      }
      named.add(backup);
    }
  }
  order();
  return planned;
}

/**
 * Re-annotate a re-dealt plan (no reservations): who takes over which formerly reserved base (wave 1, first), and the
 * anchors' rows last — except an anchor still on their own base (no backup was free for it): wave 1, hit it now.
 */
function annotateLapsed(values: SlotValues, occ: Occupancy, roles: Roles, heldFor: ReadonlyMap<number, number>): PlannedSlot[] {
  const { bases } = values;
  const anchorBase = new Map([...heldFor].map(([b, a]) => [a, b]));
  const planned = annotate(values, occ, roles, { reserve: false });
  for (const s of planned) {
    const lapsed = anchorBase.get(s.a);
    if (lapsed !== undefined) {
      s.lapsedFrom = lapsed;
      s.wave = lapsed === s.b && s.pos === 0 ? 1 : 3;
      continue;
    }
    const from = heldFor.get(s.b);
    if (s.pos === 0 && from !== undefined) {
      s.takesOverFrom = from;
      s.wave = 1;
    }
  }
  planned.sort(
    (x, y) =>
      Number(y.takesOverFrom !== undefined) - Number(x.takesOverFrom !== undefined) ||
      x.wave - y.wave ||
      Number(x.lapsedFrom !== undefined) - Number(y.lapsedFrom !== undefined) ||
      x.pos - y.pos ||
      bases[x.b]!.hardnessOrder - bases[y.b]!.hardnessOrder,
  );
  return planned;
}

/** Reservation timing for a war: release (end − 2h), reminder (end − 4h), and where `now` stands. */
interface Release {
  releaseAt?: string;
  remindAt?: string;
  lapsed: boolean;
  /** Battle day and past the reminder time (end − 4h): anchors should hit now. */
  remind: boolean;
}

function releaseFor(war: War, ended: boolean, now: string): Release {
  const end = toMs(war.endTime);
  if (ended || !Number.isFinite(end)) return { lapsed: false, remind: false };
  const releaseAt = new Date(end - RELEASE_BEFORE_END_MS).toISOString();
  const t = toMs(now);
  const inWar = war.state === 'inWar' && Number.isFinite(t);
  return {
    releaseAt,
    remindAt: new Date(end - REMIND_BEFORE_END_MS).toISOString(),
    lapsed: inWar && t >= end - RELEASE_BEFORE_END_MS,
    remind: inWar && t >= end - REMIND_BEFORE_END_MS,
  };
}

function rowNote(
  slot: PlannedSlot,
  attackers: PlanAttacker[],
  bases: PlanBase[],
  occ: Occupancy,
  roles: Roles,
  release: Release,
): string | undefined {
  const base = bases[slot.b]!;
  const rank = base.member.rank;
  const until = release.releaseAt ? formatUtcTime(release.releaseAt) : '';
  const nameOf = (a: number) => isolateName(attackers[a]!.member.name);
  if (slot.takesOverFrom !== undefined) {
    return `Take #${rank} now — it was held for ${nameOf(slot.takesOverFrom)}${until ? ` until ${until}` : ''}`;
  }
  if (slot.lapsedFrom !== undefined) {
    const lapsed = `Your hold on #${bases[slot.lapsedFrom]!.member.rank} lapsed${until ? ` at ${until}` : ''}`;
    if (slot.lapsedFrom === slot.b && slot.pos === 0) return `${lapsed} — no backup is free for it: hit it now (anyone free may take it)`;
    const taker = occ[slot.lapsedFrom]![0];
    const takes = taker !== undefined && taker !== slot.a ? ` — ${nameOf(taker)} takes it now;` : ' —';
    if (slot.pos > 0) {
      return `${lapsed}${takes} if you still attack, back up #${rank} (only if it is still below 3★ after ${nameOf(occ[slot.b]![0]!)})`;
    }
    return `${lapsed}${takes} if you still attack, take #${rank} instead`;
  }
  if (slot.holdFor !== undefined) {
    const held = bases[slot.holdFor]!.member.rank;
    const anchorSlot = occ[slot.holdFor]![0];
    const anchor = anchorSlot !== undefined ? ` (${nameOf(anchorSlot)})` : '';
    const when = until ? `until ${until}` : 'until 2h before the end';
    return `Backup for #${held}${anchor}: hold your hit ${when} — if #${held} is still open then, take it; otherwise hit #${rank}`;
  }
  if (slot.pos > 0) {
    return `Backup: only if #${rank} is still below 3★ after ${nameOf(occ[slot.b]![0]!)}`;
  }
  if (slot.reserved) {
    const holdText = until ? ` until ${until}` : '';
    const backup = slot.backup !== undefined ? ` · backup: ${nameOf(slot.backup)}` : '';
    const what = base.stars > 0 ? ` — #${rank} is at ${base.stars}★, go for the triple` : release.remind ? ' — hit now' : ' — hit early';
    return `Reserved for you${holdText}${backup}${what}`;
  }
  if (base.stars > 0) return `Cleanup: #${rank} is at ${base.stars}★ — go for the triple`;
  // A reach-up the plan asks for is not an overreach (the overreach flags skip planned picks too) — say so.
  const attacker = attackers[slot.a]!.member;
  const reachUp = attacker.rank - rank >= DEFAULT_THRESHOLDS.overreach || base.member.th > attacker.th;
  if (reachUp && slot.dist[3] < DEFAULT_THRESHOLDS.overreachMaxPTriple) {
    return `Planned reach (3★ odds ${formatPct(slot.dist[3])}) — the plan needs you here, not an overreach${slot.dist[3] < LOW_P_TRIPLE ? '; a safe 2★ still counts' : ''}`;
  }
  if (slot.dist[3] < LOW_P_TRIPLE) return `Tough draw (3★ odds ${formatPct(slot.dist[3])}) — a safe 2★ still counts`;
  if (roles.freebie[slot.b]) {
    return slot.wave === 1
      ? `TH${base.member.th} freebie — ${release.remind ? 'hit it now' : 'hit early'} so no top hitter ends up on it`
      : `TH${base.member.th} base — only once the harder bases are taken`;
  }
  if (base.lineupHardness < TOP_BASES) return 'Top base — go at the start of wave 2';
  return undefined;
}

/**
 * Build the war plan for our side of `war` (our clan may be sides[0] or sides[1]).
 * @throws Error when `ourTag` is not in the war.
 */
export function buildWarPlan(war: War, ourTag: Tag, model: RatingModel, opts: BuildWarPlanOptions = {}): WarPlan {
  const state = warStateFor(war, ourTag);
  const { us, them } = state;
  const size = lineupSize(war, us, them);
  const apm = war.attacksPerMember || 1;
  const ended = war.state === 'warEnded';
  const used = (m: WarMember) => state.attacksUsed.get(m.tag) ?? 0;
  const generatedAt = opts.generatedAt ?? new Date().toISOString();

  const remaining = ended ? [] : us.members.filter((m) => used(m) < apm);
  const attacksLeft = ended ? 0 : us.members.reduce((s, m) => s + Math.max(0, apm - used(m)), 0);
  const theirAttacksLeft = ended ? 0 : them.members.reduce((s, m) => s + Math.max(0, apm - m.attacks.length), 0);
  const live = war.state === 'inWar' || state.attacked.size > 0;
  const currentStars = Math.max(us.stars, state.starsSoFar);

  const attackers: PlanAttacker[] = remaining
    .map((member) => ({ member, rating: model.rating(member.tag, member.th), strengthOrder: 0 }))
    .sort((x, y) => y.rating.xTripleTop - x.rating.xTripleTop || x.member.rank - y.member.rank)
    .map((a, i) => ({ ...a, strengthOrder: i }));

  // Difficulty of every enemy base (tripled ones too): "hardest" is ranked over the whole lineup.
  const difficulty = new Map(them.members.map((m) => [m.tag, baseDifficulty(model, us.members, m, size, opts.seasonIndex)]));
  const lineupRank = new Map(
    [...them.members]
      .sort((x, y) => difficulty.get(x.tag)! - difficulty.get(y.tag)! || x.rank - y.rank)
      .map((m, i) => [m.tag, i]),
  );
  const bases: PlanBase[] = them.members
    .map((member) => ({ member, progress: progressOf(state, member.tag) }))
    .filter(({ progress }) => progress.stars < 3)
    .map(({ member, progress }) => ({
      member,
      stars: progress.stars,
      attempts: progress.attempts,
      difficulty: difficulty.get(member.tag)!,
      hardnessOrder: 0,
      lineupHardness: lineupRank.get(member.tag)!,
    }))
    .sort((x, y) => x.difficulty - y.difficulty || x.member.rank - y.member.rank)
    .map((b, i) => ({ ...b, hardnessOrder: i }));

  const topCut = opts.topHitterXTriple ?? TOP_HITTER_XTRIPLE;
  const th = mainTH(attackers.map((a) => a.member));
  const roles: Roles = {
    freebie: bases.map((b) => b.member.th < th),
    top: attackers.map((a) => a.rating.xTriple >= topCut),
  };

  const values = SlotValues.create(attackers, bases, model, size, opts.seasonIndex);
  const slots = attackers.length > bases.length && bases.length > 0 ? Math.ceil(attackers.length / bases.length) : 1;
  const maxPasses = opts.maxPasses ?? 3;
  let occ: Occupancy =
    attackers.length && bases.length
      ? chooseOccupancy(values, slots, maxPasses, medalCells(attackers, roles, opts.starsThisSeason))
      : bases.map(() => []);
  const release = releaseFor(war, ended, generatedAt);
  let planned = annotate(values, occ, roles);
  // Past the release time the reservations are over: the named backups take the held bases now (the bot's re-deal).
  if (release.lapsed && planned.some((s) => s.reserved)) {
    const redealt = redealOccupancy(occ, planned);
    occ = redealt.occ;
    planned = annotateLapsed(values, occ, roles, redealt.heldFor);
  }

  const rows: PlanRow[] = planned.map((slot, i) => {
    const attacker = attackers[slot.a]!.member;
    const base = bases[slot.b]!;
    const row: PlanRow = {
      attackerTag: attacker.tag,
      attackerName: attacker.name,
      attackerRank: attacker.rank,
      attackerTH: attacker.th,
      defenderTag: base.member.tag,
      defenderName: base.member.name,
      defenderRank: base.member.rank,
      defenderTH: base.member.th,
      currentStars: base.stars,
      pTriple: slot.dist[3],
      expectedNewStars: slot.gain,
      sequence: i + 1,
      slot: slot.pos + 1,
      wave: slot.wave,
      reserved: slot.reserved,
      hardness: base.lineupHardness + 1,
      avgPTriple: base.difficulty,
    };
    if (slot.premium !== undefined) row.premium = slot.premium;
    if (slot.backup !== undefined) {
      row.backupTag = attackers[slot.backup]!.member.tag;
      row.backupName = attackers[slot.backup]!.member.name;
    }
    if (slot.holdFor !== undefined) {
      const anchor = occ[slot.holdFor]![0];
      const held = bases[slot.holdFor]!.member;
      if (anchor !== undefined) {
        row.backupFor = { defenderTag: held.tag, defenderRank: held.rank, attackerTag: attackers[anchor]!.member.tag, attackerName: attackers[anchor]!.member.name };
      }
    }
    if (slot.takesOverFrom !== undefined) {
      const from = attackers[slot.takesOverFrom]!.member;
      row.takesOverFrom = { attackerTag: from.tag, attackerName: from.name };
    }
    const note = rowNote(slot, attackers, bases, occ, roles, release);
    if (note) row.note = note;
    return row;
  });

  const expectedGain = planned.reduce((s, x) => s + x.gain, 0);
  const expectedFinalStars = currentStars + expectedGain;

  const openBases: WarPlan['openBases'] = [...bases]
    .sort((x, y) => x.member.rank - y.member.rank)
    .map((base) => {
      const b = bases.indexOf(base);
      const entry: WarPlan['openBases'][number] = {
        defenderTag: base.member.tag,
        name: base.member.name,
        rank: base.member.rank,
        th: base.member.th,
        currentStars: base.stars,
      };
      const a = values.bestAttackerFor(b);
      if (a >= 0) {
        entry.bestAttacker = attackers[a]!.member.name;
        entry.bestAttackerTag = attackers[a]!.member.tag;
        entry.bestPTriple = values.dist(a, b, 0)[3];
      }
      return entry;
    });

  const notes = planNotes({
    ended,
    live,
    rows,
    planned,
    attackers,
    bases,
    roles,
    release,
    currentStars,
    theirStars: them.stars,
    attacksLeft,
    theirAttacksLeft,
    expectedFinalStars,
    teamSize: them.members.length,
  });

  const plan: WarPlan = {
    warTag: war.warTag,
    season: war.season,
    round: war.round,
    state: war.state,
    opponent: { tag: them.tag, name: them.name },
    generatedAt,
    ourStars: us.stars,
    theirStars: them.stars,
    attacksLeft,
    theirAttacksLeft,
    expectedFinalStars,
    rows,
    openBases,
    notes,
  };
  if (release.releaseAt) plan.releaseAt = release.releaseAt;
  return plan;
}

/** Up to `max` items as "a, b and c", with "+N more" when cut. */
function listSome(items: string[], max: number): string {
  if (items.length <= max) return joinNames(items);
  return `${items.slice(0, max).join(', ')} +${items.length - max} more`;
}

/** "their hardest base, 61% for an average attacker" / "their 4th-hardest base, …". */
function hardestText(row: PlanRow): string {
  if (row.hardness === undefined || row.avgPTriple === undefined) return '';
  const nth = row.hardness === 1 ? 'hardest' : `${ordinal(row.hardness)}-hardest`;
  return `their ${nth} base, ${formatPct(row.avgPTriple)} for an average attacker`;
}

function planNotes(ctx: {
  ended: boolean;
  live: boolean;
  rows: PlanRow[];
  planned: PlannedSlot[];
  attackers: PlanAttacker[];
  bases: PlanBase[];
  roles: Roles;
  release: Release;
  currentStars: number;
  theirStars: number;
  attacksLeft: number;
  theirAttacksLeft: number;
  expectedFinalStars: number;
  teamSize: number;
}): string[] {
  const { rows, planned, attackers, bases, roles, release } = ctx;
  const theirLeft = ctx.theirAttacksLeft > 0 ? `, ${ctx.theirAttacksLeft} attacks left` : '';
  if (ctx.ended) {
    return [
      `War is over: ${ctx.currentStars}★ vs ${ctx.theirStars}★.`,
      'No attacks left to plan.',
      'See /cwl review for the hindsight analysis.',
    ];
  }
  if (attackers.length === 0) {
    return [
      `All our attacks are used: ${ctx.currentStars}★ on the board.`,
      `They have ${ctx.theirStars}★${theirLeft}.`,
      'Nothing left to plan — see /cwl review once the war ends.',
    ];
  }
  if (bases.length === 0) {
    return [
      `All ${ctx.teamSize} bases are already 3★ (${ctx.currentStars}★).`,
      `The remaining ${ctx.attacksLeft} attacks can't add stars.`,
      `They have ${ctx.theirStars}★${theirLeft}.`,
    ];
  }

  const notes: string[] = [];
  notes.push(
    ctx.live
      ? `Live: ${ctx.currentStars}★ now, ${ctx.attacksLeft} attacks left, ${bases.length} bases open — expected finish ≈ ${formatStars(ctx.expectedFinalStars)} (they have ${ctx.theirStars}★${theirLeft})`
      : `Full plan: ${rows.length} attackers on ${bases.length} bases — expected ≈ ${formatStars(ctx.expectedFinalStars)} if everyone follows it`,
  );

  // Reservations with backups (and that the backups hold their own hit), or — once lapsed — who takes over.
  const at = release.releaseAt ? formatUtcTime(release.releaseAt) : '';
  const takeovers = rows.filter((r) => r.takesOverFrom);
  const reserved = rows.filter((r) => r.reserved);
  if (takeovers.length || planned.some((p) => p.lapsedFrom !== undefined)) {
    const list = takeovers.map((r) => `#${r.defenderRank} (held for ${isolateName(r.takesOverFrom!.attackerName)}) → ${isolateName(r.attackerName)}`);
    const stayed = planned
      .filter((p) => p.lapsedFrom === p.b && p.pos === 0)
      .map((p) => `#${bases[p.b]!.member.rank} (${isolateName(attackers[p.a]!.member.name)})`);
    const parts = [
      list.length ? `the named backups take the held bases now — ${listSome(list, 3)}; anchors who still attack take their backup's base` : '',
      stayed.length ? `no backup is free for ${joinNames(stayed)}, so ${stayed.length === 1 ? 'it is' : 'they are'} open to anyone free` : '',
    ].filter(Boolean);
    notes.push(`Reservations lapsed${at ? ` at ${at}` : ''} (2h before the end): ${parts.join('; ')}.`);
  } else if (reserved.length) {
    const list = reserved.map((r) => `#${r.defenderRank} for ${isolateName(r.attackerName)}${r.backupName ? ` (backup ${isolateName(r.backupName)})` : ''}`);
    const hard = reserved[0] ? hardestText(reserved[0]) : '';
    const hold = !at
      ? 'Reserved bases are held until 2h before the end, then the named backup takes them — backups hold their own hit until then'
      : `Reserved bases are held until ${at} (2h before the end), then the named backup takes them — backups hold their own hit until then; remind anchors at ${formatUtcTime(release.remindAt)}`;
    notes.push(`Reserved: ${listSome(list, 4)}${hard ? ` — #${reserved[0]!.defenderRank} is ${hard}` : ''}. ${hold}`);
  }

  // Freebies: who takes them (wave 1), or which top hitter is left on one.
  const freebies = planned.map((p, i) => ({ p, row: rows[i]! })).filter(({ p }) => p.pos === 0 && roles.freebie[p.b]);
  if (freebies.length) {
    const sorted = [...freebies].sort((x, y) => x.row.defenderRank - y.row.defenderRank);
    const ths = [...new Set(sorted.map(({ row }) => row.defenderTH))];
    const label = ths.length === 1 ? `TH${ths[0]} freebies` : 'Lower-TH freebies';
    const who = sorted.map(({ row }) => `#${row.defenderRank} ${isolateName(row.attackerName)}`);
    const tops = sorted
      .filter(({ p }) => roles.top[p.a] && !p.reserved && p.takesOverFrom === undefined && p.lapsedFrom === undefined)
      .map(({ row }) => isolateName(row.attackerName));
    notes.push(
      tops.length
        ? `${label}: ${listSome(who, 5)} — support hitters go in wave 1; ${joinNames(tops)} (top hitter) only in wave 3, once nothing harder is open`
        : `${label}: ${listSome(who, 5)} — wave 1, so no top hitter ends up on them`,
    );
  }

  const waves = new Set(rows.map((r) => r.wave));
  const order = [
    waves.has(1) ? (takeovers.length ? 'wave 1 = take over the lapsed bases now, then freebies' : 'wave 1 = anchors, then freebies') : '',
    waves.has(2) ? 'wave 2 = everyone else, hardest base first' : '',
    waves.has(3) ? 'wave 3 = cleanups and backups' : '',
  ].filter(Boolean);
  notes.push(`Go in waves (${order.join('; ')}). Re-run /cwl plan after any failed hit`);

  const firstSlots = planned.map((p, i) => ({ p, row: rows[i]! })).filter(({ p }) => p.pos === 0);
  const low = firstSlots.filter(({ row }) => row.pTriple < LOW_P_TRIPLE).sort((x, y) => x.row.pTriple - y.row.pTriple);
  if (low.length) {
    const shown = low.slice(0, 2).map(({ row }) => `${isolateName(row.attackerName)} on #${row.defenderRank} (${formatPct(row.pTriple)})`);
    const more = low.length > 2 ? ` (+${low.length - 2} more)` : '';
    notes.push(`Low 3★ odds: ${shown.join(', ')}${more} — play for a safe 2★ if the triple looks off`);
  }

  const backups = planned.map((p, i) => ({ p, row: rows[i]! })).filter(({ p }) => p.pos > 0);
  if (backups.length) {
    const names = backups.slice(0, 4).map(({ row }) => isolateName(row.attackerName));
    const more = backups.length > 4 ? ` +${backups.length - 4} more` : '';
    notes.push(`More attackers than open bases: ${joinNames(names)}${more} wait as backups — hit only if the first try falls short`);
  }
  return notes.slice(0, 6);
}
