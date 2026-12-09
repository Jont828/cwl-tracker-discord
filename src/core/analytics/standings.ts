/**
 * CWL group standings: tally of ENDED wars (+10 stars per war won), live scores of in-progress wars, and a
 * seeded Monte Carlo of the remaining wars for promotion / demotion chances and projected final totals.
 * Promotion / demotion spots come from the league's rule for the season's CWL edition (leagues.ts).
 *
 * Simulation model (per remaining war and clan): war stars ~ Normal(clan's season mean shrunk toward the
 * group mean, pooled within-clan sd), rounded and clipped to [0, 3 * teamSize]; destruction = pooled linear
 * fit on stars + the clan's shrunk offset + noise (only used for tie-breaks). An in-progress war starts from
 * the current score and projects only the attacks still left.
 */
import { missingWars, roundRobinRounds } from '../normalize';
import { normalizeTag } from '../tags';
import { isolateName } from '../text';
import type { Season, Tag, War } from '../types';
import { leagueRule } from './leagues';
import type { StandingRow, Standings } from './types';

/** Bonus stars for winning a CWL war. */
export const WIN_BONUS = 10;
const CWL_ROUNDS = 7;
const DESTRUCTION_EPS = 1e-9;

/** Winner of a war by stars, then destruction %; null = exact tie. Uses the war's current score. */
export function warOutcome(war: War): { winner: 0 | 1 | null } {
  const [a, b] = war.sides;
  if (a.stars !== b.stars) return { winner: a.stars > b.stars ? 0 : 1 };
  if (Math.abs(a.destruction - b.destruction) > DESTRUCTION_EPS) return { winner: a.destruction > b.destruction ? 0 : 1 };
  return { winner: null };
}

export interface StandingsOptions {
  /** Attach the in-progress war's current score to each row (default true). */
  includeLive?: boolean;
  /** Run the Monte Carlo for promotion/demotion chances (default true). */
  simulate?: boolean;
  /** Number of simulated seasons (default 5000). */
  simulations?: number;
  /** PRNG seed (default 42). */
  seed?: number;
  /** Override the league's promotion spots (default from leagueRule(season.league, season.startTime)). */
  promotionSpots?: number;
  /** Override the league's demotion spots (default from leagueRule(season.league, season.startTime)). */
  demotionSpots?: number;
}

