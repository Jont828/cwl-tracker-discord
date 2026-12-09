import { describe, expect, it } from 'vitest';
import {
  BONUS_MEDALS,
  BONUS_METHOD,
  bonusBase,
  bonusMedals,
  computeBonusRecommendation,
  UNKNOWN_LEAGUE_BONUS_BASE,
  type BonusInput,
} from '../src/core/analytics/bonus';
import { buildDataset } from '../src/core/analytics/dataset';
import { computeStandings } from '../src/core/analytics/standings';
import type { MatchupInput, PlayerSummary, RatingModel, StarDist } from '../src/core/analytics/types';
import { createModel, fitModel } from '../src/core/model';
import { isolateName as iso } from '../src/core/text';
import type { Season } from '../src/core/types';
import { makeSeason, makeWar, THEM, US, type AttackInput } from './analytics/fixtures';
import { loadSeasons, OUR_CLAN } from './helpers/data';

const CHAMPION_3 = { id: 48000016, name: 'Champion League III' };
const BRONZE_1 = { id: 48000003, name: 'Bronze League I' };

/** Average-attacker star distributions by defender (expected stars in the comments). */
const DIST: Record<string, StarDist> = {
  '#H': [0.1, 0.2, 0.4, 0.3], // hard: 1.9
  '#E1': [0, 0, 0.1, 0.9], // easy: 2.9
  '#E2': [0, 0, 0.1, 0.9],
  '#E3': [0, 0, 0.1, 0.9],
  '#E4': [0, 0, 0.1, 0.9],
  '#ONE': [0, 1, 0, 0], // 1.0
  '#TRI': [0, 0, 0, 1], // 3.0
  '#TW1': [0, 0, 1, 0], // 2.0
  '#TW2': [0, 0, 1, 0], // 2.0
};

/** Model with a fixed average-attacker distribution per defender. */
function fixedModel(dists: Record<string, StarDist> = DIST): RatingModel {
  return {
    params: { kind: 'fixed', version: 1, fittedAt: '2026-12-08T00:00:00.000Z', latestSeasonIndex: 0 },
    predict: (m: MatchupInput) => dists[m.defenderTag ?? ''] ?? [0.05, 0.1, 0.25, 0.6],
    rating: (tag, th) => ({
      tag,
      th,
      skill: 0,
      skillSd: 0.3,
      xTriple: 0.7,
      xTripleTop: 0.6,
      xTripleLow: 0.6,
      xTripleHigh: 0.8,
      nEff: 10,
      n: 10,
      confidence: 'medium',
    }),
    knowsAttacker: () => true,
  };
}

const war = (warTag: string, round: number, ours: string[], theirs: string[], attacks: AttackInput[]) =>
  makeWar({ warTag, round, clan: { tag: US, members: ours }, opponent: { tag: THEM, members: theirs }, attacks });

function input(season: Season, over: Partial<BonusInput> = {}): BonusInput {
  return {
    season,
    ds: buildDataset([season], US),
    players: [],
    model: fixedModel(),
    clanTag: US,
    final: season.state === 'ended',
    ...over,
  };
}

/**
 * One won war: A 3★ the hard base, B 3★ an easy one, C 2★ an easy one, D misses.
 * Scores: A 3 + (3 − 1.9) = 4.1, B 3 + 0.1 = 3.1, C 2 − 0.9 = 1.1.
 */
const basic = makeSeason({
  id: 'S1',
  league: CHAMPION_3,
  wars: [
    war('#W1', 1, ['#A', '#B', '#C', '#D'], ['#H', '#E1', '#E2', '#E3'], [
      ['#A', '#H', 3, 100],
      ['#H', '#A', 1, 40],
      ['#B', '#E1', 3, 100],
      ['#C', '#E2', 2, 80],
    ]),
  ],
});

