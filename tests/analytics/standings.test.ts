import { describe, expect, it } from 'vitest';
import {
  computeStandings,
  likelihood,
  maxRemainingGain,
  mulberry32,
  ordinal,
  raceStatus,
  warOutcome,
} from '../../src/core/analytics/standings';
import type { Standings } from '../../src/core/analytics/types';
import { isolateName as iso } from '../../src/core/text';
import { loadSeasons } from '../helpers/data';
import { makeSeason, scoreWar } from './fixtures';

const CLANS = ['#A', '#B', '#C', '#D'].map((tag) => ({ tag, name: `Clan ${tag.slice(1)}` }));
const row = (st: Standings, tag: string) => st.rows.find((r) => r.clanTag === tag)!;
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);

describe('warOutcome', () => {
  it('decides on stars, then destruction; exact tie is null', () => {
    expect(warOutcome(scoreWar('#W', 1, ['#A', 40, 90], ['#B', 38, 99]))).toEqual({ winner: 0 });
    expect(warOutcome(scoreWar('#W', 1, ['#A', 40, 90], ['#B', 40, 90.5]))).toEqual({ winner: 1 });
    expect(warOutcome(scoreWar('#W', 1, ['#A', 40, 90], ['#B', 40, 90]))).toEqual({ winner: null });
  });
});

