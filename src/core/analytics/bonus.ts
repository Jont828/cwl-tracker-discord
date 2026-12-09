/**
 * League bonus medals: who should receive this season's CWL bonuses. Pure and runtime-agnostic.
 *
 * Game rules (15v15 groups):
 *  - Bonuses available = league base + 1 per war WON (ties and losses add none). Base: Bronze III–Silver I 1,
 *    Gold III–Crystal I 2, Master III–I 3, Champion III–I 4, Titan III–I 5, Legend 6 (unknown league: 4).
 *    The same base is assumed for 30v30 groups (unverified).
 *  - Each bonus is worth a fixed number of league medals: Master I 84, Champion III 87, Champion II 90,
 *    Champion I 93, Titan III/II/I 96/99/102, Legend 105 (lower leagues: unknown here).
 *  - A player can receive at most one bonus.
 *
 * Clan norm implemented here (publish it so the hand-out is predictable):
 *  - candidates = everyone who attacked for us this season (and anyone who missed, shown as disqualified);
 *  - score = new stars (stars added to the war score) + stars over expected, where stars over expected is each hit's
 *    stars minus the stars an AVERAGE attacker is expected to get on that same base (the rating model with the
 *    attacker effect off — the same baseline as StatBlock.starsOverExpected). Taking a hard base is therefore never
 *    penalised: a 2★ on a base an average attacker 2★s scores the same over-expected as a 3★ on a base they 3★;
 *  - a missed attack this season disqualifies, and so does no longer being in the clan (when the member list is known);
 *  - the top `count` eligible players by score get a bonus; ties go to more 3★ hits, then higher total destruction.
 */
import { normalizeTag } from '../tags';
import { isolateName } from '../text';
import type { Season, Tag } from '../types';
import { resolveLeague } from './leagues';
import { attackPredictor, expectedStars } from './matchup';
import { warOutcome } from './standings';
import type { BonusRecommendation, Dataset, PlayerSummary, RatingModel, Standings } from './types';

/** Bonus base when the league is unknown (the Champion League value). */
export const UNKNOWN_LEAGUE_BONUS_BASE = 4;

/** [first league id, last league id (inclusive), bonus base] for 15v15 groups. */
const BASE_RANGES: readonly (readonly [number, number, number])[] = [
  [48000001, 48000006, 1], // Bronze III – Silver I
  [48000007, 48000012, 2], // Gold III – Crystal I
  [48000013, 48000015, 3], // Master III – I
  [48000016, 48000018, 4], // Champion III – I
  [48000019, 48000021, 5], // Titan III – I
  [48000022, 48000022, 6], // Legend
];

/** League medals per bonus, by league id (Master I and up). */
export const BONUS_MEDALS: Readonly<Record<number, number>> = Object.freeze({
  48000015: 84, // Master League I
  48000016: 87, // Champion League III
  48000017: 90, // Champion League II
  48000018: 93, // Champion League I
  48000019: 96, // Titan League III
  48000020: 99, // Titan League II
  48000021: 102, // Titan League I
  48000022: 105, // Legend League
});

/** The rule in one sentence (shown with the recommendation). */
export const BONUS_METHOD =
  'Score = new stars + stars over expected (each hit’s stars minus what an average attacker gets on that same base, so ' +
  'hard targets are never penalised); a missed attack disqualifies; the top scorers get the bonuses, ties going to ' +
  'more 3★ hits, then more total destruction.';

type LeagueRef = number | string | { id?: number; name?: string } | null | undefined;

/** Bonus base of a league (15v15), or undefined when the league is unknown / has no CWL bonus (Unranked). */
export function bonusBase(league: LeagueRef): number | undefined {
  const id = resolveLeague(league)?.id;
  if (id === undefined) return undefined;
  return BASE_RANGES.find(([from, to]) => id >= from && id <= to)?.[2];
}

/** League medals per bonus, or undefined when unknown for the league. */
export function bonusMedals(league: LeagueRef): number | undefined {
  const id = resolveLeague(league)?.id;
  return id === undefined ? undefined : BONUS_MEDALS[id];
}

export interface BonusInput {
  /** The season to recommend for (normally the current one). */
  season: Season;
  /** Dataset containing that season (buildDataset over the merged seasons). */
  ds: Dataset;
  /** Player summaries (names; `inClan === false` disqualifies). */
  players: PlayerSummary[];
  model: RatingModel;
  /** The season's standings (our `wins`); without them wins are tallied from the season's ended wars. */
  standings?: Standings;
  clanTag: Tag;
  /** League id / name / `{ id, name }` (default: season.league). */
  league?: LeagueRef;
  /**
   * The season has ended and every war of it is stored: the bonus count is final. Pass false while wars are missing
   * (and say so with `incomplete`).
   */
  final: boolean;
  /**
   * The season has ended but wars are missing from the stored data (Standings.partial): the recommendation is marked
   * `partial` with a "Data incomplete" note, and is not final. `missing` = group wars not stored, when known.
   */
  incomplete?: { missing?: number; ourMissing?: number };
}

interface Tally {
  tag: Tag;
  name: string;
  attacks: number;
  stars: number;
  newStars: number;
  triples: number;
  destruction: number;
  expected: number;
  missedRounds: number[];
}

type Candidate = BonusRecommendation['candidates'][number];

const round2 = (x: number) => Math.round(x * 100) / 100;
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** "+1.6" / "−0.4" (one decimal; ±0.0 shows as "+0.0"). */
function signed1(x: number): string {
  const v = Math.round(x * 10) / 10;
  return v < 0 ? `−${Math.abs(v).toFixed(1)}` : `+${v.toFixed(1)}`;
}

