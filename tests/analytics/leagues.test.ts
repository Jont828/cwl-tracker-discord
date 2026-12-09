import { describe, expect, it } from 'vitest';
import {
  CURRENT_ERA_START,
  LEAGUE_ERAS,
  LEAGUE_RULES,
  LEAGUES,
  TRANSITIONAL_ERA_START,
  leagueEra,
  leagueMove,
  leagueRule,
  leagueRules,
  resolveLeague,
} from '../../src/core/analytics/leagues';
import { computeStandings } from '../../src/core/analytics/standings';
import { sortSeasonsChronologically } from '../../src/core/normalize';
import { OUR_CLAN, loadSeasons } from '../helpers/data';

const CL3 = 48000016;
const CL2 = 48000017;
const CL1 = 48000018;

describe('league lookup', () => {
  it('resolves ids, numeric strings, long and short names, and league objects', () => {
    expect(leagueRule(48000015)?.name).toBe('Master League I');
    expect(leagueRule('48000016')?.name).toBe('Champion League III');
    expect(leagueRule('  champion league  ii ')?.id).toBe(CL2);
    expect(leagueRule('Champion III')?.id).toBe(CL3);
    expect(leagueRule({ id: CL1, name: 'whatever' })?.name).toBe('Champion League I');
    expect(leagueRule({ name: 'Bronze League III' })?.id).toBe(48000001);
    expect(leagueRule('Titan League III')?.id).toBe(48000019);
    expect(leagueRule('Titan I')?.id).toBe(48000021);
    expect(leagueRule('Legend League')?.id).toBe(48000022);
    expect(leagueRule('legend')?.id).toBe(48000022);
    expect(resolveLeague(48000020)).toEqual({ id: 48000020, name: 'Titan League II' });
    expect(leagueRule(12345)).toBeUndefined();
    expect(leagueRule('Wood League')).toBeUndefined();
    expect(leagueRule(undefined)).toBeUndefined();
    expect(leagueRule(null)).toBeUndefined();
  });

  it('names every league in the stored history exactly as the API does', () => {
    for (const s of loadSeasons()) if (s.league) expect(leagueRule(s.league.id)?.name).toBe(s.league.name);
  });

  it('has contiguous ids from Unranked to Legend League, Titan above Champion I', () => {
    LEAGUES.forEach((l, i) => expect(l.id).toBe(48000000 + i));
    expect(LEAGUES.at(-1)!.name).toBe('Legend League');
    expect(LEAGUES.findIndex((l) => l.name === 'Titan League III')).toBe(LEAGUES.findIndex((l) => l.id === CL1) + 1);
  });
});