/** Seeded 32-bit PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal draw (Box–Muller). */
function normal(rng: () => number): number {
  let u = 0;
  while (u === 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const pairKey = (a: Tag, b: Tag) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// ───────────────────────────── tally ─────────────────────────────

/** One copy per war tag, keeping the most advanced state. */
function uniqueWars(wars: War[]): War[] {
  const rank: Record<War['state'], number> = { unknown: 0, notInWar: 0, preparation: 1, inWar: 2, warEnded: 3 };
  const byTag = new Map<Tag, War>();
  for (const w of wars) {
    const prev = byTag.get(w.warTag);
    if (!prev || rank[w.state] > rank[prev.state]) byTag.set(w.warTag, w);
  }
  return [...byTag.values()].sort((a, b) => a.round - b.round || a.warTag.localeCompare(b.warTag));
}

function emptyRow(tag: Tag, name: string, badgeUrl?: string): StandingRow {
  return {
    clanTag: tag,
    name,
    badgeUrl,
    rank: 0,
    warsPlayed: 0,
    wins: 0,
    losses: 0,
    ties: 0,
    stars: 0,
    bonusStars: 0,
    totalStars: 0,
    destruction: 0,
    remainingWars: 0,
  };
}

/** Rows for every clan in season.clans, plus any clan only seen in wars (fallback when the roster is missing). */
function initialRows(season: Season, wars: War[]): Map<Tag, StandingRow> {
  const rows = new Map<Tag, StandingRow>();
  for (const c of season.clans) if (!rows.has(c.tag)) rows.set(c.tag, emptyRow(c.tag, c.name, c.badgeUrl));
  for (const w of wars) for (const s of w.sides) if (s.tag && !rows.has(s.tag)) rows.set(s.tag, emptyRow(s.tag, s.name, s.badgeUrl));
  return rows;
}

function compareRows(a: StandingRow, b: StandingRow): number {
  return b.totalStars - a.totalStars || b.destruction - a.destruction || a.name.localeCompare(b.name) || a.clanTag.localeCompare(b.clanTag);
}

// ───────────────────────────── simulation ─────────────────────────────

interface SideLive {
  stars: number;
  destruction: number;
  attacksLeft: number;
  attacksTotal: number;
}

interface PendingWar {
  a: number;
  b: number;
  liveA?: SideLive;
  liveB?: SideLive;
}

interface SimModel {
  maxStars: number;
  groupMean: number;
  mean: number[];
  sd: number;
  destIntercept: number;
  destSlope: number;
  destOffset: number[];
  destSd: number;
}

/** Fallbacks from the full stored history (15v15): mean ≈ 0.81 * max stars, sd ≈ 2.3, destruction ≈ 27.2 + 77.2 * star share. */
const FALLBACK = { meanShare: 0.81, sd15: 2.4, destIntercept: 27.2, destSlopeShare: 77.2, destSd: 3.6 };
/** Prior weight (in wars) pulling each clan's mean toward the group mean. */
const SHRINK_WARS = 2;

function fitSimModel(clans: Tag[], ended: War[], teamSize: number): SimModel {
  const maxStars = 3 * teamSize;
  const idx = new Map(clans.map((t, i) => [t, i]));
  const samples: { i: number; s: number; d: number }[] = [];
  for (const w of ended) {
    for (const side of w.sides) {
      const i = idx.get(side.tag);
      if (i !== undefined) samples.push({ i, s: side.stars, d: side.destruction });
    }
  }
  const n = clans.length;
  const sum = new Array<number>(n).fill(0);
  const cnt = new Array<number>(n).fill(0);
  for (const x of samples) {
    sum[x.i]! += x.s;
    cnt[x.i]!++;
  }
  const groupMean = samples.length ? samples.reduce((acc, x) => acc + x.s, 0) / samples.length : FALLBACK.meanShare * maxStars;
  const mean = sum.map((s, i) => (s + SHRINK_WARS * groupMean) / (cnt[i]! + SHRINK_WARS));

  // Pooled within-clan sd of war stars.
  const rawMean = sum.map((s, i) => (cnt[i]! ? s / cnt[i]! : groupMean));
  const clansWithData = cnt.filter((c) => c > 0).length;
  const dof = samples.length - clansWithData;
  const ss = samples.reduce((acc, x) => acc + (x.s - rawMean[x.i]!) ** 2, 0);
  const sd = dof >= 4 ? Math.max(1, Math.sqrt(ss / dof)) : FALLBACK.sd15 * Math.sqrt(teamSize / 15);

  // Destruction ~ intercept + slope * stars (pooled), plus a shrunk per-clan offset.
  let destIntercept = FALLBACK.destIntercept;
  let destSlope = FALLBACK.destSlopeShare / maxStars;
  const mx = samples.reduce((acc, x) => acc + x.s, 0) / (samples.length || 1);
  const my = samples.reduce((acc, x) => acc + x.d, 0) / (samples.length || 1);
  let sxx = 0;
  let sxy = 0;
  for (const x of samples) {
    sxx += (x.s - mx) ** 2;
    sxy += (x.s - mx) * (x.d - my);
  }
  if (samples.length >= 6 && sxx > 0) {
    destSlope = Math.max(0, sxy / sxx);
    destIntercept = my - destSlope * mx;
  }
  const resSum = new Array<number>(n).fill(0);
  for (const x of samples) resSum[x.i]! += x.d - (destIntercept + destSlope * x.s);
  const destOffset = resSum.map((r, i) => r / (cnt[i]! + SHRINK_WARS));
  const rss = samples.reduce((acc, x) => acc + (x.d - (destIntercept + destSlope * x.s + destOffset[x.i]!)) ** 2, 0);
  const destSd = samples.length - 2 >= 4 ? Math.max(0.5, Math.sqrt(rss / (samples.length - 2))) : FALLBACK.destSd;
  return { maxStars, groupMean, mean, sd, destIntercept, destSlope, destOffset, destSd };
}

/** Simulated final (stars, destruction) for one side of a remaining or in-progress war. */
function simulateSide(rng: () => number, m: SimModel, i: number, live?: SideLive): { stars: number; destruction: number } {
  const mean = m.mean[i] ?? m.groupMean;
  const offset = m.destOffset[i] ?? 0;
  if (live && live.attacksLeft <= 0) return { stars: live.stars, destruction: live.destruction };
  const share = live ? live.attacksLeft / Math.max(1, live.attacksTotal) : 1;
  const base = live?.stars ?? 0;
  const ceiling = live ? Math.min(m.maxStars, base + 3 * live.attacksLeft) : m.maxStars;
  const stars = clamp(Math.round(base + mean * share + m.sd * Math.sqrt(share) * normal(rng)), base, ceiling);
  const destruction =
    stars >= m.maxStars
      ? 100
      : clamp(m.destIntercept + m.destSlope * stars + offset + m.destSd * normal(rng), live?.destruction ?? 0, 100);
  return { stars, destruction };
}

function shuffled<T>(items: T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Random selection of unplayed pairs giving every clan exactly need[i] more wars (a valid completion of the
 * round robin); falls back to the largest selection found when the data admits no exact completion.
 */
function completeRoundRobin(candidates: [number, number][], need: number[], rng: () => number, attempts = 16): [number, number][] {
  let best: [number, number][] = [];
  for (let k = 0; k < attempts; k++) {
    const left = [...need];
    const chosen: [number, number][] = [];
    for (const [i, j] of shuffled(candidates, rng)) {
      if (left[i]! > 0 && left[j]! > 0) {
        chosen.push([i, j]);
        left[i]!--;
        left[j]!--;
      }
    }
    if (left.every((x) => x === 0)) return chosen;
    if (chosen.length > best.length) best = chosen;
  }
  return best;
}

interface ScheduleInfo {
  known: PendingWar[];
  /** Unplayed, unscheduled pairs (clan indexes). */
  candidates: [number, number][];
  /** Wars per clan still to be paired from `candidates`. */
  need: number[];
  /** True when the candidates are exactly the remaining schedule (no randomness needed). */
  exact: boolean;
}

function remainingSchedule(rows: StandingRow[], wars: War[], seasonOver: boolean): ScheduleInfo {
  const idx = new Map(rows.map((r, i) => [r.clanTag, i]));
  const known: PendingWar[] = [];
  const used = new Set<string>();
  const knownCount = new Array<number>(rows.length).fill(0);
  for (const w of wars) {
    const [sa, sb] = w.sides;
    used.add(pairKey(sa.tag, sb.tag));
    if (seasonOver || w.state === 'warEnded') continue;
    const a = idx.get(sa.tag);
    const b = idx.get(sb.tag);
    if (a === undefined || b === undefined) continue;
    const total = Math.max(1, w.teamSize || sa.members.length) * (w.attacksPerMember || 1);
    const live = (s: War['sides'][number]): SideLive | undefined =>
      w.state === 'inWar'
        ? { stars: s.stars, destruction: s.destruction, attacksLeft: Math.max(0, total - s.attacksUsed), attacksTotal: total }
        : undefined;
    known.push({ a, b, liveA: live(sa), liveB: live(sb) });
    knownCount[a]!++;
    knownCount[b]!++;
  }
  const need = rows.map((r, i) => Math.max(0, r.remainingWars - knownCount[i]!));
  const candidates: [number, number][] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (need[i]! > 0 && need[j]! > 0 && !used.has(pairKey(rows[i]!.clanTag, rows[j]!.clanTag))) candidates.push([i, j]);
    }
  }
  const degree = new Array<number>(rows.length).fill(0);
  for (const [i, j] of candidates) {
    degree[i]!++;
    degree[j]!++;
  }
  return { known, candidates, need, exact: degree.every((d, i) => d === need[i]) };
}

/** Promotion/demotion probabilities and mean final total stars per row index from simulated final tables. */
function simulateChances(
  rows: StandingRow[],
  wars: War[],
  teamSize: number,
  seasonOver: boolean,
  spots: { promote?: number; demote?: number },
  sims: number,
  seed: number,
): { promotion: number[]; demotion: number[]; projected: number[] } {
  const n = rows.length;
  const rng = mulberry32(seed);
  const ended = wars.filter((w) => w.state === 'warEnded');
  const model = fitSimModel(
    rows.map((r) => r.clanTag),
    ended,
    teamSize,
  );
  const schedule = remainingSchedule(rows, wars, seasonOver);
  const fixed: PendingWar[] = schedule.exact
    ? [...schedule.known, ...schedule.candidates.map(([a, b]) => ({ a, b }))]
    : schedule.known;
  const promote = spots.promote ?? 0;
  const demote = spots.demote ?? 0;
  const promoted = new Array<number>(n).fill(0);
  const demoted = new Array<number>(n).fill(0);
  const total = new Array<number>(n).fill(0);
  const totalSum = new Array<number>(n).fill(0);
  const destruction = new Array<number>(n).fill(0);
  const order = rows.map((_, i) => i);
  for (let s = 0; s < sims; s++) {
    for (let i = 0; i < n; i++) {
      total[i] = rows[i]!.totalStars;
      destruction[i] = rows[i]!.destruction;
    }
    const pending: PendingWar[] = schedule.exact
      ? fixed
      : [...fixed, ...completeRoundRobin(schedule.candidates, schedule.need, rng).map(([a, b]) => ({ a, b }))];
    for (const w of pending) {
      const ra = simulateSide(rng, model, w.a, w.liveA);
      const rb = simulateSide(rng, model, w.b, w.liveB);
      total[w.a]! += ra.stars;
      total[w.b]! += rb.stars;
      destruction[w.a]! += ra.destruction;
      destruction[w.b]! += rb.destruction;
      const diff = ra.stars - rb.stars || ra.destruction - rb.destruction;
      if (diff > 0) total[w.a]! += WIN_BONUS;
      else if (diff < 0) total[w.b]! += WIN_BONUS;
    }
    // Rows are already in current-rank order, so index breaks exact ties deterministically.
    order.sort((x, y) => total[y]! - total[x]! || destruction[y]! - destruction[x]! || x - y);
    for (let r = 0; r < n; r++) {
      const i = order[r]!;
      if (r < promote) promoted[i]!++;
      if (r >= n - demote) demoted[i]!++;
      totalSum[i]! += total[i]!;
    }
  }
  const frac = (c: number) => Math.round((c / sims) * 1e4) / 1e4;
  return {
    promotion: promoted.map(frac),
    demotion: demoted.map(frac),
    projected: totalSum.map((x) => Math.round((x / sims) * 10) / 10),
  };
}

// ───────────────────────────── outlook ─────────────────────────────

/** 1 -> "1st", 2 -> "2nd", 11 -> "11th", 23 -> "23rd". */
export function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  if (n % 10 === 1) return `${n}st`;
  if (n % 10 === 2) return `${n}nd`;
  if (n % 10 === 3) return `${n}rd`;
  return `${n}th`;
}

