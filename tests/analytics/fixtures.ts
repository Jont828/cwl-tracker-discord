/**
 * Synthetic fixtures for the analytics tests: compact war/season builders (normalized types) and a
 * controllable stub RatingModel so each flag rule can be exercised with known probabilities.
 */
import { buildDataset } from '../../src/core/analytics/dataset';
import type { Dataset, MatchupInput, PlayerRating, PredictOptions, RatingModel, StarDist } from '../../src/core/analytics/types';
import type { GroupState, Season, Tag, War, WarMember, WarSide, WarState } from '../../src/core/types';

/** Our clan in synthetic data (tags avoid the letter O, which normalizeTag maps to 0). */
export const US = '#US';
export const THEM = '#THEM';

export type MemberInput = string | { tag: string; th?: number; name?: string };

export interface SideInput {
  tag: string;
  name?: string;
  /** Lineup in rank order (index 0 = rank 1). */
  members: MemberInput[];
  /** Default TH for members given as plain tags (default 19). */
  th?: number;
  /** Override computed totals (default: from the attacks). */
  stars?: number;
  destruction?: number;
  attacksUsed?: number;
}

/** [attackerTag, defenderTag, stars, destruction?] — listed in global attack order. */
export type AttackInput = [attacker: string, defender: string, stars: number, destruction?: number];

const defaultDestruction = (stars: number) => [25, 55, 80, 100][stars] ?? 0;

export function makeWar(spec: {
  warTag: string;
  round?: number;
  state?: WarState;
  season?: string;
  teamSize?: number;
  clan: SideInput;
  opponent: SideInput;
  attacks?: AttackInput[];
}): War {
  const buildSide = (s: SideInput): WarSide => ({
    tag: s.tag,
    name: s.name ?? s.tag.slice(1),
    stars: 0,
    destruction: 0,
    attacksUsed: 0,
    members: s.members.map((m, i): WarMember => {
      const tag = typeof m === 'string' ? m : m.tag;
      return {
        tag,
        name: (typeof m === 'string' ? undefined : m.name) ?? tag.slice(1),
        th: (typeof m === 'string' ? undefined : m.th) ?? s.th ?? 19,
        mapPosition: i + 1,
        rank: i + 1,
        attacks: [],
      };
    }),
  });
  const sides: [WarSide, WarSide] = [buildSide(spec.clan), buildSide(spec.opponent)];
  (spec.attacks ?? []).forEach(([by, on, stars, destruction], i) => {
    const member = sides[0].members.find((m) => m.tag === by) ?? sides[1].members.find((m) => m.tag === by);
    if (!member) throw new Error(`attacker ${by} not in war ${spec.warTag}`);
    member.attacks.push({ attackerTag: by, defenderTag: on, stars, destruction: destruction ?? defaultDestruction(stars), order: i + 1, duration: 120 });
  });
  sides.forEach((side, i) => {
    const input = i === 0 ? spec.clan : spec.opponent;
    const enemy = sides[i === 0 ? 1 : 0];
    const best = new Map<Tag, { stars: number; destruction: number }>();
    let used = 0;
    for (const m of side.members) {
      for (const a of m.attacks) {
        used++;
        const b = best.get(a.defenderTag) ?? { stars: 0, destruction: 0 };
        best.set(a.defenderTag, { stars: Math.max(b.stars, a.stars), destruction: Math.max(b.destruction, a.destruction) });
      }
    }
    side.stars = input.stars ?? [...best.values()].reduce((s, b) => s + b.stars, 0);
    side.destruction = input.destruction ?? [...best.values()].reduce((s, b) => s + b.destruction, 0) / Math.max(1, enemy.members.length);
    side.attacksUsed = input.attacksUsed ?? used;
  });
  return {
    warTag: spec.warTag,
    season: spec.season ?? 'S',
    round: spec.round ?? 1,
    state: spec.state ?? 'warEnded',
    teamSize: spec.teamSize ?? Math.max(sides[0].members.length, sides[1].members.length),
    attacksPerMember: 1,
    sides,
  };
}

/** Score-only war (no members/attacks) for standings tests. */
export function scoreWar(
  warTag: string,
  round: number,
  a: [tag: string, stars: number, destruction: number],
  b: [tag: string, stars: number, destruction: number],
  state: WarState = 'warEnded',
  extra: { attacksUsed?: [number, number]; teamSize?: number } = {},
): War {
  const side = ([tag, stars, destruction]: [string, number, number], used: number): WarSide => ({
    tag,
    name: tag.slice(1),
    stars,
    destruction,
    attacksUsed: used,
    members: [],
  });
  const teamSize = extra.teamSize ?? 15;
  return {
    warTag,
    season: 'S',
    round,
    state,
    teamSize,
    attacksPerMember: 1,
    sides: [side(a, extra.attacksUsed?.[0] ?? teamSize), side(b, extra.attacksUsed?.[1] ?? teamSize)],
  };
}