describe('computeStandings (synthetic)', () => {
  // 4 clans, 3 rounds. R1: A beats B, C ties D exactly. R2: C beats A on destruction, D beats B. R3: A beats D, B ties C.
  const full = makeSeason({
    id: '2026-01',
    rounds: 3,
    clans: CLANS,
    league: { id: 48000016, name: 'Champion League III' },
    wars: [
      scoreWar('#R1A', 1, ['#A', 40, 95], ['#B', 37, 90]),
      scoreWar('#R1B', 1, ['#C', 35, 88], ['#D', 35, 88]),
      scoreWar('#R2A', 2, ['#A', 38, 92], ['#C', 38, 93]),
      scoreWar('#R2B', 2, ['#B', 30, 80], ['#D', 33, 85]),
      scoreWar('#R3A', 3, ['#A', 45, 100], ['#D', 20, 70]),
      scoreWar('#R3B', 3, ['#B', 39, 96], ['#C', 39, 96]),
    ],
  });

  it('tallies ended wars with +10 per win and no bonus for ties', () => {
    const st = computeStandings(full, '#A', { simulate: false });
    expect(st.rows.map((r) => [r.clanTag, r.rank, r.wins, r.losses, r.ties, r.stars, r.bonusStars, r.totalStars])).toEqual([
      ['#A', 1, 2, 1, 0, 123, 20, 143],
      ['#C', 2, 1, 0, 2, 112, 10, 122],
      ['#B', 3, 0, 2, 1, 106, 0, 106],
      ['#D', 4, 1, 1, 1, 88, 10, 98],
    ]);
    expect(row(st, '#A').destruction).toBeCloseTo(287, 6);
    expect(st.roundsCompleted).toBe(3);
    expect(st.rows.every((r) => r.remainingWars === 0 && r.warsPlayed === 3)).toBe(true);
    expect(st.ourRank).toBe(1);
    // Champion League III in the January 2026 edition (pre-2026-05 table): 1 up, 2 down.
    expect(st).toMatchObject({ season: '2026-01', promotionSpots: 1, demotionSpots: 2 });
    expect(st.rows.every((r) => r.promotionChance === undefined && r.projectedTotalStars === undefined)).toBe(true);
  });

  it('uses the league rule of the season’s CWL edition', () => {
    const at = (startTime: string) => computeStandings({ ...full, startTime }, '#A', { simulate: false });
    expect([at('2026-07-01T22:10:50.000Z').promotionSpots, at('2026-07-01T22:10:50.000Z').demotionSpots]).toEqual([2, 2]);
    expect([at('2026-12-01T23:23:23.000Z').promotionSpots, at('2026-12-01T23:23:23.000Z').demotionSpots]).toEqual([1, 2]);
    // No startTime: the season id is the edition.
    expect(computeStandings({ ...full, id: '2026-08', startTime: undefined }, '#A', { simulate: false }).promotionSpots).toBe(2);
    expect(computeStandings(full, '#A', { simulate: false, promotionSpots: 3 }).promotionSpots).toBe(3);
  });

  it('breaks equal total stars on destruction', () => {
    const s = makeSeason({
      id: '2026-01',
      rounds: 3,
      clans: CLANS,
      state: 'inWar',
      wars: [scoreWar('#W1', 1, ['#A', 30, 80], ['#B', 20, 70]), scoreWar('#W2', 1, ['#C', 30, 85], ['#D', 25, 75])],
    });
    const st = computeStandings(s, '#A', { simulate: false });
    expect(st.rows.map((r) => [r.clanTag, r.totalStars])).toEqual([
      ['#C', 40],
      ['#A', 40],
      ['#D', 25],
      ['#B', 20],
    ]);
    expect(st.rows.every((r) => r.remainingWars === 2)).toBe(true);
    expect(st.promotionSpots).toBeUndefined(); // no league -> no spots
  });

  it('ignores non-ended wars in the tally but reports live scores', () => {
    const s = makeSeason({
      id: '2026-01',
      rounds: 3,
      clans: CLANS,
      state: 'inWar',
      wars: [
        scoreWar('#W1', 1, ['#A', 40, 95], ['#B', 37, 90]),
        scoreWar('#W2', 1, ['#C', 35, 88], ['#D', 30, 80]),
        scoreWar('#L1', 2, ['#A', 22, 61.5], ['#C', 18, 50], 'inWar', { attacksUsed: [8, 7] }),
        scoreWar('#P1', 3, ['#A', 0, 0], ['#D', 0, 0], 'preparation'),
      ],
    });
    const st = computeStandings(s, '#A', { simulate: false });
    expect(row(st, '#A')).toMatchObject({ warsPlayed: 1, totalStars: 50, remainingWars: 2 });
    expect(row(st, '#A').live).toEqual({ warTag: '#L1', stars: 22, destruction: 61.5, opponentStars: 18 });
    expect(row(st, '#C').live).toEqual({ warTag: '#L1', stars: 18, destruction: 50, opponentStars: 22 });
    expect(row(st, '#B').live).toBeUndefined();
    expect(st.roundsCompleted).toBe(1);
    expect(computeStandings(s, '#A', { simulate: false, includeLive: false }).rows.every((r) => r.live === undefined)).toBe(true);
  });

  it('falls back to clans seen in wars when the group roster is missing', () => {
    const s = makeSeason({ id: '2026-01', rounds: 3, clans: [], state: 'inWar', wars: [scoreWar('#W1', 1, ['#A', 40, 95], ['#B', 37, 90])] });
    const st = computeStandings(s, '#A', { simulate: false });
    expect(st.rows.map((r) => r.clanTag)).toEqual(['#A', '#B']);
  });

  it('Monte Carlo: chances sum to the spots, are seeded, and respect clinched outcomes', () => {
    const s = makeSeason({
      id: '2026-01',
      rounds: 3,
      clans: CLANS,
      state: 'inWar',
      wars: [scoreWar('#W1', 1, ['#A', 40, 95], ['#B', 37, 90]), scoreWar('#W2', 1, ['#C', 36, 91], ['#D', 34, 85])],
    });
    const opts = { promotionSpots: 1, demotionSpots: 1, simulations: 3000 };
    const st = computeStandings(s, '#A', opts);
    expect(sum(st.rows.map((r) => r.promotionChance!))).toBeCloseTo(1, 3);
    expect(sum(st.rows.map((r) => r.demotionChance!))).toBeCloseTo(1, 3);
    for (const r of st.rows) {
      expect(r.promotionChance).toBeGreaterThan(0);
      expect(r.promotionChance).toBeLessThan(1);
    }
    expect(row(st, '#A').promotionChance!).toBeGreaterThan(row(st, '#B').promotionChance!);
    expect(computeStandings(s, '#A', opts)).toEqual(st);
    expect(computeStandings(s, '#A', { ...opts, seed: 7 }).rows.map((r) => r.promotionChance)).not.toEqual(
      st.rows.map((r) => r.promotionChance),
    );
    // A leads by more than any clan can gain in the 2 remaining wars (2 x (45 + 10)).
    const runaway = makeSeason({
      id: '2026-01',
      rounds: 3,
      clans: CLANS,
      state: 'inWar',
      wars: [scoreWar('#W1', 1, ['#A', 200, 95], ['#B', 37, 90]), scoreWar('#W2', 1, ['#C', 36, 91], ['#D', 34, 85])],
    });
    expect(row(computeStandings(runaway, '#A', opts), '#A').promotionChance).toBe(1);
  });

  it('projects an in-progress war from its current score', () => {
    // Before the last round A leads B by 5 and they meet in R3. A's live war is over in all but name
    // (45-20, all attacks used), so A finishes first in every simulation.
    const wars = (finalState: 'inWar' | 'preparation') => [
      scoreWar('#W1', 1, ['#A', 40, 95], ['#C', 30, 80]),
      scoreWar('#W2', 1, ['#B', 45, 100], ['#D', 30, 80]),
      scoreWar('#W3', 2, ['#A', 40, 95], ['#D', 38, 90]),
      scoreWar('#W4', 2, ['#B', 40, 95], ['#C', 41, 96]),
      scoreWar('#L1', 3, ['#A', 45, 100], ['#B', 20, 60], finalState),
      scoreWar('#L2', 3, ['#C', 10, 30], ['#D', 12, 33], 'inWar', { attacksUsed: [4, 4] }),
    ];
    const opts = { promotionSpots: 1, demotionSpots: 1, simulations: 2000 };
    const live = computeStandings(makeSeason({ id: '2026-01', rounds: 3, clans: CLANS, state: 'inWar', wars: wars('inWar') }), '#A', opts);
    expect(row(live, '#A').totalStars - row(live, '#B').totalStars).toBe(5);
    expect(row(live, '#A').promotionChance).toBe(1);
    expect(row(live, '#B').promotionChance).toBe(0);
    expect(live.outlook).toContain('live war 45★ to 20★');
    // Control: the same pairing not started yet leaves A's promotion open.
    const fresh = computeStandings(makeSeason({ id: '2026-01', rounds: 3, clans: CLANS, state: 'inWar', wars: wars('preparation') }), '#A', opts);
    expect(row(fresh, '#A').promotionChance!).toBeLessThan(1);
    expect(row(fresh, '#B').promotionChance!).toBeGreaterThan(0);
  });

  it('completes an unknown schedule with valid random pairings', () => {
    // Only 2 rounds in this group: after R1 each clan has one unknown opponent among the two it has not met.
    const s = makeSeason({
      id: '2026-01',
      rounds: 2,
      clans: CLANS,
      state: 'inWar',
      wars: [scoreWar('#W1', 1, ['#A', 40, 95], ['#B', 30, 80]), scoreWar('#W2', 1, ['#C', 38, 90], ['#D', 37, 85])],
    });
    const st = computeStandings(s, '#A', { promotionSpots: 1, demotionSpots: 1, simulations: 2000 });
    expect(st.rows.every((r) => r.remainingWars === 1)).toBe(true);
    expect(sum(st.rows.map((r) => r.promotionChance!))).toBeCloseTo(1, 3);
    expect(sum(st.rows.map((r) => r.demotionChance!))).toBeCloseTo(1, 3);
  });

  it('settles chances once the season has ended', () => {
    const st = computeStandings(full, '#A');
    expect(st.rows.map((r) => [r.promotionChance, r.demotionChance])).toEqual([
      [1, 0],
      [0, 0],
      [0, 1],
      [0, 1],
    ]);
    expect(st.rows.map((r) => r.projectedTotalStars)).toEqual(st.rows.map((r) => r.totalStars));
    // Names in the sentence are bidi-isolated (FSI … PDI) so an RTL clan name can't reorder the numbers around it.
    expect(st.outlook).toBe(`${iso('Clan A')} finished 1st of 4 in Champion League III with 143★ (2W 1L) — a promotion spot.`);
    expect(computeStandings(full, '#ZZZ').outlook).toContain('not part of');
  });
});

