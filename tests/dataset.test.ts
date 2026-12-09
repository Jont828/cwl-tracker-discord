import { describe, expect, it } from 'vitest';
import { buildDataset } from '../src/core/analytics/dataset';
import { normalizeGroup } from '../src/core/normalize';
import { normalizeTag } from '../src/core/tags';
import { loadDataset } from './helpers/data';

describe('normalizeTag', () => {
  it('uppercases, adds #, maps O to 0', () => {
    expect(normalizeTag('jyvryol')).toBe('#JYVRY0L');
    expect(normalizeTag('%23jyvry0l')).toBe('#JYVRY0L');
    expect(normalizeTag('')).toBe('');
  });
});

describe('buildDataset (real data)', () => {
  const ds = loadDataset();
  it('orders seasons chronologically, not lexically', () => {
    const ids = ds.seasons.map((s) => s.id);
    expect(ids.indexOf('2026-06')).toBeLessThan(ids.indexOf('2026-06-16'));
    expect(ids[0]).toBe('2023-09');
    expect(ids.at(-1)).toBe('2026-12-01');
  });
  it('computes lineup ranks 1..teamSize and rank-based reach', () => {
    for (const a of ds.attacks.slice(0, 2000)) {
      expect(a.attackerRank).toBeGreaterThanOrEqual(1);
      expect(a.attackerRank).toBeLessThanOrEqual(a.teamSize);
      expect(a.defenderRank).toBeLessThanOrEqual(a.teamSize);
      expect(a.reach).toBe(a.attackerRank - a.defenderRank);
      expect(a.newStars).toBe(Math.max(0, a.stars - a.priorBestStars));
    }
  });
  it('has our attacks and plausible totals', () => {
    const ours = ds.attacks.filter((a) => a.isOurs);
    expect(ds.attacks.length).toBeGreaterThan(30000);
    expect(ours.length).toBeGreaterThan(4000);
    // war score = sum of new stars per side for ended wars
    const war = ds.wars.find((w) => w.ourSide !== null && w.state === 'warEnded')!;
    const side = war.sides[war.ourSide!];
    const sum = ds.attacks.filter((a) => a.warTag === war.warTag && a.attackerClan === side.tag).reduce((s, a) => s + a.newStars, 0);
    expect(sum).toBe(side.stars);
  });
});

describe('buildDataset (synthetic)', () => {
  it('replays order to compute prior best stars, cleanup and open bases', () => {
    const war = (members: unknown[], opp: unknown[]) => ({
      state: 'warEnded', teamSize: 2, preparationStartTime: '20260101T000000.000Z',
      clan: { tag: '#AAA', name: 'A', stars: 3, destructionPercentage: 50, attacks: 2, members },
      opponent: { tag: '#BBB', name: 'B', stars: 0, destructionPercentage: 0, attacks: 0, members: opp },
    });
    const s = normalizeGroup({
      state: 'ended', season: '2026-01', clans: [],
      rounds: [{ warTags: [{ tag: '#W1', ...war(
        [
          { tag: '#A1', name: 'a1', townhallLevel: 19, mapPosition: 5, attacks: [{ attackerTag: '#A1', defenderTag: '#B1', stars: 2, destructionPercentage: 80, order: 1, duration: 100 }] },
          { tag: '#A2', name: 'a2', townhallLevel: 19, mapPosition: 9, attacks: [{ attackerTag: '#A2', defenderTag: '#B1', stars: 3, destructionPercentage: 100, order: 3, duration: 100 }] },
        ],
        [
          { tag: '#B1', name: 'b1', townhallLevel: 19, mapPosition: 2 },
          { tag: '#B2', name: 'b2', townhallLevel: 18, mapPosition: 30 },
        ],
      ) }] }],
    } as never, { source: 'clashking', fetchedAt: '2026-01-01T00:00:00.000Z' });
    const ds = buildDataset([s], '#AAA');
    expect(ds.attacks).toHaveLength(2);
    const [first, second] = ds.attacks;
    expect(first!.attackerRank).toBe(1);
    expect(first!.defenderRank).toBe(1);
    expect(first!.newStars).toBe(2);
    expect(first!.openBasesBefore).toBe(2);
    expect(second!.isCleanup).toBe(true);
    expect(second!.priorBestStars).toBe(2);
    expect(second!.newStars).toBe(1);
    expect(second!.reach).toBe(1);
    expect(second!.sideAttackIndex).toBe(2);
    // Untouched bases (the real alternatives — a base with stars on it is taken): the target excluded.
    expect([first!.untouchedBasesBefore, first!.hardestUntouchedRankBefore]).toEqual([1, 2]); // #2 only
    // Before the cleanup, #1 has 2★ (still "open" — not 3★'d) but it is not untouched; #2 is.
    expect([second!.openBasesBefore, second!.untouchedBasesBefore, second!.hardestUntouchedRankBefore]).toEqual([2, 1, 2]);
    // opponent side never attacked in an ended war -> 2 missed, none ours
    expect(ds.missed).toHaveLength(2);
    expect(ds.missed.every((m) => !m.isOurs)).toBe(true);
  });
});