export function makeSeason(spec: {
  id: string;
  wars: War[];
  state?: GroupState;
  league?: { id: number; name: string };
  /** Number of rounds in the schedule (default 7). */
  rounds?: number;
  clans?: { tag: string; name?: string }[];
  startTime?: string;
}): Season {
  const wars = spec.wars.map((w) => ({ ...w, season: spec.id }));
  const seen = new Map<Tag, string>();
  for (const w of wars) for (const s of w.sides) if (!seen.has(s.tag)) seen.set(s.tag, s.name);
  const clans = (spec.clans ?? [...seen].map(([tag, name]) => ({ tag, name }))).map((c) => ({
    tag: c.tag,
    name: c.name ?? seen.get(c.tag) ?? c.tag.slice(1),
    roster: [],
  }));
  const roundCount = spec.rounds ?? 7;
  return {
    id: spec.id,
    state: spec.state ?? 'ended',
    league: spec.league,
    warSize: wars[0]?.teamSize ?? 0,
    startTime: spec.startTime ?? (/^\d{4}-\d{2}/.test(spec.id) ? `${spec.id.slice(0, 7)}-01T00:00:00.000Z` : undefined),
    clans,
    rounds: Array.from({ length: roundCount }, (_, i) => ({
      warTags: wars.filter((w) => w.round === i + 1).map((w) => w.warTag),
    })),
    wars,
    source: 'clashking',
    fetchedAt: '2026-12-08T00:00:00.000Z',
  };
}

export function datasetOf(...seasons: Season[]): Dataset {
  return buildDataset(seasons, US);
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export interface StubModelOptions {
  /** Additive shift on P(3★) per attacker (attacker effect). */
  skills?: Record<Tag, number>;
  confidence?: Record<Tag, PlayerRating['confidence']>;
  /** Average-attacker P(3★) for a matchup. Default: 0.7 - 0.3·thDiff + 0.2·(defenderRankPct - attackerRankPct). */
  base?: (m: MatchupInput) => number;
}

/** Deterministic RatingModel: P(3★) = base(m) + skill (when the attacker effect is on); the rest split 10/20/70. */
export function stubModel(opts: StubModelOptions = {}): RatingModel & { calls: { m: MatchupInput; o?: PredictOptions }[] } {
  const base =
    opts.base ?? ((m: MatchupInput) => 0.7 - 0.3 * (m.defenderTH - m.attackerTH) + 0.2 * (m.defenderRankPct - m.attackerRankPct));
  const calls: { m: MatchupInput; o?: PredictOptions }[] = [];
  const p3 = (m: MatchupInput, o?: PredictOptions) => {
    const skill = o?.attackerEffect !== false && m.attackerTag ? (opts.skills?.[m.attackerTag] ?? 0) : 0;
    return clamp(base(m) + skill, 0.01, 0.99);
  };
  const predict = (m: MatchupInput, o?: PredictOptions): StarDist => {
    calls.push({ m, o });
    const p = p3(m, o);
    const r = 1 - p;
    return [r * 0.1, r * 0.2, r * 0.7, p];
  };
  return {
    calls,
    params: { kind: 'stub', version: 1, fittedAt: '2026-12-08T00:00:00.000Z', latestSeasonIndex: 0 },
    predict,
    rating(tag, th) {
      const mid = p3({ attackerTag: tag, attackerTH: th, attackerRankPct: 0.5, defenderTH: th, defenderRankPct: 0.5 });
      const top = p3({ attackerTag: tag, attackerTH: th, attackerRankPct: 0.5, defenderTH: th, defenderRankPct: 0.1 });
      const known = opts.skills?.[tag] !== undefined;
      return {
        tag,
        th,
        skill: opts.skills?.[tag] ?? 0,
        skillSd: 0.3,
        xTriple: mid,
        xTripleTop: top,
        xTripleLow: clamp(mid - 0.1, 0, 1),
        xTripleHigh: clamp(mid + 0.1, 0, 1),
        nEff: known ? 30 : 0,
        n: known ? 30 : 0,
        confidence: opts.confidence?.[tag] ?? (known ? 'high' : 'low'),
      };
    },
    knowsAttacker: (tag) => opts.skills?.[tag] !== undefined,
  };
}
