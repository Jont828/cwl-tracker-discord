import { describe, expect, it } from 'vitest';
import { computePlayerSummaries, computeStatBlock, isEligiblePlayer, tripleStreaks } from '../../src/core/analytics/stats';
import { resolveThresholds } from '../../src/core/analytics/thresholds';
import { createBaselineModel, fitBaselineModel } from '../../src/core/model/baseline';
import { loadDataset } from '../helpers/data';
import { THEM, US, datasetOf, makeSeason, makeWar, stubModel } from './fixtures';

const T = resolveThresholds();

/** 3v3 war: A3 (TH18) hits up a TH, A1 hits down a TH, A2 cleans up; B1/B2 attack A1, B3 fails on A3. */
const war1 = makeWar({
  warTag: '#W1',
  round: 1,
  clan: { tag: US, members: ['#A1', '#A2', { tag: '#A3', th: 18 }] },
  opponent: { tag: THEM, name: 'Them', members: ['#B1', '#B2', { tag: '#B3', th: 18 }] },
  attacks: [
    ['#A3', '#B1', 1, 60],
    ['#B2', '#A1', 2, 80],
    ['#A1', '#B3', 3],
    ['#A2', '#B1', 3],
    ['#B1', '#A1', 3],
    ['#B3', '#A3', 0, 30],
  ],
});

describe('computeStatBlock (synthetic)', () => {
  const ds = datasetOf(makeSeason({ id: '2026-01', wars: [war1] }));
  const ours = ds.attacks.filter((a) => a.isOurs);
  const defensesOfA1 = ds.attacks.filter((a) => a.defenderClan === US && a.defenderTag === '#A1');

  it('counts results, positions and defense', () => {
    const s = computeStatBlock(ours, [], defensesOfA1, stubModel(), T, 1);
    expect(s).toMatchObject({
      wars: 1,
      attacks: 3,
      missed: 0,
      stars: 7,
      newStars: 6, // the cleanup on B1 only added 2
      triples: 2,
      twos: 0,
      ones: 1,
      zeros: 0,
      hitsUp: 1, // A3 hit a higher TH (reach 2 < reachUp, but thDiff > 0)
      hitsUpTriples: 0,
      hitsDown: 1, // A1 hit a lower TH
      hitsDownTriples: 1,
      cleanups: 1,
      zeroValueHits: 0,
      defense: { defended: 2, starsAllowed: 5, triplesAllowed: 1, avgStarsAllowed: 2.5, tripleAllowedRate: 0.5 },
    });
    expect(s.avgStars).toBeCloseTo(7 / 3, 3);
    expect(s.tripleRate).toBeCloseTo(2 / 3, 3);
    expect(s.lowRate).toBeCloseTo(1 / 3, 3);
    expect(s.avgReach).toBeCloseTo(1 / 3, 3);
    expect(s.avgThDiff).toBe(0);
    expect(s.avgOrderPct).toBeCloseTo(0.5, 6); // side attack slots 1, 2, 3 of 3
    expect(s.avgDestruction).toBeCloseTo((60 + 100 + 100) / 3, 3);
  });

  it('uses an AVERAGE attacker for expectations (attacker skill does not leak in)', () => {
    // Stub avg P(3★): A3→B1 0.2, A1→B3 0.99 (clamped), A2→B1 0.6; E[stars] = 1.6(1-p) + 3p.
    const expTriples = 0.2 + 0.99 + 0.6;
    const expStars = [0.2, 0.99, 0.6].reduce((s, p) => s + 1.6 * (1 - p) + 3 * p, 0);
    const plain = computeStatBlock(ours, [], [], stubModel(), T, 1);
    const skilled = computeStatBlock(ours, [], [], stubModel({ skills: { '#A1': 0.5, '#A2': -0.4, '#A3': 0.3 } }), T, 1);
    expect(plain.expectedTriples).toBeCloseTo(expTriples, 3);
    expect(plain.expectedStars).toBeCloseTo(expStars, 3);
    expect(plain.starsOverExpected).toBeCloseTo(7 - expStars, 3);
    expect(plain.triplesOverExpected).toBeCloseTo(2 - expTriples, 3);
    expect(skilled.expectedStars).toBe(plain.expectedStars);
  });

  it('handles empty input', () => {
    const s = computeStatBlock([], [], [], stubModel(), T, 0);
    expect(s.attacks).toBe(0);
    expect(s.avgStars).toBe(0);
    expect(s.tripleRate).toBe(0);
    expect(s.defense.avgStarsAllowed).toBe(0);
  });
});

