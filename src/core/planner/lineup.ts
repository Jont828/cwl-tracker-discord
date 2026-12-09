/**
 * Lineup recommendation for the next CWL lineup decision: which eligible roster players to field.
 *
 * strength ("cautious rating" in the texts) = 3★ odds on a top base (xTripleTop, or the TH-adjusted equivalent for
 * lower-TH players), taken at the LOWER end of the model's ~80% interval (so thin histories rank below proven hitters),
 * minus penalties for missed attacks and recent low-star hits. Reasons quote it next to the headline rating:
 * "rating 84% (cautious 76%)".
 *
 * Rotation pool: once RESERVE_AFTER_ROUNDS rounds of ours are known, eligible players who haven't played a
 * war this season (and aren't in the lineup currently set for the round) are reserves — the clan evidently
 * isn't fielding them — so they neither dilute the fair share nor claim rotation priority. They still
 * compete on strength. Fair share to date = known rounds × size / active players.
 *
 * Medals: a player's league-medal reward scales with the new stars they earned this season and is full at
 * FULL_MEDAL_STARS (8★ ≈ three triples), so wars for players already at 8★ add no medals for them.
 *
 * Modes:
 * - strongest: top `size` by strength.
 * - rotation:  fewest wars this season first, then strength (every eligible player, reserves included).
 * - balanced:  medal-aware rotation. Priority 1: a full war behind the fair share and short of 8★;
 *              priority 2: below the fair share and short of 8★; remaining spots by strength.
 * - auto:      strongest when promotion or demotion is realistically at stake (the standings' simulated chance
 *              inside STAKES_BAND, else the star gap to the line), otherwise balanced.
 */
import type {
  Dataset,
  Flag,
  LineupCandidate,
  LineupRecommendation,
  PlayerSummary,
  RatingModel,
  Standings,
} from '../analytics/types';
import { normalizeTag } from '../tags';
import { isolateName } from '../text';
import type { Season, Tag } from '../types';
import { formatPct, joinNames } from './state';

export type LineupMode = 'auto' | 'strongest' | 'rotation' | 'balanced';

export interface RecommendLineupInput {
  season: Season;
  ourTag: Tag;
  dataset: Dataset;
  players: PlayerSummary[];
  model: RatingModel;
  standings?: Standings;
  /** Round the lineup is for (1..7). Our wars in earlier rounds (any state: their lineups are fixed) count as played. */
  round: number;
  /** Lineup size (default: the season's war size, else 15). */
  size?: number;
  eligibleMinTH: number;
  mode?: LineupMode;
  /** Where the target round stands, echoed in `why`: 'preparation' = prep day now, 'upcoming' = not scheduled yet. */
  roundStatus?: 'preparation' | 'upcoming';
  /**
   * Earlier rounds whose lineups aren't known (e.g. battle day without live data). Their wars can't be counted;
   * `why` says so.
   */
  unknownRounds?: number[];
  /** Rolling-window flags (computeFlags). High-severity ones are named in the candidate's reason ("talk to: …"). */
  flags?: Flag[];
}

/** Rounds in a CWL season. */
export const CWL_ROUNDS = 7;
/** Star gap to the promotion/demotion line that a single war can swing. */
export const ONE_WAR_SWING = 25;
/** Promotion/demotion chance band that counts as "realistically at stake". */
export const STAKES_BAND: readonly [number, number] = [0.1, 0.9];
/** New stars in a season that earn the full league-medal reward. */
export const FULL_MEDAL_STARS = 8;
/**
 * Known rounds after which an eligible player with no war this season counts as a reserve. In our history
 * (2023-09…2026-11), 92% of roster players who sat rounds 1–2 never played that season (69% after round 1 only).
 */
export const RESERVE_AFTER_ROUNDS = 2;
/** Strength penalties (probability points). */
const PENALTY = { missedThisSeason: 0.08, missedEarlier: 0.03, lowStar: 0.015 };
/** Low-star hits in the recent window from which the reason mentions them. */
const LOW_STAR_MENTION = 2;
/** Short labels for high-severity flags named in reasons (missed attacks and low stars are already covered). */
const TALK_TO: Partial<Record<Flag['kind'], string>> = {
  chronic_overreach: 'chronic overreach',
  overreach_fail: 'failed overreach',
  repeat_low_star: 'repeat low stars',
  underperforming: 'below expectation',
  wasted_top_hitter: 'top hitter on easy bases',
  late_top_hitter: 'hits late',
  zero_value_hit: 'zero-value hits',
};