/** Simulated chance as text; with wars left, 0 and 1 read as "<1%" / ">99%" (not clinched, just never seen). */
function chanceText(p: number): string {
  if (p < 0.005) return '<1%';
  if (p > 0.995) return '>99%';
  return `${Math.round(p * 100)}%`;
}

/** Plain-words likelihood of a simulated chance. */
export function likelihood(p: number): string {
  if (p <= 0.02) return 'very unlikely';
  if (p < 0.15) return 'unlikely';
  if (p < 0.4) return 'possible';
  if (p <= 0.6) return 'a toss-up';
  if (p < 0.85) return 'likely';
  if (p < 0.98) return 'very likely';
  return 'near-certain';
}

/** Most total stars a clan can still add: every remaining war at max stars plus the win bonus. */
export function maxRemainingGain(row: Pick<StandingRow, 'remainingWars'>, teamSize: number): number {
  return row.remainingWars * (3 * teamSize + WIN_BONUS);
}

export type RaceStatus = 'clinched' | 'out_of_reach' | 'open';

/**
 * Mathematical status of one clan's promotion / demotion race from the current table (exact, no simulation):
 *  - promotion 'clinched': fewer than `promote` other clans can still reach our total (ties count as a threat);
 *    'out_of_reach': at least `promote` clans are already above our maximum possible total.
 *  - demotion 'clinched' (relegated): at least n − demote clans are already above our maximum possible total;
 *    'out_of_reach' (safe): at least `demote` clans cannot reach our current total.
 */