describe('tripleStreaks', () => {
  const atk = (seasonIndex: number, round: number, stars: number) => ({ seasonIndex, round, order: 5, stars });
  it('counts consecutive 3★ attacks in chronological order', () => {
    const attacks = [atk(1, 2, 3), atk(0, 1, 3), atk(0, 2, 2), atk(0, 3, 3), atk(1, 1, 3)];
    expect(tripleStreaks(attacks, [])).toEqual({ currentTriple: 3, bestTriple: 3 });
  });
  it('counts 3★ ATTACKS: a missed attack does not break the streak unless asked to', () => {
    const attacks = [atk(0, 1, 3), atk(0, 2, 3), atk(0, 4, 3)];
    const missed = [{ seasonIndex: 0, round: 3 }];
    // The miss doesn't break the run, but is counted inside it (so a shoutout can say so).
    expect(tripleStreaks(attacks, missed)).toEqual({ currentTriple: 3, bestTriple: 3, currentMissed: 1, bestMissed: 1 });
    expect(tripleStreaks(attacks, missed, true)).toEqual({ currentTriple: 1, bestTriple: 2 });
    expect(tripleStreaks([], [])).toEqual({ currentTriple: 0, bestTriple: 0 });
    expect(tripleStreaks([], missed, true)).toEqual({ currentTriple: 0, bestTriple: 0 });
    expect(tripleStreaks([], missed)).toEqual({ currentTriple: 0, bestTriple: 0 });
    // A miss before the run, or in an earlier run that a failed hit ended, is not "in" the current run.
    const later = [atk(0, 1, 3), atk(0, 3, 1), atk(0, 4, 3), atk(0, 5, 3)];
    expect(tripleStreaks(later, [{ seasonIndex: 0, round: 2 }])).toEqual({ currentTriple: 2, bestTriple: 2 });
  });
});