/** Our war wins so far: from the standings row when given, else from the season's ENDED wars. */
function winsSoFar(season: Season, clanTag: Tag, standings: Standings | undefined): number {
  const row = standings?.rows.find((r) => r.clanTag === clanTag);
  if (row) return row.wins;
  const seen = new Set<Tag>();
  let wins = 0;
  for (const w of season.wars) {
    if (w.state !== 'warEnded' || seen.has(w.warTag)) continue;
    const side = w.sides[0].tag === clanTag ? 0 : w.sides[1].tag === clanTag ? 1 : null;
    if (side === null) continue;
    seen.add(w.warTag);
    if (warOutcome(w).winner === side) wins++;
  }
  return wins;
}

type Ranked = Candidate & { destruction: number; rawScore: number };

/**
 * Ranking: score (as shown, 2 decimals), then 3★ hits, then total destruction; then the unrounded score and the tag
 * (deterministic).
 */
function compareCandidates(a: Ranked, b: Ranked): number {
  return (
    b.score - a.score ||
    b.triples - a.triples ||
    b.destruction - a.destruction ||
    b.rawScore - a.rawScore ||
    a.tag.localeCompare(b.tag)
  );
}

/** Bonus recommendation for one season (see the file comment for the rule). */
export function computeBonusRecommendation(input: BonusInput): BonusRecommendation {
  const clanTag = normalizeTag(input.clanTag);
  const seasonId = input.season.id;
  const league = input.league !== undefined && input.league !== null ? input.league : input.season.league;
  const base = bonusBase(league) ?? UNKNOWN_LEAGUE_BONUS_BASE;
  const wins = winsSoFar(input.season, clanTag, input.standings);
  const count = base + wins;
  const medalsEach = bonusMedals(league);

  const summaries = new Map(input.players.map((p) => [p.tag, p]));
  const avg = attackPredictor(input.model).avg;
  const tallies = new Map<Tag, Tally>();
  const tally = (tag: Tag, name: string): Tally => {
    let t = tallies.get(tag);
    if (!t) {
      t = { tag, name, attacks: 0, stars: 0, newStars: 0, triples: 0, destruction: 0, expected: 0, missedRounds: [] };
      tallies.set(tag, t);
    }
    return t;
  };
  // ds.attacks / ds.missed are chronological, so the last name seen is the latest.
  for (const a of input.ds.attacks) {
    if (a.season !== seasonId || a.attackerClan !== clanTag) continue;
    const t = tally(a.attackerTag, a.attackerName);
    t.name = a.attackerName;
    t.attacks++;
    t.stars += a.stars;
    t.newStars += a.newStars;
    if (a.stars === 3) t.triples++;
    t.destruction += a.destruction;
    t.expected += expectedStars(avg(a));
  }
  for (const m of input.ds.missed) {
    if (m.season !== seasonId || m.clanTag !== clanTag) continue;
    tally(m.playerTag, m.playerName).missedRounds.push(m.round);
  }

  const ranked: Ranked[] = [...tallies.values()].map((t) => {
    const soe = t.stars - t.expected;
    const missed = t.missedRounds.length;
    const summary = summaries.get(t.tag);
    const reasons: string[] = [];
    if (missed) {
      const rounds = [...new Set(t.missedRounds)].sort((a, b) => a - b).map((r) => `R${r}`);
      reasons.push(`missed ${plural(missed, 'attack')} (${rounds.join(', ')})`);
    }
    if (summary?.inClan === false) reasons.push('no longer in the clan');
    const c: Ranked = {
      tag: t.tag,
      name: summary?.name ?? t.name,
      score: round2(t.newStars + soe),
      newStars: t.newStars,
      attacks: t.attacks,
      triples: t.triples,
      starsOverExpected: round2(soe),
      missed,
      recommended: false,
      reason: `${t.newStars} new ★, ${signed1(soe)} over expected, ${missed} missed`,
      destruction: t.destruction,
      rawScore: t.newStars + soe,
    };
    if (reasons.length) c.disqualified = reasons.join('; ');
    return c;
  });

  const eligible = ranked.filter((c) => !c.disqualified).sort(compareCandidates);
  const disqualified = ranked.filter((c) => c.disqualified).sort(compareCandidates);
  eligible.slice(0, count).forEach((c) => (c.recommended = true));
  // A cut-off decided only by the unrounded score is a coin flip for the leader: say so on both sides of it.
  const last = eligible[count - 1];
  const next = eligible[count];
  if (last && next && last.score === next.score && last.triples === next.triples && last.destruction === next.destruction) {
    last.reason += ` (level with ${isolateName(next.name)} at the cut-off)`;
    next.reason += ` (level with ${isolateName(last.name)} at the cut-off)`;
  }
  const candidates: Candidate[] = [...eligible, ...disqualified].map(({ destruction: _d, rawScore: _r, ...c }) => c);

  const out: BonusRecommendation = {
    season: seasonId,
    count,
    base,
    wins,
    ...(medalsEach !== undefined ? { medalsEach } : {}),
    final: input.final && !input.incomplete,
    method: BONUS_METHOD,
    candidates,
  };
  if (input.incomplete) {
    out.partial = true;
    out.note = incompleteNote(input.incomplete);
  }
  return out;
}

/** "Data incomplete: the season has ended, but 4 group wars (1 of ours) aren't stored yet — …". */
function incompleteNote(x: NonNullable<BonusInput['incomplete']>): string {
  const missing = x.missing && x.missing > 0 ? plural(x.missing, 'group war') : 'some wars';
  const ours = x.ourMissing && x.ourMissing > 0 ? ` (${x.ourMissing} of ours)` : '';
  const verb = x.missing === 1 ? "isn't" : "aren't";
  return `Data incomplete: the season has ended, but ${missing}${ours} ${verb} stored yet — the count (our wins) and the scores may still change, so this is not final.`;
}