export function raceStatus(
  rows: Pick<StandingRow, 'clanTag' | 'totalStars' | 'remainingWars'>[],
  us: Tag,
  teamSize: number,
  spots: { promote?: number; demote?: number },
): { promotion?: RaceStatus; demotion?: RaceStatus } {
  const me = rows.find((r) => r.clanTag === us);
  if (!me) return {};
  const others = rows.filter((r) => r !== me);
  const myMax = me.totalStars + maxRemainingGain(me, teamSize);
  const surelyAbove = others.filter((r) => r.totalStars > myMax).length;
  const canReachUs = others.filter((r) => r.totalStars + maxRemainingGain(r, teamSize) >= me.totalStars).length;
  const surelyBelow = others.length - canReachUs;
  const out: { promotion?: RaceStatus; demotion?: RaceStatus } = {};
  if (spots.promote) out.promotion = surelyAbove >= spots.promote ? 'out_of_reach' : canReachUs < spots.promote ? 'clinched' : 'open';
  if (spots.demote) {
    out.demotion = surelyAbove >= rows.length - spots.demote ? 'clinched' : surelyBelow >= spots.demote ? 'out_of_reach' : 'open';
  }
  return out;
}

function gapText(gap: number, other: StandingRow, label: string, ahead: boolean): string {
  const who = `${ordinal(other.rank)} (${isolateName(other.name)}${label ? `, ${label}` : ''})`;
  if (gap === 0) return `level on stars with ${who}`;
  return ahead ? `${gap}★ clear of ${who}` : `${gap}★ behind ${who}`;
}

