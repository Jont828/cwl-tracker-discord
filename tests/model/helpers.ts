/**
 * Helpers for the model tests: compact attack fixtures (encode/decode), a set fingerprint for the
 * real-data parity check, and the reference-fixture case types.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AttackRecord, Dataset, MatchupInput, PredictOptions, SeasonInfo } from '../../src/core/analytics/types';
import type { IrtFeature, IrtFitOptions } from '../../src/core/model/irt';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

export function loadSubsetFixture(): SubsetFixture {
  return JSON.parse(readFileSync(path.join(FIXTURES, 'irt-reference-subset.json'), 'utf8')) as SubsetFixture;
}

export function loadFullDataFixture(): FullDataFixture {
  return JSON.parse(readFileSync(path.join(FIXTURES, 'irt-reference-full.json'), 'utf8')) as FullDataFixture;
}

/** Fixture options -> fitIrtModel options (halfLife null = Infinity, as JSON cannot hold Infinity). */
export function fitOptionsOf(o: ReferenceFit['options']): IrtFitOptions {
  const out: IrtFitOptions = {};
  if (o.refSeasonIndex !== undefined) out.refSeasonIndex = o.refSeasonIndex;
  if (o.halfLife !== undefined) out.halfLife = o.halfLife === null ? Infinity : o.halfLife;
  if (o.features) out.features = o.features as IrtFeature[];
  return out;
}

/** One compact attack: [seasonIndex, round, attackerTagIdx, attackerTH, attackerRank, defenderTagIdx, defenderTH, defenderRank, teamSize, isCleanup 0/1, stars, isOurs 0/1]. */
export type CompactAttack = [number, number, number, number, number, number, number, number, number, number, number, number];
/** [index, league id, league name] */
export type CompactSeason = [number, number | null, string | null];

export interface ReferenceMatchupCase {
  label: string;
  m: MatchupInput;
  opts?: PredictOptions;
  /** Reference star distribution [p0, p1, p2, p3]. */
  dist: [number, number, number, number];
}

export interface ReferenceRatingCase {
  tag: string;
  th: number;
  skill: number;
  skillSd: number;
  xTriple: number;
  xTripleTop: number;
  xTripleLow: number;
  xTripleHigh: number;
  n: number;
  nEff: number;
}

export interface ReferenceFit {
  /** Options passed to both implementations (reference names translated by the generator). */
  options: { refSeasonIndex?: number; halfLife?: number | null; features?: string[] };
  summary: { cutpoints: number[]; gamma: Record<string, number>; refLeagueTier: number | null; iterations: number; nTheta: number; nBeta: number };
  matchups: ReferenceMatchupCase[];
  ratings: ReferenceRatingCase[];
}

/** tests/model/fixtures/irt-reference-subset.json */
export interface SubsetFixture {
  _meta: Record<string, string>;
  seasons: CompactSeason[];
  tags: string[];
  attacks: CompactAttack[];
  fits: Record<string, ReferenceFit>;
}

/** tests/model/fixtures/irt-reference-full.json */
export interface FullDataFixture {
  _meta: Record<string, string>;
  /** Chronological season selection (index = position) with the highest stored round used per season. */
  selection: { id: string; league: { id: number; name: string } | null; maxRound: number }[];
  fingerprint: { attacks: number; hash: string };
  fits: Record<string, ReferenceFit>;
}

const rankPct = (rank: number, size: number) => (size <= 1 ? 0 : (rank - 1) / (size - 1));

export function encodeAttacks(attacks: readonly AttackRecord[]): { tags: string[]; attacks: CompactAttack[] } {
  const tags: string[] = [];
  const index = new Map<string, number>();
  const id = (t: string) => {
    let i = index.get(t);
    if (i === undefined) {
      i = tags.length;
      tags.push(t);
      index.set(t, i);
    }
    return i;
  };
  return {
    tags,
    attacks: attacks.map((a) => [
      a.seasonIndex,
      a.round,
      id(a.attackerTag),
      a.attackerTH,
      a.attackerRank,
      id(a.defenderTag),
      a.defenderTH,
      a.defenderRank,
      a.teamSize,
      a.isCleanup ? 1 : 0,
      a.stars,
      a.isOurs ? 1 : 0,
    ]),
  };
}

