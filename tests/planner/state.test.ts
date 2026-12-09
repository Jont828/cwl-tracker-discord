import { describe, expect, it } from 'vitest';
import type { StarDist } from '../../src/core/analytics/types';
import {
  expectedGainOver,
  expectedNewStars,
  expectedStars,
  formatPct,
  formatRanks,
  joinNames,
  matchupFor,
  maxStarsDist,
  ordinal,
  pAtLeast,
  pointDist,
  warStateFor,
} from '../../src/core/planner/state';
import type { Attack, Tag, War, WarMember } from '../../src/core/types';
import { loadSeasons, OUR_CLAN } from '../helpers/data';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomDist(rand: () => number): StarDist {
  const w = [rand(), rand(), rand(), rand()];
  const s = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / s) as StarDist;
}

/** Enumerate all joint outcomes of independent star distributions. */
function enumerate(dists: StarDist[], visit: (stars: number[], p: number) => void, prefix: number[] = [], p = 1): void {
  if (prefix.length === dists.length) return visit(prefix, p);
  const d = dists[prefix.length]!;
  for (let s = 0; s <= 3; s++) if (d[s as 0 | 1 | 2 | 3] > 0) enumerate(dists, visit, [...prefix, s], p * d[s as 0 | 1 | 2 | 3]);
}

const hit = (tag: Tag, defenderTag: Tag, stars: number, order: number, destruction = stars * 30): Attack => ({
  attackerTag: tag, defenderTag, stars, destruction, order, duration: 100,
});
const member = (tag: Tag, rank: number, attacks: Attack[] = []): WarMember => ({ tag, name: tag, th: 19, mapPosition: rank + 20, rank, attacks });