/** "Only 1st promotes and the bottom 2 drop" */
function zonesText(promote?: number, demote?: number): string {
  const parts: string[] = [];
  if (promote !== undefined) parts.push(promote === 0 ? 'nobody promotes' : promote === 1 ? 'only 1st promotes' : `the top ${promote} promote`);
  if (demote !== undefined) parts.push(demote === 0 ? 'nobody drops' : `the bottom ${demote} drop`);
  const text = parts.join(' and ');
  return text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : '';
}

/** Stored vs expected wars of a season (a round robin: clans / 2 wars per round). */
interface Coverage {
  warsStored: number;
  warsExpected: number;
  /** Ended season with wars missing (a clan short of the rounds, or fewer stored wars than the schedule has). */
  partial: boolean;
}

function buildOutlook(
  season: Season,
  rows: StandingRow[],
  us: Tag,
  totalRounds: number,
  seasonOver: boolean,
  teamSize: number,
  promote?: number,
  demote?: number,
  coverage?: Coverage,
): string {
  const me = rows.find((r) => r.clanTag === us);
  const league = season.league?.name ?? 'CWL';
  if (!me) return `${us} is not part of the ${season.id} ${league} group.`;
  const name = isolateName(me.name);
  const n = rows.length;
  const record = `${me.wins}W ${me.losses}L${me.ties ? ` ${me.ties}T` : ''}`;
  const zones = zonesText(promote, demote);
  if (coverage?.partial) {
    // Wars are missing from the stored data: the table is not the final one, so no "finished" / zone wording.
    const ours = me.warsPlayed < totalRounds ? `, ${totalRounds - me.warsPlayed} of ours missing` : '';
    return (
      `${name} ranked ${ordinal(me.rank)} of ${n} in ${league} on the stored wars with ${me.totalStars}★ (${record}) after ` +
      `${me.warsPlayed} of ${totalRounds} wars — data incomplete (${coverage.warsStored} of ${coverage.warsExpected} group wars stored${ours}), ` +
      'so the real final table may differ.'
    );
  }
  if (me.warsPlayed === 0 && !seasonOver) {
    const live = me.live ? ` Round 1 is live: ${me.live.stars}★ to ${me.live.opponentStars}★.` : '';
    return `${name} hasn't finished a war in ${season.id} ${league} yet — ${totalRounds} rounds to play${zones ? ` (${zones.charAt(0).toLowerCase()}${zones.slice(1)})` : ''}.${live}`;
  }
  const inPromotion = promote !== undefined && me.rank <= promote;
  const inDemotion = demote !== undefined && demote > 0 && me.rank > n - demote;
  if (seasonOver || rows.every((r) => r.remainingWars === 0)) {
    const status = inPromotion ? ' — a promotion spot' : inDemotion ? ' — in the demotion zone' : promote !== undefined || demote !== undefined ? ' — safe' : '';
    return `${name} finished ${ordinal(me.rank)} of ${n} in ${league} with ${me.totalStars}★ (${record})${status}.`;
  }
  const live = me.live ? `; live war ${me.live.stars}★ to ${me.live.opponentStars}★` : '';
  const left = me.remainingWars ? `${me.remainingWars} left` : 'our wars are done';
  const first = `${name} is ${ordinal(me.rank)} of ${n} in ${league} with ${me.totalStars}★ (${record}) after ${me.warsPlayed} of ${totalRounds} wars — ${left}${live}.`;

  const gaps: string[] = [];
  if (promote) {
    const line = inPromotion ? rows[promote] : rows[promote - 1];
    if (line) {
      gaps.push(
        inPromotion
          ? gapText(me.totalStars - line.totalStars, line, 'first spot below promotion', true)
          : gapText(line.totalStars - me.totalStars, line, promote === 1 ? '' : 'last promotion spot', false),
      );
    }
  }
  if (demote) {
    const firstDemoted = rows[n - demote];
    const lastSafe = rows[n - demote - 1];
    if (!inDemotion && firstDemoted) gaps.push(gapText(me.totalStars - firstDemoted.totalStars, firstDemoted, 'demotion zone', true));
    if (inDemotion && lastSafe) gaps.push(gapText(lastSafe.totalStars - me.totalStars, lastSafe, 'safety', false));
  }
  const second = [zones, gaps.join(' and ')].filter(Boolean).join(': ');

  const status = raceStatus(rows, us, teamSize, { promote, demote });
  const chances: string[] = [];
  if (promote) {
    if (status.promotion === 'clinched') chances.push('promotion clinched');
    else if (status.promotion === 'out_of_reach') chances.push('promotion is mathematically out of reach');
    else if (me.promotionChance !== undefined) chances.push(`promotion ${likelihood(me.promotionChance)} (${chanceText(me.promotionChance)})`);
  }
  if (demote) {
    if (status.demotion === 'clinched') chances.push('demotion is mathematically certain');
    else if (status.demotion === 'out_of_reach') chances.push('safe from demotion (clinched)');
    else if (me.demotionChance !== undefined) chances.push(`demotion ${likelihood(me.demotionChance)} (${chanceText(me.demotionChance)})`);
  }
  const third = chances.join(', ');
  const cap = (s: string) => `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
  return [first, second && `${cap(second)}.`, third && `${cap(third)}.`].filter(Boolean).join(' ');
}

// ───────────────────────────── entry point ─────────────────────────────

/**
 * Group standings for a season: ENDED wars only (+10 per win, ties no bonus), ranked by total stars then
 * total destruction; remaining wars = 7 - wars played (0 once the season has ended); optional live scores and
 * a seeded Monte Carlo of the remaining wars for promotion/demotion chances and projected final totals.
 * Spots come from the league rule of the season's CWL edition (season.startTime, else its id).
 * An ended season with wars missing from the stored data (missingWars(): scheduled wars not stored, unscheduled slots,
 * rounds missing from a short schedule; or a clan short of the rounds) is marked `partial`: it is not treated as final —
 * its outlook says "data incomplete" (no "finished" / promotion / demotion wording) and it gets no promotion/demotion
 * chances (with no wars left to simulate they would read as certainties from an incomplete table).
 */
export function computeStandings(season: Season, ourTag: Tag, opts: StandingsOptions = {}): Standings {
  const us = normalizeTag(ourTag);
  const wars = uniqueWars(season.wars);
  const ended = wars.filter((w) => w.state === 'warEnded');
  const byTag = initialRows(season, wars);
  const seasonOver = season.state === 'ended';
  const totalRounds =
    season.rounds.length || (byTag.size >= 2 && byTag.size % 2 === 0 ? byTag.size - 1 : CWL_ROUNDS);

  for (const w of ended) {
    const { winner } = warOutcome(w);
    w.sides.forEach((side, i) => {
      const row = byTag.get(side.tag);
      if (!row) return;
      row.warsPlayed++;
      row.stars += side.stars;
      row.destruction += side.destruction;
      if (winner === null) row.ties++;
      else if (winner === i) {
        row.wins++;
        row.bonusStars += WIN_BONUS;
      } else row.losses++;
    });
  }
  if (opts.includeLive ?? true) {
    for (const w of wars) {
      if (w.state !== 'inWar') continue;
      w.sides.forEach((side, i) => {
        const row = byTag.get(side.tag);
        const other = w.sides[i === 0 ? 1 : 0];
        if (row) row.live = { warTag: w.warTag, stars: side.stars, destruction: side.destruction, opponentStars: other.stars };
      });
    }
  }
  const rows = [...byTag.values()];
  for (const r of rows) {
    r.totalStars = r.stars + r.bonusStars;
    r.remainingWars = seasonOver ? 0 : Math.max(0, totalRounds - r.warsPlayed);
  }
  rows.sort(compareRows);
  rows.forEach((r, i) => (r.rank = i + 1));
  // Coverage of an ended season: the collector's re-fetch rule (missingWars — scheduled wars not stored, unscheduled
  // slots, rounds missing from a schedule shorter than the group's round robin) plus every clan's war count.
  const missing = seasonOver ? missingWars(season).count : 0;
  const rounds = seasonOver ? Math.max(totalRounds, roundRobinRounds(season.clans.length)) : totalRounds;
  const warsExpected = Math.max(Math.floor(rows.length / 2) * rounds, seasonOver ? ended.length + missing : 0);
  const coverage: Coverage = {
    warsStored: ended.length,
    warsExpected,
    partial: seasonOver && rows.length > 1 && (missing > 0 || ended.length < warsExpected || rows.some((r) => r.warsPlayed < rounds)),
  };

  const rule = leagueRule(season.league, season.startTime ?? season.id);
  const promotionSpots = opts.promotionSpots ?? rule?.promote;
  const demotionSpots = opts.demotionSpots ?? rule?.demote;
  const teamSize = season.warSize || wars.find((w) => w.teamSize > 0)?.teamSize || 15;
  if ((opts.simulate ?? true) && rows.length > 1 && !coverage.partial) {
    const chances = simulateChances(
      rows,
      wars,
      teamSize,
      seasonOver,
      { promote: promotionSpots, demote: demotionSpots },
      Math.max(1, Math.round(opts.simulations ?? 5000)),
      opts.seed ?? 42,
    );
    rows.forEach((r, i) => {
      if (promotionSpots !== undefined) r.promotionChance = chances.promotion[i];
      if (demotionSpots !== undefined) r.demotionChance = chances.demotion[i];
      r.projectedTotalStars = chances.projected[i];
    });
  }

  const out: Standings = {
    season: season.id,
    league: season.league,
    roundsCompleted: ended.reduce((m, w) => Math.max(m, w.round), 0),
    rows,
    promotionSpots,
    demotionSpots,
    ourRank: rows.find((r) => r.clanTag === us)?.rank,
    outlook: buildOutlook(season, rows, us, rounds, seasonOver, teamSize, promotionSpots, demotionSpots, coverage),
    warsStored: coverage.warsStored,
    warsExpected: coverage.warsExpected,
  };
  if (coverage.partial) out.partial = true;
  return out;
}