type PickReason = 'behind' | 'medals' | 'rotation' | 'strength';

interface Candidate extends LineupCandidate {
  strength: number;
  starsThisSeason: number;
  /** Raw attacks behind the rating. */
  n: number;
  /** In the rotation pool (not a reserve). */
  active: boolean;
  /** Fair-share deficit to date (> 0 = behind); 0 for reserves. */
  deficit: number;
  /** Balanced-mode priority: 1 = a war behind and short of 8★, 2 = below fair share and short of 8★, 0 = none. */
  priority: 0 | 1 | 2;
  pickedFor?: PickReason;
  /** Labels of high-severity flags (TALK_TO). */
  talkTo: string[];
}

interface Stakes {
  atStake: boolean;
  summary: string;
}

const logit = (p: number) => {
  const q = Math.min(1 - 1e-6, Math.max(1e-6, p));
  return Math.log(q / (1 - q));
};
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const round4 = (x: number) => Math.round(x * 1e4) / 1e4;
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Simulated chance as text: "<1%" / ">99%" at the extremes (never seen, not impossible). */
function chanceText(p: number): string {
  if (p < 0.005) return '<1%';
  if (p > 0.995) return '>99%';
  return formatPct(p);
}

/** "5", "5 and 6", "1–5". */
function roundsText(rounds: readonly number[]): string {
  const r = [...new Set(rounds)].sort((a, b) => a - b);
  if (r.length > 2 && r.every((x, i) => i === 0 || x === r[i - 1]! + 1)) return `${r[0]}–${r.at(-1)}`;
  return joinNames(r.map(String));
}

