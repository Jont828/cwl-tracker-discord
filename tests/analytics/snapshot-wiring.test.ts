/**
 * Core wiring inside buildSnapshot (src/core/snapshot.ts) for the analytics fixes: roster players without CWL hits
 * get target guidance, partial seasons are marked, war reviews use the configured thresholds, and the current-war
 * pointer pins the round status.
 */
import { describe, expect, it } from 'vitest';
import { CONFIG } from '../../src/core/config';
import { buildDataset } from '../../src/core/analytics/dataset';
import { fitModel } from '../../src/core/model';
import { buildSnapshot, type BuildSnapshotInput } from '../../src/core/snapshot';
import { loadSeasons, OUR_CLAN } from '../helpers/data';

const NOW = '2026-12-08T23:52:00.000Z';
const seasons = loadSeasons();
const ds = buildDataset(seasons, OUR_CLAN);
const modelParams = fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: NOW });
const input = (over: Partial<BuildSnapshotInput> = {}): BuildSnapshotInput => ({
  seasons,
  clanTag: OUR_CLAN,
  clanName: CONFIG.clanName,
  eligibleMinTH: 19,
  siteUrl: 'https://example.test/',
  now: NOW,
  modelParams,
  ...over,
});

describe('buildSnapshot — analytics wiring', () => {
  const { snapshot, seasonDetails } = buildSnapshot(input());

  it('TH19 roster players with no CWL hits yet get an unproven guidance row', () => {
    const g = snapshot.strategy.targetGuidance!;
    for (const name of ['HarkerBarker', 'hostage', 'King Vaios']) {
      const row = g.find((x) => x.name === name);
      expect(row, name).toMatchObject({ tier: 'unproven', th: 19, advice: 'No CWL hits yet — start on mid/bottom bases.' });
      expect(snapshot.players.some((p) => p.name === name), name).toBe(false); // still no stats of their own
    }
    expect(new Set(g.map((x) => x.tag)).size).toBe(g.length);
  });

  it('seasons with wars missing from the stored data are marked partial', () => {
    const partial = snapshot.seasons.filter((s) => s.partial).map((s) => s.id);
    expect(partial).toEqual(['2024-02', '2024-10', '2024-11', '2025-04', '2025-05']);
    expect(snapshot.seasons.find((s) => s.id === '2024-10')).toMatchObject({ warsStored: 21, warsExpected: 28, partial: true });
    expect(seasonDetails.find((d) => d.season.id === '2024-10')!.standings!.outlook).toContain('data incomplete');
    expect(snapshot.seasons.find((s) => s.id === '2026-12-01')!.partial).toBeUndefined();
  });

  it('war reviews use the configured thresholds (the same ones as the flags)', () => {
    const strict = buildSnapshot(input({ thresholds: { lateOrderPct: 1.01 } })).snapshot;
    expect(strict.current!.reviews.flatMap((r) => r.attacks).some((a) => a.tags.includes('late'))).toBe(false);
    expect(snapshot.current!.reviews.flatMap((r) => r.attacks).some((a) => a.tags.includes('late'))).toBe(true);
  });

  it('the current-war pointer pins its round (a delayed round 7 preparation keeps the lineup open)', () => {
    const r7 = seasons.find((s) => s.id === '2026-12-01')!.rounds[6]!.warTags[0]!;
    const pointer = { clan: { tag: OUR_CLAN }, opponent: { tag: '#YC820RLP' }, warTag: r7, type: 'cwl', preparationStartTime: '2026-12-08T03:30:00.000Z' };
    // 02:00 on 2026-12-09: round 6's battle day ended at 01:10, but round 7's battle day only starts at 03:30.
    const c = buildSnapshot(input({ now: '2026-12-09T02:00:00.000Z', meta: { fetchedAt: NOW, warPointer: pointer } })).snapshot.current!;
    expect(c.prepRound).toBe(7);
    expect(c.liveRound).toBeUndefined(); // round 6 is over (not stored yet)
    expect(c.lineup?.round).toBe(7);
    const blind = buildSnapshot(input({ now: '2026-12-09T02:00:00.000Z' })).snapshot.current!;
    expect(blind.liveRound).toBe(7); // without the pointer the clock says battle day
  });
});
