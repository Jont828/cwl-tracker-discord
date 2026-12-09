import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../../src/core/analytics/types';
import { sidesFor, sortSeasonsChronologically } from '../../src/core/normalize';
import { createDefaultRegistry } from '../../src/worker/handlers';
import { playerChoice, resolvePlayer, searchPlayers, searchSeasons, seasonChoice, validPlayers, type PlayerLike, type SeasonLike } from '../../src/worker/handlers/autocomplete';
import { handleAutocomplete } from '../../src/worker/router';
import { loadSeasons, OUR_CLAN } from '../helpers/data';
import { snapshotCopy } from './fixtures';
import { autocompleteInteraction, makeEnv, makeKeys } from './helpers';

const players: PlayerLike[] = [
  { tag: '#JPYJVQYG', name: 'Lord Thanatos', th: 19, inCurrentRoster: true, rating: { xTriple: 0.95 } },
  { tag: '#2QYRLL0C', name: 'ThanatosKorgano', th: 18, inCurrentRoster: false, rating: { xTriple: 0.7 } },
  { tag: '#9VGPL8QJ', name: 'Captain Hook', th: 19, inCurrentRoster: true, rating: { xTriple: 0.6 } },
  { tag: '#88UU22PP', name: 'hook', th: 17, inCurrentRoster: false, rating: { xTriple: 0.3 } },
  { tag: '#LQ0GRJCU', name: 'Bench Warmer', th: 19, inCurrentRoster: true, rating: { xTriple: 0.4 } },
];

const tags = (list: PlayerLike[]) => list.map((p) => p.tag);

describe('searchPlayers', () => {
  it('ranks exact > prefix/word prefix > substring, then roster and strength', () => {
    expect(tags(searchPlayers(players, 'hook'))).toEqual(['#88UU22PP', '#9VGPL8QJ']);
    expect(tags(searchPlayers(players, 'THANATOS'))).toEqual(['#JPYJVQYG', '#2QYRLL0C']);
    expect(tags(searchPlayers(players, 'arm'))).toEqual(['#LQ0GRJCU']);
    expect(searchPlayers(players, 'zzz')).toEqual([]);
  });

  it('matches tags typed with or without "#", and the letter O for zero', () => {
    expect(tags(searchPlayers(players, '#jpyj'))).toEqual(['#JPYJVQYG']);
    expect(tags(searchPlayers(players, 'LQOGR'))).toEqual(['#LQ0GRJCU']);
  });

  it('lists the current roster first, strongest first, for an empty query', () => {
    expect(tags(searchPlayers(players, '  '))).toEqual(['#JPYJVQYG', '#9VGPL8QJ', '#LQ0GRJCU', '#2QYRLL0C', '#88UU22PP']);
    expect(searchPlayers(players, '', 2)).toHaveLength(2);
  });
});

describe('resolvePlayer', () => {
  it('accepts a tag, an exact name, or an unambiguous partial name', () => {
    expect(resolvePlayer(players, 'jpyjvqyg')?.name).toBe('Lord Thanatos');
    expect(resolvePlayer(players, '#JPYJVQYG')?.name).toBe('Lord Thanatos');
    expect(resolvePlayer(players, 'HOOK')?.tag).toBe('#88UU22PP');
    expect(resolvePlayer(players, 'korg')?.tag).toBe('#2QYRLL0C');
    expect(resolvePlayer(players, 'thanatos')).toBeUndefined();
    expect(resolvePlayer(players, '')).toBeUndefined();
  });
});

describe('playerChoice', () => {
  it('shows name, TH and tag, and submits the tag', () => {
    expect(playerChoice(players[0] as PlayerLike)).toEqual({ name: 'Lord Thanatos · TH19 · #JPYJVQYG', value: '#JPYJVQYG' });
    expect(playerChoice({ tag: '#ABC', name: 'x'.repeat(200) }).name).toHaveLength(100);
  });
});