describe('warStateFor', () => {
  const war: War = {
    warTag: '#W', season: 's', round: 1, state: 'inWar', teamSize: 3, attacksPerMember: 1,
    sides: [
      { tag: '#THEM', name: 'them', stars: 0, destruction: 0, attacksUsed: 1, members: [member('#B1', 1, [hit('#B1', '#A1', 3, 2)]), member('#B2', 2), member('#B3', 3)] },
      {
        tag: OUR_CLAN, name: 'us', stars: 4, destruction: 0, attacksUsed: 3,
        members: [
          member('#A1', 1, [hit('#A1', '#B1', 1, 1, 40)]),
          member('#A2', 2, [hit('#A2', '#B1', 3, 5, 100)]),
          member('#A3', 3, [hit('#A3', '#GHOST', 3, 3)]), // defender not in lineup (data glitch)
        ],
      },
    ],
  };

  it('finds our side wherever it is and replays all of our attacks', () => {
    const st = warStateFor(war, OUR_CLAN);
    expect(st.us.tag).toBe(OUR_CLAN);
    expect(st.them.tag).toBe('#THEM');
    expect(st.best.get('#B1')).toEqual({ stars: 3, destruction: 100, attempts: 2 });
    expect(st.best.has('#GHOST')).toBe(false);
    expect([...st.attacked].sort()).toEqual(['#A1', '#A2', '#A3']);
    expect(st.attacksUsed.get('#A3')).toBe(1);
    expect(st.starsSoFar).toBe(3);
  });

  it('only counts attacks before `beforeOrder`', () => {
    const st = warStateFor(war, OUR_CLAN, 5);
    expect(st.best.get('#B1')).toEqual({ stars: 1, destruction: 40, attempts: 1 });
    expect(st.attacked.has('#A2')).toBe(false);
    expect(st.starsSoFar).toBe(1);
    expect(warStateFor(war, OUR_CLAN, 1).attacked.size).toBe(0);
  });

  it('throws for a clan that is not in the war', () => {
    expect(() => warStateFor(war, '#NOPE')).toThrow(/not in war/);
  });

  it('reproduces the reported war score for every ended war of ours (real data)', () => {
    let checked = 0;
    for (const season of loadSeasons()) {
      for (const w of season.wars) {
        if (w.state !== 'warEnded' || !w.sides.some((s) => s.tag === OUR_CLAN)) continue;
        const st = warStateFor(w, OUR_CLAN);
        expect(st.starsSoFar).toBe(st.us.stars);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(250);
  });
});

describe('matchupFor', () => {
  it('uses lineup rank percentiles and flags cleanups', () => {
    const m = matchupFor(member('#A', 1), member('#B', 15), 15, 0);
    expect(m).toMatchObject({ attackerTag: '#A', attackerRankPct: 0, defenderTag: '#B', defenderRankPct: 1, isCleanup: false });
    expect('seasonIndex' in m).toBe(false);
    const c = matchupFor(member('#A', 8), member('#B', 2), 15, 2, 40);
    expect(c.attackerRankPct).toBeCloseTo(0.5, 12);
    expect(c.defenderRankPct).toBeCloseTo(1 / 14, 12);
    expect(c.isCleanup).toBe(true);
    expect(c.seasonIndex).toBe(40);
  });
});

describe('star math (vs brute-force enumeration)', () => {
  const rand = mulberry32(42);
  const dists = Array.from({ length: 30 }, () => randomDist(rand));

  it('expectedNewStars = E[max(0, S − best)]', () => {
    for (const d of dists) {
      for (let best = 0; best <= 3; best++) {
        let e = 0;
        enumerate([d], ([s], p) => (e += p * Math.max(0, s! - best)));
        expect(expectedNewStars(d, best)).toBeCloseTo(e, 12);
      }
      expect(expectedStars(d)).toBeCloseTo(expectedNewStars(d, 0), 12);
      expect(pAtLeast(d, 0)).toBe(1);
      expect(pAtLeast(d, 4)).toBe(0);
    }
  });

  it('maxStarsDist is the distribution of max(best, S1..Sn)', () => {
    for (let i = 0; i + 2 < dists.length; i += 3) {
      const group = dists.slice(i, i + 3);
      for (let best = 0; best <= 3; best++) {
        const expected = [0, 0, 0, 0];
        enumerate(group, (stars, p) => (expected[Math.max(best, ...stars)]! += p));
        const got = maxStarsDist(best, group);
        got.forEach((p, s) => expect(p).toBeCloseTo(expected[s]!, 12));
        expect(got.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
      }
    }
    expect(maxStarsDist(2, [])).toEqual(pointDist(2));
  });

  it('expectedGainOver = E[max(0, S − M)] and telescopes over slots', () => {
    for (let i = 0; i + 3 < dists.length; i += 4) {
      const [s, a, b, c] = dists.slice(i, i + 4) as [StarDist, StarDist, StarDist, StarDist];
      const prior = maxStarsDist(1, [a, b]);
      let e = 0;
      enumerate([s, a, b], ([x, y, z], p) => (e += p * Math.max(0, x! - Math.max(1, y!, z!))));
      expect(expectedGainOver(s, prior)).toBeCloseTo(e, 12);
      expect(expectedGainOver(s, pointDist(2))).toBeCloseTo(expectedNewStars(s, 2), 12);
      // slot gains add up to E[max(best, S1, S2, S3)] − best
      const best = 0;
      const total = expectedNewStars(a, best) + expectedGainOver(b, maxStarsDist(best, [a])) + expectedGainOver(c, maxStarsDist(best, [a, b]));
      const final = maxStarsDist(best, [a, b, c]);
      expect(total).toBeCloseTo(final[1] + 2 * final[2] + 3 * final[3] - best, 12);
    }
  });
});

describe('text helpers', () => {
  it('formats ranks, ordinals, names and percentages', () => {
    expect(formatRanks([3, 1, 2])).toBe('#1–#3');
    expect(formatRanks([15, 12, 14])).toBe('#12, #14, #15');
    expect(formatRanks([7])).toBe('#7');
    expect(formatRanks([])).toBe('');
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 29, 101].map(ordinal)).toEqual([
      '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '29th', '101st',
    ]);
    expect(joinNames(['A'])).toBe('A');
    expect(joinNames(['A', 'B'])).toBe('A and B');
    expect(joinNames(['A', 'B', 'C'])).toBe('A, B and C');
    expect(formatPct(0.934)).toBe('93%');
  });
});