describe('computeBonusRecommendation — synthetic', () => {
  const rec = computeBonusRecommendation(input(basic));
  const byTag = new Map(rec.candidates.map((c) => [c.tag, c]));

  it('counts bonuses as league base + war wins and knows the medals per bonus', () => {
    expect(rec).toMatchObject({ season: 'S1', base: 4, wins: 1, count: 5, medalsEach: 87, final: true, method: BONUS_METHOD });
  });

  it('scores new stars + stars over an average attacker on the same bases', () => {
    expect(rec.candidates.map((c) => c.tag)).toEqual(['#A', '#B', '#C', '#D']);
    expect(byTag.get('#A')).toMatchObject({ score: 4.1, newStars: 3, attacks: 1, triples: 1, starsOverExpected: 1.1, missed: 0 });
    expect(byTag.get('#B')).toMatchObject({ score: 3.1, starsOverExpected: 0.1 });
    expect(byTag.get('#C')).toMatchObject({ score: 1.1, newStars: 2, triples: 0, starsOverExpected: -0.9 });
    expect(byTag.get('#A')!.reason).toBe('3 new ★, +1.1 over expected, 0 missed');
    expect(byTag.get('#C')!.reason).toBe('2 new ★, −0.9 over expected, 0 missed');
  });

  it('never penalises a hard target: the same result on a harder base scores higher', () => {
    const s = makeSeason({
      id: 'S2',
      league: CHAMPION_3,
      wars: [war('#W2', 1, ['#P', '#Q'], ['#H', '#E1'], [['#P', '#H', 2, 85], ['#Q', '#E1', 2, 85]])],
    });
    const r = computeBonusRecommendation(input(s));
    expect(r.candidates.map((c) => [c.tag, c.score])).toEqual([
      ['#P', 2.1],
      ['#Q', 1.1],
    ]);
  });

  it('disqualifies a missed attack, naming the round, and never recommends that player', () => {
    expect(byTag.get('#D')).toMatchObject({ attacks: 0, missed: 1, recommended: false, disqualified: 'missed 1 attack (R1)' });
    expect(rec.candidates.filter((c) => c.recommended).map((c) => c.tag)).toEqual(['#A', '#B', '#C']);
    // A missed attack outweighs any score.
    const s = makeSeason({
      id: 'S3',
      league: CHAMPION_3,
      wars: [
        war('#W3', 1, ['#A', '#B'], ['#H', '#E1'], [['#A', '#H', 3], ['#B', '#E1', 1]]),
        war('#W4', 2, ['#A', '#B'], ['#H', '#E1'], [['#B', '#E1', 1]]),
      ],
    });
    const r = computeBonusRecommendation(input(s));
    expect(r.candidates.map((c) => [c.tag, c.recommended, c.disqualified])).toEqual([
      ['#B', true, undefined],
      ['#A', false, 'missed 1 attack (R2)'],
    ]);
  });

  it('disqualifies players who left the clan (when membership is known)', () => {
    const players = [{ tag: '#A', name: 'Alpha', inClan: false }, { tag: '#B', name: 'Bravo', inClan: true }] as PlayerSummary[];
    const r = computeBonusRecommendation(input(basic, { players }));
    expect(r.candidates.find((c) => c.tag === '#A')).toMatchObject({ name: 'Alpha', recommended: false, disqualified: 'no longer in the clan' });
    expect(r.candidates.find((c) => c.tag === '#B')).toMatchObject({ name: 'Bravo', recommended: true });
    // Unknown membership (no summary / inClan undefined) is not a reason.
    expect(r.candidates.find((c) => c.tag === '#C')!.disqualified).toBeUndefined();
  });

  it('breaks ties by 3★ hits, then total destruction', () => {
    const s = makeSeason({
      id: 'S4',
      league: CHAMPION_3,
      wars: [
        war('#W5', 1, ['#P', '#Q', '#R', '#S'], ['#TRI', '#ONE', '#TW1', '#TW2'], [
          ['#Q', '#ONE', 2, 90], // 2 + (2 − 1) = 3, no triple
          ['#P', '#TRI', 3, 100], // 3 + (3 − 3) = 3, one triple
          ['#S', '#TW2', 2, 70], // 2 + 0 = 2
          ['#R', '#TW1', 2, 95], // 2 + 0 = 2, more destruction
        ]),
      ],
    });
    const r = computeBonusRecommendation(input(s));
    expect(r.candidates.map((c) => [c.tag, c.score])).toEqual([
      ['#P', 3],
      ['#Q', 3],
      ['#R', 2],
      ['#S', 2],
    ]);
  });

  it('recommends only the top `count`, and says when the cut-off is a dead heat', () => {
    // Bronze League I: base 1; a lost war adds nothing -> 1 bonus.
    const s = makeSeason({
      id: 'S5',
      league: BRONZE_1,
      wars: [
        war('#W6', 1, ['#P', '#Q', '#R'], ['#E1', '#E2', '#E3'], [
          ['#P', '#E1', 3, 100],
          ['#Q', '#E2', 3, 100],
          ['#R', '#E3', 1, 40],
          ['#E1', '#P', 3],
          ['#E2', '#Q', 3],
          ['#E3', '#R', 3],
        ]),
      ],
    });
    const r = computeBonusRecommendation(input(s));
    expect(r).toMatchObject({ base: 1, wins: 0, count: 1 });
    expect(r.medalsEach).toBeUndefined();
    expect(r.candidates.map((c) => [c.tag, c.recommended])).toEqual([
      ['#P', true],
      ['#Q', false],
      ['#R', false],
    ]);
    // The other player's name is bidi-isolated inside the sentence.
    expect(r.candidates[0]!.reason).toBe(`3 new ★, +0.1 over expected, 0 missed (level with ${iso('Q')} at the cut-off)`);
    expect(r.candidates[1]!.reason).toContain(`(level with ${iso('P')} at the cut-off)`);
    expect(r.candidates[2]!.reason).not.toContain('cut-off');
  });

  it('takes wins from the standings when given, else from the ended wars (ties and losses add none)', () => {
    const s = makeSeason({
      id: 'S6',
      league: CHAMPION_3,
      state: 'inWar',
      wars: [
        war('#W7', 1, ['#P'], ['#E1'], [['#P', '#E1', 3]]), // win
        war('#W8', 2, ['#P'], ['#E2'], [['#P', '#E2', 2, 80], ['#E2', '#P', 3]]), // loss
        war('#W9', 3, ['#P'], ['#E3'], [['#P', '#E3', 3, 100], ['#E3', '#P', 3, 100]]), // tie
        { ...war('#W10', 4, ['#P'], ['#E4'], [['#P', '#E4', 3]]), state: 'inWar' as const }, // not over yet
      ],
    });
    const r = computeBonusRecommendation(input(s, { final: false }));
    expect(r).toMatchObject({ wins: 1, count: 5, final: false });
    // In-progress attacks count toward the score already (3 + 2 + 3 + 3 new stars).
    expect(r.candidates[0]).toMatchObject({ tag: '#P', attacks: 4, newStars: 11 });
    const standings = computeStandings(s, US, { simulate: false });
    expect(computeBonusRecommendation(input(s, { standings })).wins).toBe(standings.rows.find((x) => x.clanTag === US)!.wins);
  });

  it('falls back to a base of 4 for an unknown league and accepts ids, names and objects', () => {
    const noLeague = { ...basic, league: undefined };
    expect(computeBonusRecommendation(input(noLeague))).toMatchObject({ base: UNKNOWN_LEAGUE_BONUS_BASE, count: 5 });
    expect(computeBonusRecommendation(input(noLeague)).medalsEach).toBeUndefined();
    expect(computeBonusRecommendation(input(basic, { league: 'Titan League II' }))).toMatchObject({ base: 5, medalsEach: 99 });
    expect(computeBonusRecommendation(input(basic, { league: 48000022 }))).toMatchObject({ base: 6, count: 7, medalsEach: 105 });
  });

  it('an ended season with wars missing is not final: partial, with a "Data incomplete" note', () => {
    const done = computeBonusRecommendation(input(basic, { final: true }));
    expect(done.final).toBe(true);
    expect(done.partial).toBeUndefined();
    expect(done.note).toBeUndefined();
    const r = computeBonusRecommendation(input(basic, { final: true, incomplete: { missing: 4, ourMissing: 1 } }));
    expect(r).toMatchObject({ final: false, partial: true, count: done.count, wins: done.wins });
    expect(r.note).toBe(
      "Data incomplete: the season has ended, but 4 group wars (1 of ours) aren't stored yet — the count (our wins) and the scores may still change, so this is not final.",
    );
    expect(computeBonusRecommendation(input(basic, { final: true, incomplete: { missing: 1 } })).note).toMatch(/^Data incomplete: the season has ended, but 1 group war isn't stored yet — /);
    expect(computeBonusRecommendation(input(basic, { final: true, incomplete: {} })).note).toMatch(/^Data incomplete: the season has ended, but some wars aren't stored yet — /);
    // Same ranking either way: only the status changes.
    expect(r.candidates).toEqual(done.candidates);
  });

  it('is empty before anyone attacks, and deterministic', () => {
    const empty = makeSeason({ id: 'S7', league: CHAMPION_3, state: 'preparation', wars: [] });
    expect(computeBonusRecommendation(input(empty, { final: false }))).toMatchObject({ count: 4, wins: 0, candidates: [] });
    expect(JSON.stringify(computeBonusRecommendation(input(basic)))).toBe(JSON.stringify(rec));
  });
});

describe('bonus tables', () => {
  it('league base per 15v15 tier', () => {
    const cases: [string, number | undefined][] = [
      ['Unranked', undefined],
      ['Bronze League III', 1],
      ['Silver League I', 1],
      ['Gold League III', 2],
      ['Crystal League I', 2],
      ['Master League III', 3],
      ['Master League I', 3],
      ['Champion League III', 4],
      ['Champion League I', 4],
      ['Titan League III', 5],
      ['Titan League I', 5],
      ['Legend League', 6],
      ['Nonsense League', undefined],
    ];
    expect(cases.map(([name]) => [name, bonusBase(name)])).toEqual(cases);
    expect(bonusBase({ id: 48000017 })).toBe(4);
    expect(bonusBase(undefined)).toBeUndefined();
  });

  it('medals per bonus from Master League I up', () => {
    expect([
      'Master League II',
      'Master League I',
      'Champion League III',
      'Champion League II',
      'Champion League I',
      'Titan League III',
      'Titan League II',
      'Titan League I',
      'Legend League',
    ].map((n) => bonusMedals(n))).toEqual([undefined, 84, 87, 90, 93, 96, 99, 102, 105]);
    expect(Object.keys(BONUS_MEDALS)).toHaveLength(8);
  });
});

describe('computeBonusRecommendation — real history', () => {
  const seasons = loadSeasons();
  const ds = buildDataset(seasons, OUR_CLAN);
  const model = createModel(fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: '2026-12-08T23:30:00.000Z' }));
  const forSeason = (id: string) => {
    const season = seasons.find((s) => s.id === id)!;
    return computeBonusRecommendation({
      season,
      ds,
      players: [],
      model,
      standings: computeStandings(season, OUR_CLAN, { simulate: false }),
      clanTag: OUR_CLAN,
      final: season.state === 'ended',
    });
  };

  it('2026-12 (Champion League III, 3 wins after 5 rounds): Andrew, Rubicant and Mattada lead; nobody with a miss', () => {
    const rec = forSeason('2026-12-01');
    expect(rec).toMatchObject({ base: 4, wins: 3, count: 7, medalsEach: 87, final: false });
    const top = rec.candidates.slice(0, 5).map((c) => c.name);
    expect(top[0]).toBe('Andrew');
    expect(top).toEqual(expect.arrayContaining(['Andrew', 'Rubicant', 'Mattada']));
    const picks = rec.candidates.filter((c) => c.recommended);
    expect(picks).toHaveLength(7);
    expect(picks.every((c) => c.missed === 0 && !c.disqualified)).toBe(true);
    expect(rec.candidates.filter((c) => c.missed > 0).every((c) => !c.recommended && c.disqualified)).toBe(true);
    for (const c of rec.candidates) expect(Math.abs(c.score - (c.newStars + c.starsOverExpected))).toBeLessThan(0.011);
    // Everyone who attacked for us this season is a candidate.
    const attackers = new Set(ds.attacks.filter((a) => a.isOurs && a.season === '2026-12-01').map((a) => a.attackerTag));
    expect(new Set(rec.candidates.map((c) => c.tag))).toEqual(attackers);
  });

  it('2026-11 (Champion League II, ended): final, 6 bonuses, the players who missed are out', () => {
    const rec = forSeason('2026-11-02');
    expect(rec).toMatchObject({ base: 4, wins: 2, count: 6, medalsEach: 90, final: true });
    const missed = rec.candidates.filter((c) => c.missed > 0);
    expect(missed.map((c) => c.name).sort()).toEqual(['Clearly', 'Lord Thanatos']);
    expect(missed.every((c) => !c.recommended && /^missed 1 attack \(R\d\)$/.test(c.disqualified ?? ''))).toBe(true);
    expect(rec.candidates.filter((c) => c.recommended)).toHaveLength(6);
  });
});