describe('real data', () => {
  /** Our clan's war participants (latest name/TH), flagged when in the latest season's lineups. */
  function ourPlayers(): PlayerLike[] {
    const seasons = sortSeasonsChronologically(loadSeasons());
    const latest = seasons.at(-1);
    const byTag = new Map<string, PlayerLike>();
    for (const season of seasons) {
      for (const war of season.wars) {
        const sides = sidesFor(war, OUR_CLAN);
        if (!sides) continue;
        for (const m of sides.us.members) byTag.set(m.tag, { tag: m.tag, name: m.name, th: m.th, inCurrentRoster: season === latest });
      }
    }
    return [...byTag.values()];
  }

  it('finds the war leader by name and by tag among every historical player', () => {
    const all = ourPlayers();
    expect(all.length).toBeGreaterThan(30);
    expect(searchPlayers(all, 'thanatos')[0]?.tag).toBe('#JPYJVQYG');
    expect(resolvePlayer(all, '#jpyjvqyg')?.name).toBe('Lord Thanatos');
    expect(resolvePlayer(all, 'lord thanatos')?.tag).toBe('#JPYJVQYG');
  });

  it('every current-roster player is found by their own name, and every choice fits Discord limits', () => {
    const all = ourPlayers();
    const roster = all.filter((p) => p.inCurrentRoster);
    expect(roster.length).toBeGreaterThanOrEqual(15);
    for (const p of roster) expect(tags(searchPlayers(all, p.name))).toContain(p.tag);
    for (const p of all) {
      const choice = playerChoice(p);
      expect(choice.name.length).toBeLessThanOrEqual(100);
      expect(String(choice.value).length).toBeLessThanOrEqual(100);
    }
    expect(tags(searchPlayers(all, '', all.length)).slice(0, roster.length).sort()).toEqual(tags(roster).sort());
  });
});

describe('seasons', () => {
  const seasons: SeasonLike[] = [
    { id: '2026-06-16', index: 34, league: { name: 'Champion League III' }, rank: 3, wins: 4, losses: 3 },
    { id: '2026-06', index: 33, league: { name: 'Champion League III' }, rank: 5, wins: 3, losses: 4 },
    { id: '2026-11-02', index: 39, league: { name: 'Champion League II' }, rank: 7, wins: 2, losses: 5, ties: 0 },
    { id: '2026-12-01', index: 40, league: { name: 'Champion League III' } },
  ];

  it('lists newest first (by index, not by id) and filters by id or league', () => {
    expect(searchSeasons(seasons, '').map((s) => s.id)).toEqual(['2026-12-01', '2026-11-02', '2026-06-16', '2026-06']);
    expect(searchSeasons(seasons, '2026-06').map((s) => s.id)).toEqual(['2026-06-16', '2026-06']);
    expect(searchSeasons(seasons, 'champion league iii').map((s) => s.id)).toEqual(['2026-12-01', '2026-06-16', '2026-06']);
    expect(searchSeasons(seasons, ' 11-02 ').map((s) => s.id)).toEqual(['2026-11-02']);
    expect(searchSeasons(seasons, 'titan')).toEqual([]);
    expect(searchSeasons(seasons, '', 2)).toHaveLength(2);
  });

  it('shows league and placing, and submits the id', () => {
    expect(seasonChoice(seasons[2]!)).toEqual({ name: '2026-11-02 · Champion League II · 7th, 2W 5L', value: '2026-11-02' });
    expect(seasonChoice(seasons[3]!)).toEqual({ name: '2026-12-01 · Champion League III', value: '2026-12-01' });
  });
});

describe('corrupted snapshot values never reach Discord as choices', () => {
  async function choices(snapshot: Snapshot, sub: string, option: string, query: string) {
    const env = makeEnv(await makeKeys());
    const res = await handleAutocomplete(autocompleteInteraction(sub, option, query), env, createDefaultRegistry(), { loadSnapshot: async () => snapshot });
    return (res as { data: { choices: { name: string; value: unknown }[] } }).data.choices;
  }

  it('players with a non-string tag or name, and seasons with a non-string id, are skipped', async () => {
    const snapshot = snapshotCopy();
    const bad = snapshot.players.slice(0, 4) as unknown as Record<string, unknown>[];
    bad[0]!.tag = 12345;
    bad[1]!.tag = null;
    bad[2]!.tag = {};
    bad[3]!.name = 1e21;
    (snapshot.seasons.at(-1) as unknown as Record<string, unknown>).id = 7;
    for (const [sub, option, query] of [
      ['player', 'player', ''],
      ['flags', 'player', 'a'],
      ['war', 'season', ''],
      ['review', 'season', '20'],
    ] as const) {
      const list = await choices(snapshot, sub, option, query);
      expect(list.length, `${sub}.${option}`).toBeGreaterThan(0);
      for (const c of list) {
        expect(typeof c.value, JSON.stringify(c)).toBe('string');
        expect((c.value as string).length).toBeGreaterThan(0);
      }
    }
    expect(validPlayers([{ tag: '#A', name: 'a' }, { tag: 5, name: 'b' }, null, { tag: '#C' }, { tag: '', name: 'd' }])).toEqual([{ tag: '#A', name: 'a' }]);
    expect(validPlayers(undefined)).toEqual([]);
  });
});