describe('computePlayerSummaries (synthetic)', () => {
  const lineupOld = [{ tag: '#A1', name: 'Alpha' }, '#A2', { tag: '#A3', th: 18 }];
  const s1 = makeSeason({
    id: '2026-01',
    league: { id: 48000016, name: 'Champion League III' },
    wars: [
      war1,
      makeWar({
        warTag: '#W2',
        round: 2,
        clan: { tag: US, members: lineupOld },
        opponent: { tag: THEM, members: ['#B1', '#B2', '#B3'] },
        attacks: [
          ['#A1', '#B1', 3],
          ['#A3', '#B3', 2],
        ], // A2 missed
      }),
    ],
  });
  const s2 = makeSeason({
    id: '2026-02',
    state: 'inWar',
    league: { id: 48000017, name: 'Champion League II' },
    wars: [
      makeWar({
        warTag: '#W3',
        round: 1,
        clan: { tag: US, members: ['#A1', '#A4', '#A3'] },
        opponent: { tag: '#C', members: ['#C1', '#C2', '#C3'] },
        attacks: [
          ['#A1', '#C1', 3],
          ['#A4', '#C2', 3],
          ['#A3', '#C3', 3],
        ],
      }),
      makeWar({
        warTag: '#W4',
        round: 2,
        state: 'inWar',
        clan: { tag: US, members: [{ tag: '#A1', name: 'Alpha Renamed' }, '#A3', '#A4'] },
        opponent: { tag: '#D', members: ['#D1', '#D2', '#D3'] },
        attacks: [['#A1', '#D1', 3]], // A3/A4 have not attacked yet
      }),
    ],
  });
  const ds = datasetOf(s2, s1); // any input order
  const model = stubModel({ skills: { '#A1': 0.2, '#A2': 0, '#A3': -0.1, '#A4': 0.1 } });
  const players = computePlayerSummaries(ds, model);
  const byTag = new Map(players.map((p) => [p.tag, p]));

  it('covers only our players, sorted by xTriple', () => {
    expect(players.map((p) => p.tag)).toEqual(['#A1', '#A4', '#A2', '#A3']);
    for (let i = 1; i < players.length; i++) expect(players[i - 1]!.rating.xTriple).toBeGreaterThanOrEqual(players[i]!.rating.xTriple);
  });

  it('counts ended wars plus in-progress wars the player already attacked in', () => {
    expect(byTag.get('#A1')!.windows.all.wars).toBe(4); // W1, W2, W3 + W4 (attacked, in progress)
    expect(byTag.get('#A3')!.windows.all.wars).toBe(3); // W4 not counted: no attack yet
    expect(byTag.get('#A2')!.windows.all).toMatchObject({ wars: 2, attacks: 1, missed: 1 });
    expect(byTag.get('#A4')!.windows.all.wars).toBe(1);
  });

  it('builds windows, per-season lines, names and TH from the latest appearance', () => {
    const a1 = byTag.get('#A1')!;
    expect(a1.name).toBe('Alpha Renamed');
    expect(a1.windows.current).toMatchObject({ wars: 2, attacks: 2, triples: 2 });
    expect(a1.bySeason.map((l) => [l.season, l.league, l.stats.attacks])).toEqual([
      ['2026-01', 'Champion League III', 2],
      ['2026-02', 'Champion League II', 2],
    ]);
    expect(a1).toMatchObject({ firstSeason: '2026-01', lastSeason: '2026-02', seasonsPlayed: 2 });
    const a3 = byTag.get('#A3')!;
    expect(a3.th).toBe(19);
    expect(a3.bySeason.map((l) => l.th)).toEqual([18, 19]);
    const a2 = byTag.get('#A2')!;
    expect(a2.windows.current).toBeUndefined();
    expect(a2.windows.recent.attacks).toBe(1);
    expect(a2.streaks).toEqual({ currentTriple: 1, bestTriple: 1, currentMissed: 1 }); // 3★, then a miss (misses don't break streaks)
    expect(a2.rating.xTriple).toBeCloseTo(model.rating('#A2', 19).xTriple, 10);
  });

  it('renders windows without attacks cleanly: attacks 0, every rate 0, no NaN', () => {
    const a2 = byTag.get('#A2')!; // 2026-01 only: a 3★ and a miss
    const narrow = computePlayerSummaries(ds, model, { thresholds: { windowSeasons: 1 } }).find((p) => p.tag === '#A2')!;
    expect(narrow.windows.recent).toMatchObject({ wars: 0, attacks: 0, missed: 0, avgStars: 0, tripleRate: 0, lowRate: 0, starsOverExpected: 0 });
    // A2's season-1 line: 1 attack + 1 missed; a block with only a miss has attacks 0 and zero rates.
    const missOnly = computeStatBlock([], [{ seasonIndex: 0 } as never], [], model, T, 1);
    expect(missOnly).toMatchObject({ wars: 1, attacks: 0, missed: 1, avgStars: 0, avgDestruction: 0, tripleRate: 0, lowRate: 0, avgOrderPct: 0 });
    for (const block of [narrow.windows.recent, missOnly, a2.windows.all]) {
      expect(JSON.stringify(block)).not.toMatch(/NaN|null/);
    }
  });

  it('eligibility: current roster AND at/above the minimum TH', () => {
    expect(isEligiblePlayer({ inCurrentRoster: true, th: 19 }, 19)).toBe(true);
    expect(isEligiblePlayer({ inCurrentRoster: true, th: 18 }, 19)).toBe(false);
    expect(isEligiblePlayer({ inCurrentRoster: false, th: 19 }, 19)).toBe(false);
    expect(isEligiblePlayer({ inCurrentRoster: true, th: 18 }, 18)).toBe(true);
    expect(isEligiblePlayer({ inCurrentRoster: true, th: 19 })).toBe(true); // default: cwl.config.json (19)
    expect(isEligiblePlayer({ inCurrentRoster: true, th: 18 })).toBe(false);
  });

  it('respects windowSeasons and the current roster', () => {
    expect(byTag.get('#A2')!.inCurrentRoster).toBe(false);
    expect(byTag.get('#A3')!.inCurrentRoster).toBe(true);
    const narrow = computePlayerSummaries(ds, model, { thresholds: { windowSeasons: 1 }, currentRoster: ['#a2'] });
    const a2 = narrow.find((p) => p.tag === '#A2')!;
    expect(a2.windows.recent.attacks).toBe(0);
    expect(a2.inCurrentRoster).toBe(true);
    expect(narrow.find((p) => p.tag === '#A1')!.inCurrentRoster).toBe(false);
  });

  it('returns [] for an empty dataset', () => {
    expect(computePlayerSummaries(datasetOf(), model)).toEqual([]);
  });
});