/** Recommend the lineup for `input.round`. */
export function recommendLineup(input: RecommendLineupInput): LineupRecommendation {
  const ourTag = normalizeTag(input.ourTag);
  const { season, dataset, model, round } = input;
  const size = Math.max(1, input.size ?? (season.warSize || 15));

  // Our wars this season. Earlier rounds count as played; the target round's war (preparation) is the set lineup.
  const ourWars = dataset.wars.filter((w) => w.season === season.id && w.ourSide !== null);
  const knownRounds = [...new Set(ourWars.filter((w) => w.round < round).map((w) => w.round))].sort((a, b) => a - b);
  const roundsPlayed = knownRounds.length;
  const warsBy = new Map<Tag, number>();
  const seenInWars = new Map<Tag, { name: string; th: number; round: number }>();
  for (const w of ourWars) {
    for (const m of w.sides[w.ourSide!].lineup) {
      if (w.round < round) warsBy.set(m.tag, (warsBy.get(m.tag) ?? 0) + 1);
      const prev = seenInWars.get(m.tag);
      if (!prev || w.round >= prev.round) seenInWars.set(m.tag, { name: m.name, th: m.th, round: w.round });
    }
  }
  const setWar = ourWars.find((w) => w.round === round);
  const setLineup = setWar ? setWar.sides[setWar.ourSide!].lineup : undefined;
  const setTags = setLineup ? new Set(setLineup.map((m) => m.tag)) : undefined;

  const missedBy = new Map<Tag, number>();
  for (const m of dataset.missed) {
    if (m.isOurs && m.season === season.id && m.round < round) missedBy.set(m.playerTag, (missedBy.get(m.playerTag) ?? 0) + 1);
  }
  const starsBy = new Map<Tag, number>();
  for (const a of dataset.attacks) {
    if (a.isOurs && a.season === season.id && a.round < round) starsBy.set(a.attackerTag, (starsBy.get(a.attackerTag) ?? 0) + a.newStars);
  }

  // Candidate pool: the season roster, falling back to everyone who played our wars this season.
  const roster = season.clans.find((c) => normalizeTag(c.tag) === ourTag)?.roster ?? [];
  const pool = roster.length
    ? roster.map((p) => ({ tag: p.tag, name: p.name, th: Math.max(p.th, seenInWars.get(p.tag)?.th ?? 0) }))
    : [...seenInWars.entries()].map(([tag, s]) => ({ tag, name: s.name, th: s.th }));
  const eligible = pool.filter((p) => p.th >= input.eligibleMinTH);

  const reservesApply = roundsPlayed >= RESERVE_AFTER_ROUNDS;
  const isActive = (tag: Tag) => !reservesApply || (warsBy.get(tag) ?? 0) > 0 || !!setTags?.has(tag);
  const activeCount = eligible.filter((p) => isActive(p.tag)).length || eligible.length;
  const fairPerSeason = activeCount ? (CWL_ROUNDS * size) / activeCount : 0;
  const fairToDate = activeCount ? (roundsPlayed * size) / activeCount : 0;

  const summaries = new Map(input.players.map((p) => [p.tag, p]));
  const refTH = eligible.reduce((mx, p) => Math.max(mx, p.th), 0);
  const talkTo = new Map<Tag, string[]>();
  for (const f of input.flags ?? []) {
    const label = f.severity === 'high' ? TALK_TO[f.kind] : undefined;
    if (!label) continue;
    const list = talkTo.get(f.playerTag) ?? [];
    if (!list.includes(label)) list.push(label);
    talkTo.set(f.playerTag, list);
  }

  const candidates: Candidate[] = eligible.map((p) => {
    const rating = model.rating(p.tag, p.th);
    const summary = summaries.get(p.tag);
    const warsThisSeason = warsBy.get(p.tag) ?? 0;
    const missedThisSeason = missedBy.get(p.tag) ?? 0;
    const starsThisSeason = starsBy.get(p.tag) ?? 0;
    const recent = summary?.windows.recent;
    const lowStarsRecent = recent ? recent.ones + recent.zeros : 0;
    const missedRecent = Math.max(missedThisSeason, recent?.missed ?? 0);
    const active = isActive(p.tag);
    const deficit = active ? fairToDate - warsThisSeason : 0;
    const shortOfMedals = starsThisSeason < FULL_MEDAL_STARS;

    // P(3★) vs a top base at the lineup's main TH, at the lower end of the rating interval.
    const topP =
      p.th >= refTH
        ? rating.xTripleTop
        : model.predict({ attackerTag: p.tag, attackerTH: p.th, attackerRankPct: 0.1, defenderTH: refTH, defenderRankPct: 0.1 })[3];
    const intervalShift = Math.max(0, logit(rating.xTriple) - logit(rating.xTripleLow));
    const penalty =
      PENALTY.missedThisSeason * missedThisSeason +
      PENALTY.missedEarlier * (missedRecent - missedThisSeason) +
      PENALTY.lowStar * lowStarsRecent;

    const c: Candidate = {
      tag: p.tag,
      name: summary?.name ?? p.name,
      th: p.th,
      xTriple: rating.xTriple,
      xTripleTop: rating.xTripleTop,
      confidence: rating.confidence,
      warsThisSeason,
      missedThisSeason,
      lowStarsRecent,
      starsThisSeason,
      strength: round4(clamp01(sigmoid(logit(topP) - intervalShift) - penalty)),
      selected: false,
      reason: '',
      n: rating.n,
      active,
      deficit,
      priority: active && shortOfMedals && deficit >= 1 ? 1 : active && shortOfMedals && deficit > 1e-9 ? 2 : 0,
      talkTo: talkTo.get(p.tag) ?? [],
    };
    if (setTags) c.inCurrentLineup = setTags.has(p.tag);
    return c;
  });

  const byStrength = (a: Candidate, b: Candidate) => b.strength - a.strength || b.xTripleTop - a.xTripleTop || a.tag.localeCompare(b.tag);
  const strengthOrder = new Map([...candidates].sort(byStrength).map((c, i) => [c.tag, i]));

  const requested = input.mode ?? 'auto';
  const stakes = requested === 'auto' ? assessStakes(input.standings, ourTag) : undefined;
  const mode: LineupRecommendation['mode'] = requested === 'auto' ? (stakes!.atStake ? 'strongest' : 'balanced') : requested;

  let picked: Candidate[];
  if (mode === 'strongest') {
    picked = [...candidates].sort(byStrength).slice(0, size);
    for (const c of picked) c.pickedFor = 'strength';
  } else if (mode === 'rotation') {
    picked = [...candidates].sort((a, b) => a.warsThisSeason - b.warsThisSeason || byStrength(a, b)).slice(0, size);
    for (const c of picked) c.pickedFor = c.warsThisSeason < fairToDate ? 'rotation' : 'strength';
  } else {
    const priority = candidates
      .filter((c) => c.priority > 0)
      .sort((a, b) => a.priority - b.priority || b.deficit - a.deficit || a.starsThisSeason - b.starsThisSeason || byStrength(a, b))
      .slice(0, size);
    for (const c of priority) c.pickedFor = c.priority === 1 ? 'behind' : 'medals';
    const rest = candidates.filter((c) => !priority.includes(c)).sort(byStrength).slice(0, size - priority.length);
    for (const c of rest) c.pickedFor = 'strength';
    picked = [...priority, ...rest];
  }
  for (const c of picked) c.selected = true;
  for (const c of candidates) c.reason = reasonFor(c, { mode, roundsPlayed, fairToDate, strengthRank: strengthOrder.get(c.tag) ?? 0 });

  let changes: LineupRecommendation['changes'];
  if (setLineup) {
    const selectedTags = new Set(picked.map((c) => c.tag));
    changes = {
      in: picked.filter((c) => !setTags!.has(c.tag)).map((c) => ({ tag: c.tag, name: c.name })),
      out: setLineup.filter((m) => !selectedTags.has(m.tag)).map((m) => ({ tag: m.tag, name: summaries.get(m.tag)?.name ?? m.name })),
    };
  }

  const ordered = [...candidates].sort((a, b) => Number(b.selected) - Number(a.selected) || byStrength(a, b));
  const noWar = candidates.filter((c) => c.warsThisSeason === 0);
  const why = explain({
    round,
    roundStatus: input.roundStatus,
    mode,
    stakes,
    size,
    eligible: candidates.length,
    eligibleMinTH: input.eligibleMinTH,
    behind: picked.filter((c) => c.pickedFor === 'behind').length,
    medals: picked.filter((c) => c.pickedFor === 'medals').length,
    reserves: candidates.filter((c) => !c.active).length,
    noWar: noWar.length,
    neverAttacked: noWar.filter((c) => c.n === 0).length,
    fairPerSeason,
    fairToDate,
    roundsPlayed,
    knownRounds,
    unknownRounds: (input.unknownRounds ?? []).filter((r) => r < round && !knownRounds.includes(r)),
    changes,
  });

  const rec: LineupRecommendation = {
    season: season.id,
    round,
    mode,
    why,
    size,
    candidates: ordered.map(toLineupCandidate),
  };
  if (input.roundStatus) rec.roundStatus = input.roundStatus;
  if (changes) rec.changes = changes;
  return rec;
}

