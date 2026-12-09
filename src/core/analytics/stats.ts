/**
 * Player statistics for OUR clan: difficulty-adjusted stat blocks (stars vs an average attacker on the
 * same targets), rolling windows, per-season lines and 3★ streaks.
 */
import { CONFIG } from '../config';
import { normalizeTag } from '../tags';
import type { Tag } from '../types';
import { attackPredictor, expectedStars, isHitDown, isHitUp, pTriple } from './matchup';
import { resolveThresholds } from './thresholds';
import type {
  AttackRecord,
  Dataset,
  FlagThresholds,
  MissedAttack,
  PlayerSeasonLine,
  PlayerSummary,
  RatingModel,
  StarDist,
  StatBlock,
} from './types';

/** Round to 4 decimals (keeps the snapshot JSON compact; well below any threshold granularity). */
export const round4 = (x: number): number => Math.round(x * 1e4) / 1e4;
/** num / den, or 0 when den is 0 (StatBlock rates are 0 with `attacks: 0`, so consumers can render "—"). */
const ratio = (num: number, den: number): number => (den > 0 ? num / den : 0);

/** Clan policy minimum TH for CWL (cwl.config.json `eligibleMinTH`). */
export const DEFAULT_ELIGIBLE_MIN_TH: number = CONFIG.eligibleMinTH;

/**
 * Who recommendations may name ("anchor X", "send Y early", shoutouts): current CWL roster AND at/above the clan's
 * minimum TH. Facts about past events (missed attacks, low-star hits, ...) are flagged for everyone.
 */
export function isEligiblePlayer(
  p: Pick<PlayerSummary, 'inCurrentRoster' | 'th'>,
  eligibleMinTH: number = DEFAULT_ELIGIBLE_MIN_TH,
): boolean {
  return p.inCurrentRoster && p.th >= eligibleMinTH;
}

/**
 * Aggregate one player's attacks, missed attacks and defenses into a StatBlock.
 * `expectedStars`/`expectedTriples` come from `model.predict(matchupOf(a), { attackerEffect: false })` —
 * an AVERAGE attacker on the same targets — so `starsOverExpected` measures difficulty-adjusted performance.
 * @param wars number of wars the player was in the lineup for (computed by the caller)
 */
export function computeStatBlock(
  attacks: AttackRecord[],
  missed: MissedAttack[],
  defenses: AttackRecord[],
  model: RatingModel,
  t: FlagThresholds,
  wars: number,
): StatBlock {
  return buildStatBlock(attacks, missed, defenses, attackPredictor(model).avg, t, wars);
}

/** computeStatBlock with an injectable (typically memoized) average-attacker prediction function. */
export function buildStatBlock(
  attacks: AttackRecord[],
  missed: MissedAttack[],
  defenses: AttackRecord[],
  avgDist: (a: AttackRecord) => StarDist,
  t: Pick<FlagThresholds, 'reachUp'>,
  wars: number,
): StatBlock {
  const n = attacks.length;
  let stars = 0;
  let newStars = 0;
  let destruction = 0;
  const counts = [0, 0, 0, 0];
  let expStars = 0;
  let expTriples = 0;
  let reach = 0;
  let thDiff = 0;
  let order = 0;
  let hitsUp = 0;
  let hitsUpTriples = 0;
  let hitsDown = 0;
  let hitsDownTriples = 0;
  let cleanups = 0;
  let zeroValueHits = 0;
  for (const a of attacks) {
    const triple = a.stars === 3;
    stars += a.stars;
    newStars += a.newStars;
    destruction += a.destruction;
    counts[Math.min(3, Math.max(0, a.stars))]!++;
    const d = avgDist(a);
    expStars += expectedStars(d);
    expTriples += pTriple(d);
    reach += a.reach;
    thDiff += a.thDiff;
    order += a.sideOrderPct;
    if (isHitUp(a, t)) {
      hitsUp++;
      if (triple) hitsUpTriples++;
    }
    if (isHitDown(a, t)) {
      hitsDown++;
      if (triple) hitsDownTriples++;
    }
    if (a.isCleanup) cleanups++;
    if (a.newStars === 0) zeroValueHits++;
  }
  let starsAllowed = 0;
  let triplesAllowed = 0;
  for (const d of defenses) {
    starsAllowed += d.stars;
    if (d.stars === 3) triplesAllowed++;
  }
  return {
    wars,
    attacks: n,
    missed: missed.length,
    stars,
    newStars,
    triples: counts[3]!,
    twos: counts[2]!,
    ones: counts[1]!,
    zeros: counts[0]!,
    avgStars: round4(ratio(stars, n)),
    avgDestruction: round4(ratio(destruction, n)),
    tripleRate: round4(ratio(counts[3]!, n)),
    lowRate: round4(ratio(counts[0]! + counts[1]!, n)),
    expectedStars: round4(expStars),
    expectedTriples: round4(expTriples),
    starsOverExpected: round4(stars - expStars),
    triplesOverExpected: round4(counts[3]! - expTriples),
    avgReach: round4(ratio(reach, n)),
    avgThDiff: round4(ratio(thDiff, n)),
    hitsUp,
    hitsUpTriples,
    hitsDown,
    hitsDownTriples,
    avgOrderPct: round4(ratio(order, n)),
    cleanups,
    zeroValueHits,
    defense: {
      defended: defenses.length,
      starsAllowed,
      triplesAllowed,
      avgStarsAllowed: round4(ratio(starsAllowed, defenses.length)),
      tripleAllowedRate: round4(ratio(triplesAllowed, defenses.length)),
    },
  };
}