describe('computePlayerSummaries (real data)', () => {
  const ds = loadDataset();
  const model = createBaselineModel(fitBaselineModel(ds.attacks, { fittedAt: '2026-12-08T00:00:00.000Z' }));
  const players = computePlayerSummaries(ds, model);
  const lt = players.find((p) => p.tag === '#JPYJVQYG')!;

  it('puts Lord Thanatos near the top with a long triple record', () => {
    expect(players.findIndex((p) => p.tag === '#JPYJVQYG')).toBeLessThan(3);
    expect(lt.name).toBe('Lord Thanatos');
    expect(lt.th).toBe(19);
    expect(lt.inCurrentRoster).toBe(true);
    expect(lt.streaks.bestTriple).toBeGreaterThanOrEqual(50);
    expect(lt.windows.recent.tripleRate).toBe(1);
    expect(lt.windows.current).toMatchObject({ wars: 1, attacks: 1, triples: 1 });
  });

  it('his missed attack in 2026-11-02 R2 does not break his 50+ run of 3★ attacks (it is flagged separately)', () => {
    expect(ds.missed.some((m) => m.playerTag === '#JPYJVQYG' && m.season === '2026-11-02' && m.round === 2)).toBe(true);
    expect(lt.streaks.currentTriple).toBeGreaterThanOrEqual(50);
    expect(lt.streaks.bestTriple).toBe(lt.streaks.currentTriple);
    const strict = computePlayerSummaries(ds, model, { missBreaksStreak: true }).find((p) => p.tag === '#JPYJVQYG')!;
    expect(strict.streaks.currentTriple).toBe(1);
  });

  it('adds up across players, seasons and windows', () => {
    const ourAttacks = ds.attacks.filter((a) => a.isOurs).length;
    const ourMissed = ds.missed.filter((m) => m.isOurs).length;
    expect(players.reduce((s, p) => s + p.windows.all.attacks, 0)).toBe(ourAttacks);
    expect(players.reduce((s, p) => s + p.windows.all.missed, 0)).toBe(ourMissed);
    const latest = ds.seasons.at(-1)!.id;
    for (const p of players) {
      const all = p.windows.all;
      expect(p.bySeason.reduce((s, l) => s + l.stats.attacks, 0)).toBe(all.attacks);
      expect(p.bySeason.reduce((s, l) => s + l.stats.stars, 0)).toBe(all.stars);
      expect(p.bySeason.reduce((s, l) => s + l.stats.wars, 0)).toBe(all.wars);
      expect(all.wars).toBeGreaterThanOrEqual(all.attacks + all.missed);
      expect(p.windows.recent.attacks).toBeLessThanOrEqual(all.attacks);
      expect(Math.abs(all.starsOverExpected - (all.stars - all.expectedStars))).toBeLessThan(1e-3);
      expect(p.windows.current !== undefined).toBe(p.lastSeason === latest);
      expect(p.bySeason.map((l) => l.seasonIndex)).toEqual([...p.bySeason.map((l) => l.seasonIndex)].sort((a, b) => a - b));
    }
    expect(players.filter((p) => p.inCurrentRoster).length).toBeGreaterThanOrEqual(15);
  });

  it('difficulty-adjusts: the clan as a whole is close to expectation, not trivially zero', () => {
    const soe = players.reduce((s, p) => s + p.windows.all.starsOverExpected, 0);
    const n = players.reduce((s, p) => s + p.windows.all.attacks, 0);
    expect(Math.abs(soe / n)).toBeLessThan(0.3);
    const spread = players.filter((p) => p.windows.all.attacks >= 30).map((p) => p.windows.all.starsOverExpected / p.windows.all.attacks);
    expect(Math.max(...spread) - Math.min(...spread)).toBeGreaterThan(0.2);
  });
});