function toLineupCandidate(c: Candidate): LineupCandidate {
  const out: LineupCandidate = {
    tag: c.tag,
    name: c.name,
    th: c.th,
    xTriple: c.xTriple,
    xTripleTop: c.xTripleTop,
    confidence: c.confidence,
    warsThisSeason: c.warsThisSeason,
    missedThisSeason: c.missedThisSeason,
    lowStarsRecent: c.lowStarsRecent,
    starsThisSeason: c.starsThisSeason,
    strength: c.strength,
    selected: c.selected,
    reason: c.reason,
  };
  if (c.inCurrentLineup !== undefined) out.inCurrentLineup = c.inCurrentLineup;
  return out;
}

/**
 * "rating 84% (cautious 76%)": the headline rating (3★ odds vs an average same-TH base — the number /cwl leaderboard and
 * /cwl player show) and the cautious rating the selection ranks by (strength), which is why a less certain 80% can rank
 * below a steady 79%.
 */
function ratingText(c: Candidate): string {
  return `rating ${formatPct(c.xTriple)} (cautious ${formatPct(c.strength)})`;
}

function reasonFor(
  c: Candidate,
  ctx: { mode: LineupRecommendation['mode']; roundsPlayed: number; fairToDate: number; strengthRank: number },
): string {
  const wars = `${c.warsThisSeason} of ${ctx.roundsPlayed} wars`;
  const parts: string[] = [];
  if (c.selected) {
    if (c.pickedFor === 'behind') parts.push(`Behind on rotation: ${wars}, ${c.starsThisSeason}★`);
    else if (c.pickedFor === 'medals') parts.push(`Short of full medals: ${c.starsThisSeason}★ of ${FULL_MEDAL_STARS} after ${wars}`);
    else if (c.pickedFor === 'rotation') parts.push(`Rotation: ${wars} so far`);
    else if (ctx.strengthRank < 3) parts.push(`Top-3 hitter: ${ratingText(c)}`);
    else parts.push(`Strong pick: ${ratingText(c)}`);
  } else if (!c.active) {
    parts.push('Reserve: no war this season');
  } else if (ctx.mode !== 'strongest' && ctx.roundsPlayed > 0 && c.warsThisSeason > ctx.fairToDate) {
    const medals = c.starsThisSeason >= FULL_MEDAL_STARS ? `, ${c.starsThisSeason}★ (full medals)` : '';
    parts.push(`Sits this round: already ${wars}${medals}`);
  } else {
    parts.push(`Bench: ${ratingText(c)}, below the cut`);
  }
  if (c.confidence === 'low') parts.push(`little CWL history (${plural(c.n, 'attack')})`);
  if (c.missedThisSeason > 0) parts.push(`missed ${plural(c.missedThisSeason, 'attack')} this season`);
  if (c.lowStarsRecent >= LOW_STAR_MENTION) parts.push(`${plural(c.lowStarsRecent, 'low-star hit')} in last 3 seasons`);
  if (c.talkTo.length) parts.push(`talk to: ${c.talkTo.join(', ')}`);
  return parts.join('; ');
}

