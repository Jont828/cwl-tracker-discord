import { describe, expect, it } from 'vitest';
import type { Season, War } from '../src/core/types';
import { freezeSeasons, loadSeasons, TEST_DATA_CUTOFF } from './helpers/data';

const war = (tag: string, endTime: string): War =>
  ({ warTag: tag, season: 's', round: 1, state: 'warEnded', teamSize: 15, attacksPerMember: 1, endTime, sides: [] as never }) as War;

const season = (id: string, startTime: string, wars: War[], state: Season['state'] = 'ended'): Season =>
  ({ id, startTime, state, clans: [], rounds: [], wars, warSize: 15, source: 'clashking', fetchedAt: startTime }) as Season;

describe('freezeSeasons (deterministic real-data tests)', () => {
  it('drops wars that ended after the cutoff and marks that season in progress', () => {
    const s = season('2026-12-01', '2026-12-01T23:00:00.000Z', [war('#A', '2026-12-08T01:10:00.000Z'), war('#B', '2026-12-09T01:16:00.000Z')]);
    const [out] = freezeSeasons([s], '2026-12-08T22:00:00.000Z');
    expect(out!.wars.map((w) => w.warTag)).toEqual(['#A']);
    expect(out!.state).toBe('inWar');
    expect(s.wars).toHaveLength(2); // input untouched
  });
  it('drops seasons that started after the cutoff and keeps untouched seasons as-is', () => {
    const old = season('2026-11-02', '2026-11-02T00:00:00.000Z', [war('#C', '2026-11-09T00:00:00.000Z')]);
    const future = season('2027-01-01', '2027-01-01T08:00:00.000Z', []);
    const out = freezeSeasons([old, future], '2026-12-08T22:00:00.000Z');
    expect(out).toEqual([old]);
  });
  it('loadSeasons() never contains anything after TEST_DATA_CUTOFF', () => {
    const t = Date.parse(TEST_DATA_CUTOFF);
    for (const s of loadSeasons()) {
      if (s.startTime) expect(Date.parse(s.startTime)).toBeLessThanOrEqual(t);
      for (const w of s.wars) if (w.endTime) expect(Date.parse(w.endTime)).toBeLessThanOrEqual(t);
    }
  });
});