export interface PlayerSummaryOptions {
  thresholds?: Partial<FlagThresholds>;
  /** Tags in the current CWL roster. Default: players who appear in any of our lineups in the latest season. */
  currentRoster?: Iterable<Tag>;
  /**
   * A missed attack resets the 3★ streak (default false: streaks count consecutive 3★ ATTACKS; misses are
   * flagged separately as missed_attack).
   */
  missBreaksStreak?: boolean;
}

/** Everything we know about one of our players, gathered in one pass over the dataset. */
interface PlayerData {
  tag: Tag;
  attacks: AttackRecord[];
  missed: MissedAttack[];
  defenses: AttackRecord[];
  /** Counted wars (ended in lineup, attacked, or missed): warTag -> seasonIndex. */
  wars: Map<Tag, number>;
  /** Most recent lineup appearance (any war state) — source of name/TH. */
  last?: { seasonIndex: number; round: number; name: string; th: number };
  /** TH per season (latest appearance within the season). */
  thBySeason: Map<number, number>;
  inLatestSeason: boolean;
}

function newPlayer(tag: Tag): PlayerData {
  return { tag, attacks: [], missed: [], defenses: [], wars: new Map(), thBySeason: new Map(), inLatestSeason: false };
}

/** Gather our players' attacks, misses, defenses and lineup appearances. */
function collectPlayers(ds: Dataset, latestIndex: number): Map<Tag, PlayerData> {
  const players = new Map<Tag, PlayerData>();
  const get = (tag: Tag): PlayerData => {
    let p = players.get(tag);
    if (!p) players.set(tag, (p = newPlayer(tag)));
    return p;
  };
  const defensesByTag = new Map<Tag, AttackRecord[]>();
  for (const a of ds.attacks) {
    if (a.isOurs) {
      const p = get(a.attackerTag);
      p.attacks.push(a);
      p.wars.set(a.warTag, a.seasonIndex);
    } else if (a.defenderClan === ds.ourClanTag) {
      const list = defensesByTag.get(a.defenderTag) ?? [];
      list.push(a);
      defensesByTag.set(a.defenderTag, list);
    }
  }
  for (const m of ds.missed) {
    if (!m.isOurs) continue;
    const p = get(m.playerTag);
    p.missed.push(m);
    p.wars.set(m.warTag, m.seasonIndex);
  }
  // ds.wars is ordered by season then round, so later appearances overwrite earlier ones.
  for (const w of ds.wars) {
    if (w.ourSide === null) continue;
    for (const m of w.sides[w.ourSide].lineup) {
      const p = get(m.tag);
      if (w.state === 'warEnded') p.wars.set(w.warTag, w.seasonIndex);
      p.last = { seasonIndex: w.seasonIndex, round: w.round, name: m.name, th: m.th };
      p.thBySeason.set(w.seasonIndex, m.th);
      if (w.seasonIndex === latestIndex) p.inLatestSeason = true;
    }
  }
  for (const [tag, list] of defensesByTag) players.get(tag)?.defenses.push(...list);
  // Keep only players with at least one counted war (prep-only lineup appearances carry no stats).
  for (const [tag, p] of players) if (p.wars.size === 0) players.delete(tag);
  return players;
}

/** Chronological sort key for attacks and misses: (seasonIndex, round, order). Misses sort after attacks of the same war. */
function chronoCompare(
  a: { seasonIndex: number; round: number; order: number },
  b: { seasonIndex: number; round: number; order: number },
): number {
  return a.seasonIndex - b.seasonIndex || a.round - b.round || a.order - b.order;
}

/**
 * Current and best runs of consecutive 3★ attacks in chronological order (seasonIndex, round, order).
 * Missed attacks do not break a run by default (they are flagged separately) but are counted inside it
 * (`currentMissed` / `bestMissed`, present only when a run spans a miss) so a shoutout can say so; with
 * `missBreaksStreak` a missed attack ends the run like a failed hit.
 */