function explain(ctx: {
  round: number;
  roundStatus?: RecommendLineupInput['roundStatus'];
  mode: LineupRecommendation['mode'];
  stakes?: Stakes;
  size: number;
  eligible: number;
  eligibleMinTH: number;
  behind: number;
  medals: number;
  reserves: number;
  /** Eligible players with no war this season, and how many of them have never attacked in CWL. */
  noWar: number;
  neverAttacked: number;
  fairPerSeason: number;
  fairToDate: number;
  roundsPlayed: number;
  knownRounds: number[];
  unknownRounds: number[];
  changes?: LineupRecommendation['changes'];
}): string {
  const parts: string[] = [];
  if (ctx.roundStatus === 'preparation') parts.push(`Round ${ctx.round} is in preparation — the lineup can change until battle day starts.`);
  else if (ctx.roundStatus === 'upcoming') parts.push(`Round ${ctx.round} is next.`);
  if (ctx.stakes) parts.push(`${ctx.stakes.summary}.`);
  parts.push(modeText(ctx));
  if (ctx.unknownRounds.length) {
    const known = ctx.knownRounds.length ? `rounds ${roundsText(ctx.knownRounds)}` : 'no rounds yet';
    parts.push(
      `Round ${roundsText(ctx.unknownRounds)} lineup isn't known yet (no live data), so war and star counts cover ${known}.`,
    );
  }
  if (ctx.reserves > 0 && ctx.mode === 'balanced') {
    parts.push(
      `${plural(ctx.reserves, 'eligible player')} with no war this season ${ctx.reserves === 1 ? 'counts' : 'count'} as reserves (no rotation priority).`,
    );
  } else if (ctx.mode === 'rotation' && ctx.roundsPlayed > 0 && ctx.noWar > 0 && ctx.eligible > ctx.size) {
    // Rotation counts everyone (reserves included): say who that puts first, and how many have never hit in CWL.
    const fresh = ctx.neverAttacked ? ` (${ctx.neverAttacked} ${ctx.neverAttacked === 1 ? 'has' : 'have'} never attacked in CWL)` : '';
    parts.push(`Rotation counts everyone: ${plural(ctx.noWar, 'player')} with no war yet ${ctx.noWar === 1 ? 'gets' : 'get'} the first spots${fresh}.`);
  }
  if (ctx.changes && (ctx.changes.in.length || ctx.changes.out.length)) {
    const names = (xs: { name: string }[]) => joinNames(xs.map((x) => isolateName(x.name)));
    const swaps = [ctx.changes.in.length ? `in ${names(ctx.changes.in)}` : '', ctx.changes.out.length ? `out ${names(ctx.changes.out)}` : '']
      .filter(Boolean)
      .join('; ');
    parts.push(`Vs the lineup set now: ${swaps}.`);
  } else if (ctx.changes) {
    parts.push('The lineup set now already matches.');
  }
  return parts.join(' ');
}