describe('outlook and race status', () => {
  // 4 clans, 3 rounds, 1 up / 1 down, 15v15: max gain per remaining war = 45 + 10 = 55.
  const opts = { promotionSpots: 1, demotionSpots: 1, simulations: 2000 } as const;
  const season = (wars: ReturnType<typeof scoreWar>[]) => makeSeason({ id: '2026-01', rounds: 3, clans: CLANS, state: 'inWar', wars });

  it('projects final totals from the simulation', () => {
    const st = computeStandings(
      season([scoreWar('#W1', 1, ['#A', 40, 95], ['#B', 37, 90]), scoreWar('#W2', 1, ['#C', 36, 91], ['#D', 34, 85])]),
      '#A',
      opts,
    );
    for (const r of st.rows) {
      expect(r.projectedTotalStars!).toBeGreaterThan(r.totalStars);
      expect(r.projectedTotalStars!).toBeLessThanOrEqual(r.totalStars + maxRemainingGain(r, 15));
    }
    expect(row(st, '#A').projectedTotalStars!).toBeGreaterThan(row(st, '#D').projectedTotalStars!);
    // A simulated season still projects without promotion / demotion spots (no league).
    const noLeague = computeStandings(season([scoreWar('#W1', 1, ['#A', 40, 95], ['#B', 37, 90])]), '#A', { simulations: 200 });
    expect(noLeague.promotionSpots).toBeUndefined();
    expect(row(noLeague, '#A').projectedTotalStars).toBeGreaterThan(50);
    expect(row(noLeague, '#A').promotionChance).toBeUndefined();
  });

  it('names the spots, the gaps and the clans at the lines', () => {
    const st = computeStandings(
      season([scoreWar('#W1', 1, ['#A', 40, 95], ['#B', 37, 90]), scoreWar('#W2', 1, ['#C', 36, 91], ['#D', 34, 85])]),
      '#C',
      opts,
    );
    expect(st.outlook.startsWith(`${iso('Clan C')} is 2nd of 4 in CWL with 46★ (1W 0L) after 1 of 3 wars — 2 left. `)).toBe(true);
    // Totals: A 50, C 46, B 37, D 34.
    expect(st.outlook).toContain(
      `Only 1st promotes and the bottom 1 drop: 4★ behind 1st (${iso('Clan A')}) and 12★ clear of 4th (${iso('Clan D')}, demotion zone).`,
    );
    expect(st.outlook).toMatch(/Promotion (very unlikely|unlikely|possible|a toss-up|likely|very likely|near-certain) \(\d+%\), demotion .+ \(<?\d+%\)\.$/);
  });

  it('says when promotion is mathematically out of reach or clinched', () => {
    // After 2 rounds: A 110, B 45, C 18, D 6 with one war (max +55) left each — nobody can catch A
    // (B at most 100), and A is already above C's best possible total (73).
    const wars = [
      scoreWar('#W1', 1, ['#A', 45, 100], ['#B', 5, 20]),
      scoreWar('#W2', 1, ['#C', 5, 20], ['#D', 4, 18]),
      scoreWar('#W3', 2, ['#A', 45, 100], ['#C', 3, 10]),
      scoreWar('#W4', 2, ['#B', 30, 70], ['#D', 2, 8]),
    ];
    const forA = computeStandings(season(wars), '#A', opts);
    expect(row(forA, '#A').totalStars).toBe(110);
    expect(forA.outlook).toContain('Promotion clinched');
    expect(row(forA, '#A').promotionChance).toBe(1);
    const forC = computeStandings(season(wars), '#C', opts);
    expect(row(forC, '#C').totalStars).toBe(18);
    expect(forC.outlook).toContain('Promotion is mathematically out of reach');
    expect(raceStatus(forC.rows, '#C', 15, { promote: 1, demote: 1 })).toEqual({ promotion: 'out_of_reach', demotion: 'open' });
    expect(raceStatus(forA.rows, '#A', 15, { promote: 1, demote: 1 })).toEqual({ promotion: 'clinched', demotion: 'out_of_reach' });
    expect(forA.outlook).toContain('safe from demotion (clinched)');
  });

  it('race status is exact: ties count as threats, gains are capped by remaining wars', () => {
    const rows = [
      { clanTag: '#A', totalStars: 100, remainingWars: 1 },
      { clanTag: '#B', totalStars: 45, remainingWars: 1 },
      { clanTag: '#C', totalStars: 44, remainingWars: 1 },
      { clanTag: '#D', totalStars: 10, remainingWars: 1 },
    ];
    // B can reach exactly 100 (45 + 55): a tie could go either way, so A has not clinched.
    expect(raceStatus(rows, '#A', 15, { promote: 1 }).promotion).toBe('open');
    expect(raceStatus(rows.map((r) => (r.clanTag === '#B' ? { ...r, totalStars: 44 } : r)), '#A', 15, { promote: 1 }).promotion).toBe('clinched');
    // D can reach 65: only A (100) is certainly above it, B and C could still drop below.
    expect(raceStatus(rows, '#D', 15, { promote: 1, demote: 1 })).toEqual({ promotion: 'out_of_reach', demotion: 'open' });
    // With 3 of 4 demoted, one clan certainly above is enough.
    expect(raceStatus(rows, '#D', 15, { promote: 1, demote: 3 }).demotion).toBe('clinched');
    expect(raceStatus(rows.map((r) => ({ ...r, remainingWars: 0 })), '#D', 15, { demote: 1 }).demotion).toBe('clinched');
    // B (45) is not safe while D can still reach 65; once D's war is played out (10 < 45) B is safe.
    expect(raceStatus(rows, '#B', 15, { demote: 1 }).demotion).toBe('open');
    expect(raceStatus(rows.map((r) => (r.clanTag === '#D' ? { ...r, remainingWars: 0 } : r)), '#B', 15, { demote: 1 }).demotion).toBe('out_of_reach');
    expect(raceStatus(rows, '#ZZ', 15, { promote: 1 })).toEqual({});
  });

  it('likelihood words', () => {
    expect([0, 0.02, 0.1, 0.3, 0.5, 0.7, 0.9, 0.99].map(likelihood)).toEqual([
      'very unlikely',
      'very unlikely',
      'unlikely',
      'possible',
      'a toss-up',
      'likely',
      'very likely',
      'near-certain',
    ]);
  });
});