export function tripleStreaks(
  attacks: Pick<AttackRecord, 'seasonIndex' | 'round' | 'order' | 'stars'>[],
  missed: Pick<MissedAttack, 'seasonIndex' | 'round'>[],
  missBreaksStreak = false,
): { currentTriple: number; bestTriple: number; currentMissed?: number; bestMissed?: number } {
  const events = [
    ...attacks.map((a) => ({ seasonIndex: a.seasonIndex, round: a.round, order: a.order, kind: a.stars === 3 ? 'triple' : 'fail' })),
    ...missed.map((m) => ({ seasonIndex: m.seasonIndex, round: m.round, order: Number.MAX_SAFE_INTEGER, kind: missBreaksStreak ? 'fail' : 'miss' })),
  ].sort(chronoCompare);
  let run = 0;
  let runMissed = 0;
  let best = 0;
  let bestMissed = 0;
  for (const e of events) {
    if (e.kind === 'miss') {
      // Doesn't break the run; only counts as a miss inside it once the run has started.
      if (run > 0) runMissed++;
      continue;
    }
    if (e.kind === 'triple') run++;
    else {
      run = 0;
      runMissed = 0;
    }
    if (run > best || (run === best && run > 0)) {
      best = run;
      bestMissed = runMissed;
    }
  }
  const out: { currentTriple: number; bestTriple: number; currentMissed?: number; bestMissed?: number } = { currentTriple: run, bestTriple: best };
  if (run > 0 && runMissed > 0) out.currentMissed = runMissed;
  if (best > 0 && bestMissed > 0) out.bestMissed = bestMissed;
  return out;
}

/**
 * Summaries for every player who played for OUR clan (ended war in lineup, or attacked in an in-progress war),
 * sorted by rating.xTriple (best first).
 */
export function computePlayerSummaries(
  ds: Dataset,
  model: RatingModel,
  opts: PlayerSummaryOptions = {},
): PlayerSummary[] {
  const t = resolveThresholds(opts.thresholds);
  const latest = ds.seasons.at(-1);
  if (!latest) return [];
  const seasonByIndex = new Map(ds.seasons.map((s) => [s.index, s]));
  const recentStart = latest.index - t.windowSeasons + 1;
  const avg = attackPredictor(model).avg;
  const roster = opts.currentRoster ? new Set([...opts.currentRoster].map((tag) => normalizeTag(tag))) : undefined;

  const summaries: PlayerSummary[] = [];
  for (const p of collectPlayers(ds, latest.index).values()) {
    const block = (keep: (seasonIndex: number) => boolean): StatBlock => {
      let wars = 0;
      for (const si of p.wars.values()) if (keep(si)) wars++;
      return buildStatBlock(
        p.attacks.filter((a) => keep(a.seasonIndex)),
        p.missed.filter((m) => keep(m.seasonIndex)),
        p.defenses.filter((d) => keep(d.seasonIndex)),
        avg,
        t,
        wars,
      );
    };
    const seasonsPlayed = [...new Set(p.wars.values())].sort((a, b) => a - b);
    const lastAttack = p.attacks.at(-1);
    const lastMiss = p.missed.at(-1);
    const name = p.last?.name ?? lastAttack?.attackerName ?? lastMiss?.playerName ?? p.tag;
    const th = p.last?.th ?? lastAttack?.attackerTH ?? lastMiss?.th ?? 0;
    const bySeason: PlayerSeasonLine[] = seasonsPlayed.map((si) => ({
      season: seasonByIndex.get(si)?.id ?? String(si),
      seasonIndex: si,
      league: seasonByIndex.get(si)?.league?.name,
      th: p.thBySeason.get(si) ?? th,
      stats: block((x) => x === si),
    }));
    const playedLatest = seasonsPlayed.at(-1) === latest.index;
    summaries.push({
      tag: p.tag,
      name,
      th,
      inCurrentRoster: roster ? roster.has(p.tag) : p.inLatestSeason || playedLatest,
      firstSeason: seasonByIndex.get(seasonsPlayed[0]!)?.id ?? '',
      lastSeason: seasonByIndex.get(seasonsPlayed.at(-1)!)?.id ?? '',
      seasonsPlayed: seasonsPlayed.length,
      rating: model.rating(p.tag, th),
      windows: {
        current: playedLatest ? bySeason.at(-1)!.stats : undefined,
        recent: block((si) => si >= recentStart),
        all: block(() => true),
      },
      bySeason,
      streaks: tripleStreaks(p.attacks, p.missed, opts.missBreaksStreak ?? false),
    });
  }
  return summaries.sort(
    (a, b) => b.rating.xTriple - a.rating.xTriple || b.windows.all.attacks - a.windows.all.attacks || a.tag.localeCompare(b.tag),
  );
}