function modeText(ctx: Parameters<typeof explain>[0]): string {
  if (ctx.eligible <= ctx.size) {
    return `Only ${ctx.eligible} eligible players (TH${ctx.eligibleMinTH}+) for ${ctx.size} spots — everyone plays.`;
  }
  switch (ctx.mode) {
    case 'strongest':
      return `Fielding the strongest ${ctx.size} of ${ctx.eligible} eligible (TH${ctx.eligibleMinTH}+) by cautious rating: the low end of each rating’s ~80% range, minus misses and low-star hits.`;
    case 'rotation':
      return `Rotation: the ${ctx.size} players with the fewest wars this season play (${ctx.roundsPlayed} played so far); ties go to the stronger hitter.`;
    default: {
      const share = `fair share ${ctx.fairPerSeason.toFixed(1)} wars per season, ${ctx.fairToDate.toFixed(1)} by now`;
      const groups = [
        ctx.behind ? `${plural(ctx.behind, 'player')} a war behind` : '',
        ctx.medals ? `${plural(ctx.medals, 'player')} below fair share and short of ${FULL_MEDAL_STARS}★ (full medals)` : '',
      ].filter(Boolean);
      const n = ctx.behind + ctx.medals;
      if (n >= ctx.size) return `Balanced: ${joinNames(groups)} fill every spot (${share}).`;
      if (n > 0) return `Balanced: ${joinNames(groups)} get priority (${share}); the other ${ctx.size - n} spots go by strength.`;
      return `Balanced: nobody is behind on wars and short of full medals (${share}), so all ${ctx.size} spots go by strength.`;
    }
  }
}

/**
 * Is promotion or demotion realistically at stake? Uses the standings' simulated promotion/demotion chances
 * when present (at stake inside STAKES_BAND); otherwise the star gap to the line (within one war's swing with
 * wars left).
 */
export function assessStakes(standings: Standings | undefined, ourTag: Tag): Stakes {
  if (!standings) return { atStake: false, summary: 'No standings yet' };
  const tag = normalizeTag(ourTag);
  const rows = [...standings.rows].sort((a, b) => a.rank - b.rank);
  const us = rows.find((r) => normalizeTag(r.clanTag) === tag);
  if (!us) return { atStake: false, summary: 'Not in the standings' };
  const left = us.remainingWars;
  if (left <= 0) return { atStake: false, summary: `Season decided: rank ${us.rank} of ${rows.length}` };
  const warsLeft = plural(left, 'war');
  const [lo, hi] = STAKES_BAND;
  const inBand = (p: number | undefined) => p !== undefined && p >= lo && p <= hi;

  if (inBand(us.promotionChance)) {
    return { atStake: true, summary: `Promotion is in play (${chanceText(us.promotionChance!)} chance, rank ${us.rank}, ${warsLeft} left)` };
  }
  if (inBand(us.demotionChance)) {
    return { atStake: true, summary: `Demotion risk (${chanceText(us.demotionChance!)} chance, rank ${us.rank}, ${warsLeft} left)` };
  }

  const promo = standings.promotionSpots ?? 0;
  if (us.promotionChance === undefined && promo > 0 && rows.length > promo) {
    if (us.rank <= promo) {
      const lead = us.totalStars - rows[promo]!.totalStars;
      if (lead <= ONE_WAR_SWING) return { atStake: true, summary: `Holding a promotion spot by only ${lead}★ with ${warsLeft} left` };
    } else {
      const gap = rows[promo - 1]!.totalStars - us.totalStars;
      if (gap <= ONE_WAR_SWING) return { atStake: true, summary: `${gap}★ behind the promotion line with ${warsLeft} left` };
    }
  }
  const demo = standings.demotionSpots ?? 0;
  const safeRanks = rows.length - demo;
  if (us.demotionChance === undefined && demo > 0 && safeRanks > 0) {
    if (us.rank > safeRanks) {
      const gap = rows[safeRanks - 1]!.totalStars - us.totalStars;
      if (gap <= ONE_WAR_SWING) return { atStake: true, summary: `In the demotion zone, ${gap}★ from safety with ${warsLeft} left` };
    } else {
      const margin = us.totalStars - rows[safeRanks]!.totalStars;
      if (margin <= ONE_WAR_SWING) return { atStake: true, summary: `Only ${margin}★ clear of demotion with ${warsLeft} left` };
    }
  }

  const chances: string[] = [];
  if (us.promotionChance !== undefined) chances.push(`${chanceText(us.promotionChance)} promotion`);
  if (us.demotionChance !== undefined) chances.push(`${chanceText(us.demotionChance)} demotion`);
  const detail = chances.length ? ` (${chances.join(' / ')} chance)` : '';
  return { atStake: false, summary: `Nothing realistic at stake: rank ${us.rank} of ${rows.length}${detail}, ${warsLeft} left` };
}