describe('helpers', () => {
  it('mulberry32 is deterministic and uniform-ish', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const xs = Array.from({ length: 2000 }, () => a());
    expect(xs.slice(0, 5)).toEqual(Array.from({ length: 5 }, () => b()));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThan(1);
    expect(sum(xs) / xs.length).toBeCloseTo(0.5, 1);
  });
  it('ordinal', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual([
      '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th',
    ]);
  });
});

describe('computeStandings (real data)', () => {
  const seasons = loadSeasons();
  const season = (id: string) => seasons.find((s) => s.id === id)!;

  it('2026-11-02 reproduces ClashKing: 7th, 298★, 2W 5L', () => {
    const st = computeStandings(season('2026-11-02'), '#JYVRY0L');
    expect(st.ourRank).toBe(7);
    expect(row(st, '#JYVRY0L')).toMatchObject({ rank: 7, totalStars: 298, wins: 2, losses: 5, ties: 0, warsPlayed: 7, remainingWars: 0 });
    expect(st.roundsCompleted).toBe(7);
    expect(st.rows).toHaveLength(8);
    expect(st.outlook).toContain('finished 7th of 8');
  });

  it('2026-12-01 after 5 rounds: 4th, 233★, 3W 2L, 26★ behind the single promotion spot', () => {
    const st = computeStandings(season('2026-12-01'), '#JYVRY0L');
    const us = row(st, '#JYVRY0L');
    expect(us).toMatchObject({ rank: 4, totalStars: 233, stars: 203, bonusStars: 30, wins: 3, losses: 2, ties: 0, remainingWars: 2 });
    expect(us.destruction).toBeCloseTo(481.33, 2);
    expect(st.roundsCompleted).toBe(5);
    expect(st.league?.name).toBe('Champion League III');
    // Current (Oct 2026+) table: Champion League III promotes 1 and demotes 2.
    expect([st.promotionSpots, st.demotionSpots]).toEqual([1, 2]);
    expect(sum(st.rows.map((r) => r.promotionChance!))).toBeCloseTo(st.promotionSpots!, 3);
    expect(sum(st.rows.map((r) => r.demotionChance!))).toBeCloseTo(st.demotionSpots!, 3);
    expect(us.promotionChance!).toBeLessThan(0.05);
    expect(us.demotionChance!).toBeLessThan(0.02);
    expect(st.rows[0]).toMatchObject({ name: 'SÓ os top', totalStars: 259 });
    expect(st.rows[0]!.promotionChance!).toBeGreaterThan(0.8); // 5-0 leader
    for (const r of st.rows) {
      expect(r.projectedTotalStars!).toBeGreaterThanOrEqual(r.totalStars);
      expect(r.projectedTotalStars!).toBeLessThanOrEqual(r.totalStars + 2 * 55);
    }
    expect(st.outlook.startsWith(`${iso('Reddit Alpha')} is 4th of 8 in Champion League III with 233★ (3W 2L) after 5 of 7 wars — 2 left.`)).toBe(true);
    // The RTL clan name at the demotion line is isolated, so "7th (…, demotion zone)" keeps its order.
    expect(st.outlook).toContain(
      `Only 1st promotes and the bottom 2 drop: 26★ behind 1st (${iso('SÓ os top')}) and 58★ clear of 7th (${iso('عاشق بلا حبيب')}, demotion zone).`,
    );
    expect(st.outlook).toMatch(/Promotion very unlikely \(\d+%\), demotion very unlikely \(<1%\)\.$/);
  });

  it('seasons with wars missing from the stored data are partial: no "finished", no zone verdict', () => {
    // 2024-10: 21 of 28 group wars stored (our R7 war is a stub); 2024-11: 22 of 28 (our R4 missing);
    // 2024-02: 12 of 15 in a 6-clan group (the next stored season is a LOWER league).
    for (const id of ['2024-10', '2024-11', '2024-02']) {
      const st = computeStandings(season(id), '#JYVRY0L');
      expect(st.partial, id).toBe(true);
      expect(st.warsStored!, id).toBeLessThan(st.warsExpected!);
      expect(st.outlook, id).toContain('data incomplete');
      expect(st.outlook, id).not.toMatch(/finished|promotion spot|demotion zone|— safe/);
    }
    const oct = computeStandings(season('2024-10'), '#JYVRY0L');
    expect([oct.warsStored, oct.warsExpected]).toEqual([21, 28]);
    expect(
      oct.outlook.startsWith(
        `${iso('Reddit Alpha')} ranked 3rd of 8 in Champion League III on the stored wars with 218★ (2W 4L) after 6 of 7 wars — data incomplete (21 of 28 group wars stored, 1 of ours missing)`,
      ),
    ).toBe(true);
    // Not final: no promotion/demotion chances read off an incomplete table, even when asked to simulate.
    expect(oct.rows.every((r) => r.promotionChance === undefined && r.demotionChance === undefined)).toBe(true);
    expect(computeStandings(season('2024-02'), '#JYVRY0L')).toMatchObject({ warsStored: 12, warsExpected: 15 });
    // Complete seasons are not partial.
    for (const id of ['2024-03', '2026-11-02', '2026-07-01']) {
      const st = computeStandings(season(id), '#JYVRY0L');
      expect(st.partial, id).toBeUndefined();
      expect([st.warsStored, st.warsExpected], id).toEqual([28, 28]);
    }
    // An in-progress season is never "partial" (its wars just haven't happened yet).
    expect(computeStandings(season('2026-12-01'), '#JYVRY0L').partial).toBeUndefined();
  });

  it('a schedule shorter than the round robin is partial too (missingWars: round 7 never listed)', () => {
    // 2026-11-02 is complete; drop round 7 from both the schedule and the wars, as a truncated ClashKing copy would.
    const nov = season('2026-11-02');
    const short = { ...nov, rounds: nov.rounds.slice(0, 6), wars: nov.wars.filter((w) => w.round <= 6) };
    const st = computeStandings(short, '#JYVRY0L');
    expect(st).toMatchObject({ partial: true, warsStored: 24, warsExpected: 28 });
    expect(st.outlook).toContain('after 6 of 7 wars — data incomplete (24 of 28 group wars stored, 1 of ours missing)');
    expect(st.outlook).not.toMatch(/finished|promotion spot|demotion zone|— safe/);
    expect(st.rows.every((r) => r.promotionChance === undefined)).toBe(true);
  });

  it('finished seasons read as final, with the edition’s spots', () => {
    expect(computeStandings(season('2026-07-01'), '#JYVRY0L').outlook).toBe(
      `${iso('Reddit Alpha')} finished 2nd of 8 in Champion League III with 347★ (6W 1L) — a promotion spot.`,
    );
    expect(computeStandings(season('2026-03'), '#JYVRY0L').outlook).toMatch(/finished 2nd of 8 .* — safe\.$/);
    expect(computeStandings(season('2026-09-02'), '#JYVRY0L').outlook).toMatch(/finished 8th of 8 .* — in the demotion zone\.$/);
  });

  it('every stored season tallies consistently', () => {
    for (const s of seasons) {
      const st = computeStandings(s, '#JYVRY0L', { simulate: false });
      const ended = s.wars.filter((w) => w.state === 'warEnded').length;
      expect(sum(st.rows.map((r) => r.warsPlayed))).toBe(2 * ended);
      expect(sum(st.rows.map((r) => r.wins))).toBe(sum(st.rows.map((r) => r.losses)));
      expect(sum(st.rows.map((r) => r.ties)) % 2).toBe(0);
      st.rows.forEach((r, i) => expect(r.rank).toBe(i + 1));
      expect(st.ourRank).toBeDefined();
    }
  });
});