describe('edition eras', () => {
  it('maps the edition date (startTime, season id or API time) to its table', () => {
    expect(leagueEra('2026-04-30T23:59:59.000Z')).toBe('pre-2026-05');
    expect(leagueEra('2025-10')).toBe('pre-2026-05');
    expect(leagueEra('2026-05-02T03:34:00.000Z')).toBe('2026-05..09');
    expect(leagueEra('2026-06-16')).toBe('2026-05..09');
    expect(leagueEra('2026-09-02T05:13:24.000Z')).toBe('2026-05..09');
    expect(leagueEra('2026-10-02T01:56:18.000Z')).toBe('current');
    expect(leagueEra('20261201T232323.000Z')).toBe('current');
    expect(leagueEra(undefined)).toBe('current');
    expect(leagueEra('not a date')).toBe('current');
    expect([TRANSITIONAL_ERA_START, CURRENT_ERA_START]).toEqual(['2026-05', '2026-10']);
  });

  it('versions the promotion / demotion spots by era', () => {
    const spots = (id: number, date?: string) => {
      const r = leagueRule(id, date)!;
      return [r.promote, r.demote, r.era];
    };
    // Before May 2026: the long-standing table (Champion I was the top league).
    expect(spots(48000001, '2025-01')).toEqual([3, 0, 'pre-2026-05']);
    expect(spots(48000004, '2025-01')).toEqual([2, 1, 'pre-2026-05']);
    expect(spots(48000011, '2025-01')).toEqual([2, 2, 'pre-2026-05']); // Crystal II
    expect(spots(48000012, '2025-01')).toEqual([1, 2, 'pre-2026-05']); // Crystal I
    expect(spots(48000015, '2025-10-01T21:28:36.000Z')).toEqual([1, 2, 'pre-2026-05']);
    expect(spots(CL3, '2026-03-02T03:07:14.000Z')).toEqual([1, 2, 'pre-2026-05']);
    expect(spots(CL1, '2026-04-02')).toEqual([0, 3, 'pre-2026-05']);
    // Transitional May … Sep 2026.
    expect(spots(48000015, '2026-07-01')).toEqual([2, 2, '2026-05..09']);
    expect(spots(CL3, '2026-07-01T22:10:50.000Z')).toEqual([2, 2, '2026-05..09']);
    expect(spots(CL2, '2026-08-02')).toEqual([2, 2, '2026-05..09']);
    expect(spots(CL1, '2026-09-02')).toEqual([4, 1, '2026-05..09']);
    expect(spots(48000019, '2026-09-02')).toEqual([4, 1, '2026-05..09']);
    expect(leagueRule(48000020, '2026-09-02')).toMatchObject({ promote: 4, demote: 1, verified: false });
    expect(spots(48000014, '2026-06')).toEqual([2, 2, '2026-05..09']); // Master II: as the current table
    // From October 2026.
    expect(spots(48000014, '2026-12-01')).toEqual([2, 2, 'current']);
    expect(spots(48000015, '2026-12-01')).toEqual([1, 2, 'current']);
    expect(spots(CL3, '2026-12-01T23:23:23.000Z')).toEqual([1, 2, 'current']);
    expect(spots(48000021)).toEqual([1, 2, 'current']);
    expect(spots(48000022)).toEqual([0, 2, 'current']);
  });

  it('Titan / Legend (added April 2026) fall forward to the first table that has them', () => {
    expect(leagueRule(48000019, '2025-06')).toMatchObject({ era: '2026-05..09', promote: 4, demote: 1 });
    expect(leagueRule(48000022, '2026-01')).toMatchObject({ era: '2026-05..09', promote: 0, demote: 2 });
  });

  it('every table is contiguous with sane spots; verified rows are the announced / pinned-down ones', () => {
    for (const era of LEAGUE_ERAS) {
      const rules = leagueRules(era);
      for (const r of rules) {
        expect(r.era).toBe(era);
        expect(r.promote + r.demote).toBeLessThanOrEqual(8);
        expect(Math.min(r.promote, r.demote)).toBeGreaterThanOrEqual(0);
      }
      const ids = rules.map((r) => r.id);
      ids.forEach((id, i) => expect(id).toBe(ids[0]! + i));
      expect(rules.find((r) => r.name === 'Unranked')).toMatchObject({ promote: 0, demote: 0, verified: false });
    }
    expect(leagueRules('pre-2026-05').at(-1)!.name).toBe('Champion League I');
    expect(leagueRules('current').filter((r) => r.id !== 48000000).every((r) => r.verified)).toBe(true);
    expect(leagueRules('pre-2026-05').filter((r) => r.id !== 48000000).every((r) => r.verified)).toBe(true);
    expect(leagueRules('2026-05..09').filter((r) => r.verified).map((r) => r.name)).toEqual([
      'Master League I',
      'Champion League III',
      'Champion League II',
      'Champion League I',
      'Titan League III',
    ]);
    expect(LEAGUE_RULES).toEqual(leagueRules('current'));
    expect(Object.isFrozen(LEAGUE_RULES)).toBe(true);
  });

  it('leagueMove: +1 inside the promotion spots, -1 inside the demotion spots', () => {
    const rule = { promote: 1, demote: 2 };
    expect([1, 2, 6, 7, 8].map((rank) => leagueMove(rule, rank))).toEqual([1, 0, 0, -1, -1]);
    expect(leagueMove({ promote: 4, demote: 1 }, 4)).toBe(1);
    expect(leagueMove({ promote: 0, demote: 3 }, 1)).toBe(0);
    expect(leagueMove({ promote: 3, demote: 0 }, 8)).toBe(0);
  });
});