/** Rebuild AttackRecords (model-relevant fields exact, bookkeeping fields filled with placeholders). */
export function decodeAttacks(tags: readonly string[], rows: readonly CompactAttack[]): AttackRecord[] {
  return rows.map(([seasonIndex, round, ai, aTH, aRank, di, dTH, dRank, size, cleanup, stars, ours], i) => ({
    id: `fixture:${i}`,
    season: `s${seasonIndex}`,
    seasonIndex,
    round,
    warTag: `#W${seasonIndex}R${round}`,
    warState: 'warEnded',
    teamSize: size,
    attackerClan: ours ? '#US' : '#THEM',
    defenderClan: ours ? '#THEM' : '#US',
    isOurs: ours === 1,
    attackerTag: tags[ai]!,
    attackerName: tags[ai]!,
    attackerTH: aTH,
    attackerRank: aRank,
    attackerRankPct: rankPct(aRank, size),
    defenderTag: tags[di]!,
    defenderName: tags[di]!,
    defenderTH: dTH,
    defenderRank: dRank,
    defenderRankPct: rankPct(dRank, size),
    stars,
    destruction: [20, 50, 80, 100][stars] ?? 0,
    order: i + 1,
    duration: 0,
    thDiff: dTH - aTH,
    reach: aRank - dRank,
    priorBestStars: 0,
    priorBestDestruction: 0,
    priorAttempts: cleanup,
    isCleanup: cleanup === 1,
    newStars: stars,
    sideAttackIndex: 1,
    sideOrderPct: 0,
    openBasesBefore: size,
    hardestOpenRankBefore: 1,
  }));
}

export function decodeSeasons(rows: readonly CompactSeason[]): SeasonInfo[] {
  return rows.map(([index, id, name]) => ({
    id: `s${index}`,
    index,
    state: 'ended',
    league: id !== null && name !== null ? { id, name } : undefined,
    warSize: 15,
  }));
}

/** cyrb53 string hash (deterministic, dependency-free). */
function hash53(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Order-independent fingerprint of the model inputs of a set of attacks. */
export function attackFingerprint(attacks: readonly AttackRecord[]): { attacks: number; hash: string } {
  const rows = attacks.map(
    (a) =>
      `${a.seasonIndex}|${a.attackerTag}|${a.attackerTH}|${a.attackerRankPct}|${a.defenderTag}|${a.defenderTH}|${a.defenderRankPct}|${a.isCleanup ? 1 : 0}|${a.stars}`,
  );
  rows.sort();
  return { attacks: attacks.length, hash: hash53(rows.join('\n')) };
}

/**
 * The full-data fixture's inputs from the current dataset: only the recorded seasons (by id) and rounds,
 * re-indexed by the recorded season order, so later rounds/seasons added by the data cron are ignored.
 */
export function selectFixtureData(
  ds: Dataset,
  selection: FullDataFixture['selection'],
): { attacks: AttackRecord[]; seasons: SeasonInfo[] } {
  const pos = new Map(selection.map((s, i) => [s.id, i]));
  const attacks = ds.attacks
    .filter((a) => a.warState === 'warEnded' && pos.has(a.season) && a.round <= selection[pos.get(a.season)!]!.maxRound)
    .map((a) => ({ ...a, seasonIndex: pos.get(a.season)! }));
  const seasons: SeasonInfo[] = selection.map((s, i) => ({
    id: s.id,
    index: i,
    state: 'ended',
    league: s.league ?? undefined,
    warSize: 15,
  }));
  return { attacks, seasons };
}