describe('promotion / demotion regression over our stored history', () => {
  /** League moves we cannot explain from the stored group (documented, not hidden). */
  const KNOWN_ANOMALIES: Record<string, string> = {
    '2024-03':
      'ClashKing lists Master League II, but 2nd place went up to Master League I; the group before it (2024-02) is ' +
      'incomplete (6 clans / 12 wars stored), so the stored league around it is unreliable.',
  };
  const seasons = sortSeasonsChronologically(loadSeasons());
  const results = seasons.slice(0, -1).map((s, i) => {
    const next = seasons[i + 1]!;
    const ended = s.wars.filter((w) => w.state === 'warEnded').length;
    const expectedWars = (s.clans.length / 2) * 7;
    if (s.state !== 'ended') return { id: s.id, skipped: 'season not ended' };
    if (!s.league || s.league.id === 48000000) return { id: s.id, skipped: 'unranked: the next league comes from placement' };
    if (s.clans.length !== 8 || ended < expectedWars) return { id: s.id, skipped: `only ${ended} of ${expectedWars} wars stored` };
    const st = computeStandings(s, OUR_CLAN, { simulate: false });
    const rule = leagueRule(s.league, s.startTime)!;
    const expected = leagueMove(rule, st.ourRank!, st.rows.length);
    const actual = next.league!.id - s.league.id;
    return { id: s.id, rank: st.ourRank!, era: rule.era, spots: `${rule.promote}/${rule.demote}`, expected, actual };
  });
  const checked = results.filter((r): r is Extract<(typeof results)[number], { expected: number }> => 'expected' in r);

  it('every complete season is consistent with the next season’s league (except documented anomalies)', () => {
    const inconsistent = checked.filter((r) => r.expected !== r.actual).map((r) => r.id);
    expect(inconsistent).toEqual(Object.keys(KNOWN_ANOMALIES));
    expect(checked.length).toBeGreaterThanOrEqual(30);
  });

  it('skips only seasons with a reason (incomplete groups, unranked)', () => {
    const skipped = results.filter((r) => 'skipped' in r);
    // Stored history as of Dec 2026 (later collected seasons may add skips, each with its reason).
    expect(skipped.map((r) => r.id)).toEqual(expect.arrayContaining(['2023-09', '2024-02', '2024-10', '2024-11', '2025-04', '2025-05']));
    expect(skipped.length).toBeLessThanOrEqual(results.length / 4);
    for (const r of skipped) expect((r as { skipped: string }).skipped).toMatch(/wars stored|unranked|not ended/);
  });

  it('checks every season from 2025-09 through 2026-11-02 (all three eras)', () => {
    const ids = seasons.map((s) => s.id);
    const span = ids.slice(ids.indexOf('2025-09'), ids.indexOf('2026-11-02') + 1);
    expect(span).toHaveLength(16);
    const byId = new Map(checked.map((r) => [r.id, r]));
    for (const id of span) {
      const r = byId.get(id);
      expect(r, id).toBeDefined();
      expect(r!.actual, id).toBe(r!.expected);
    }
    // The decisive observations behind the table.
    expect(byId.get('2025-10')).toMatchObject({ rank: 2, spots: '1/2', expected: 0 }); // ML I, pre-2026-05
    expect(byId.get('2026-03')).toMatchObject({ rank: 2, spots: '1/2', expected: 0 }); // CL III, pre-2026-05
    expect(byId.get('2026-07-01')).toMatchObject({ rank: 2, era: '2026-05..09', spots: '2/2', expected: 1 });
    expect(byId.get('2026-08-02')).toMatchObject({ rank: 2, era: '2026-05..09', spots: '2/2', expected: 1 });
    expect(byId.get('2026-09-02')).toMatchObject({ rank: 8, era: '2026-05..09', spots: '4/1', expected: -1 });
    expect(byId.get('2026-10-02')).toMatchObject({ rank: 4, era: 'current', spots: '1/2', expected: 0 });
    expect(byId.get('2026-11-02')).toMatchObject({ rank: 7, era: 'current', spots: '1/2', expected: -1 });
  });
});
