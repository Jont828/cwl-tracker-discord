/**
 * One collect run (scripts/collect.ts) without the network: which stored seasons are fetched again (an ended season
 * whose last round ClashKing hasn't embedded yet), ClashKing outages, change detection against the files as loaded,
 * and the offline import.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  collect,
  collectHistory,
  describeError,
  ENDED_SEASON_GRACE_MS,
  missingWars,
  parseArgs,
  SeasonSet,
  storedSeasonStatus,
  type Args,
  type CollectStore,
  type HistorySource,
  type LiveSource,
  type MetaSource,
} from '../scripts/collect';
import type { RawLeagueGroup } from '../src/core/coc-api-types';
import type { ClanMeta } from '../src/core/snapshot';
import type { Season } from '../src/core/types';
import { loadSeasons, OUR_CLAN } from './helpers/data';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-08T23:52:00.000Z');
const ARGS: Args = { full: false, noLive: false, noMeta: false };
const ENDED = { state: 'ended' };

/** JSON round trip, as the file store does. */
const json = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const stored = (id: string): Season => json(loadSeasons().find((s) => s.id === id)!);
const iso = (ms: number) => new Date(ms).toISOString();

const NOV = '2026-11-02';
const CURRENT = '2026-12-01';
/** 2026-11-02 as stored: ended, all 28 wars. */
const nov = stored(NOV);
/** ClashKing's group before it embedded round 7 (only `{ tag }` stubs there): still in war, or already 'ended'. */
const withoutRound7 = (s: Season, state: Season['state']): Season => ({ ...s, state, wars: s.wars.filter((w) => w.round < 7) });
const ROUND6_END = Math.max(...nov.wars.filter((w) => w.round === 6).map((w) => Date.parse(w.endTime!)));

/** A ClashKing stand-in serving `groups()` (season → group; an Error is thrown instead). `down` fails every call. */
function fakeClashKing(groups: () => Record<string, Season | Error>, opts: { down?: Error; clock?: () => number } = {}) {
  const requests: string[] = [];
  const fail = (what: string) => {
    requests.push(what);
    if (opts.down) throw opts.down;
  };
  const ck: HistorySource & MetaSource = {
    listSeasons: async () => {
      fail('seasons');
      return Object.entries(groups()).map(([season, g]) => ({ season, state: g instanceof Error ? 'ended' : g.state, warSize: 15 }));
    },
    getSeason: async (_clan, season) => {
      fail(`group ${season}`);
      const g = groups()[season!];
      if (g instanceof Error) throw g;
      return g && { ...json(g), source: 'clashking', fetchedAt: iso((opts.clock ?? (() => NOW))()) };
    },
    getClanMembers: async () => {
      fail('members');
      return undefined;
    },
    getWarPointer: async () => {
      fail('war');
      return undefined;
    },
  };
  return { ck, requests };
}

/** data/ in memory (JSON text per file, like the file store). */
function memoryStore(seasons: Season[]) {
  const files = new Map(seasons.map((s) => [s.id, JSON.stringify(s)]));
  const state = { index: undefined as string | undefined, writes: [] as string[], lives: [] as (Season | undefined)[], metas: [] as ClanMeta[] };
  const store: CollectStore = {
    loadAllSeasons: async () => [...files.values()].map((t) => JSON.parse(t) as Season),
    saveSeason: async (s) => {
      files.set(s.id, JSON.stringify(s));
      state.writes.push(s.id);
    },
    saveIndex: async (i) => {
      state.index = JSON.stringify(i);
    },
    saveLive: async (s) => {
      state.lives.push(s && json(s));
    },
    saveMeta: async (m) => {
      state.metas.push(m);
    },
  };
  const file = (id: string) => JSON.parse(files.get(id)!) as Season;
  return { store, files, file, state };
}

describe('storedSeasonStatus: which ClashKing seasons are fetched again', () => {
  it('fetches a season not stored yet, or not ended (by ClashKing or in the stored copy)', () => {
    expect(storedSeasonStatus(undefined, ENDED, NOW).kind).toBe('fetch');
    expect(storedSeasonStatus(nov, { state: 'inWar' }, NOW).kind).toBe('fetch');
    expect(storedSeasonStatus({ ...nov, state: 'inWar' }, ENDED, NOW).kind).toBe('fetch');
  });

  it('skips an ended season with every scheduled war stored', () => {
    expect(missingWars(nov)).toEqual({ count: 0, rounds: [] });
    expect(storedSeasonStatus(nov, ENDED, NOW)).toEqual({ kind: 'complete' });
  });

  it('keeps fetching an ended season whose last round is missing until 3 days after its last stored war', () => {
    const lagging = withoutRound7(nov, 'ended');
    expect(missingWars(lagging)).toEqual({ count: 4, rounds: [7] });
    const within = storedSeasonStatus(lagging, ENDED, ROUND6_END + DAY);
    expect(within.kind).toBe('fetch');
    expect(within.kind === 'fetch' && within.reason).toContain('4 wars not stored yet (round 7)');
    expect(storedSeasonStatus(lagging, ENDED, ROUND6_END + ENDED_SEASON_GRACE_MS).kind).toBe('fetch');
    expect(storedSeasonStatus(lagging, ENDED, ROUND6_END + ENDED_SEASON_GRACE_MS + 1)).toEqual({ kind: 'gap', missing: 4, rounds: [7] });
  });

  it("finds exactly the stored history's permanent ClashKing gaps", () => {
    const notComplete = Object.fromEntries(
      loadSeasons()
        .filter((s) => s.state === 'ended')
        .map((s) => [s.id, storedSeasonStatus(s, ENDED, NOW)] as const)
        .filter(([, st]) => st.kind !== 'complete')
        .map(([id, st]) => [id, st.kind === 'gap' ? st.missing : st.kind]),
    );
    expect(notComplete).toEqual({ '2024-02': 3, '2024-10': 7, '2024-11': 6, '2025-04': 7, '2025-05': 3 });
  });

  it('counts unscheduled slots and rounds missing from a short schedule', () => {
    const r7 = nov.wars.filter((w) => w.round < 7);
    expect(missingWars({ ...nov, rounds: nov.rounds.slice(0, 6), wars: r7 })).toEqual({ count: 4, rounds: [7] });
    const unscheduled = nov.rounds.map((r, i) => (i === 6 ? { warTags: r.warTags.map(() => '#0') } : r));
    expect(missingWars({ ...nov, rounds: unscheduled, wars: r7 })).toEqual({ count: 4, rounds: [7] });
    // A 6-clan group plays 5 rounds of 3 wars.
    const small = stored('2024-02');
    expect(small.clans).toHaveLength(6);
    expect(missingWars({ ...small, rounds: small.rounds.slice(0, 4) }).rounds).toContain(5);
  });

  it('without any stored war, counts the grace period from about 10 days after the date in the id', () => {
    const empty = { ...nov, wars: [] };
    expect(storedSeasonStatus(empty, ENDED, Date.parse('2026-11-14T23:00:00Z')).kind).toBe('fetch');
    expect(storedSeasonStatus(empty, ENDED, Date.parse('2026-11-15T01:00:00Z')).kind).toBe('gap');
  });
});

describe('collect: an ended season whose last round ClashKing has not embedded yet', () => {
  const run = (data: ReturnType<typeof memoryStore>, ck: HistorySource & MetaSource, now: number, args: Partial<Args> = {}) =>
    collect({ args: { ...ARGS, noMeta: true, ...args }, clanTag: OUR_CLAN, ck, store: data.store, now: () => now, pauseMs: 0 });

  it('re-fetches it until the wars arrive, then stops', async () => {
    // Stored mid-CWL with rounds 1–6; ClashKing then marks the group ended before embedding round 7.
    const data = memoryStore([withoutRound7(nov, 'inWar')]);
    let group = withoutRound7(nov, 'ended');
    const { ck, requests } = fakeClashKing(() => ({ [NOV]: group }));

    await run(data, ck, ROUND6_END + DAY);
    expect(data.file(NOV)).toMatchObject({ state: 'ended' });
    expect(data.file(NOV).wars).toHaveLength(24);

    // ClashKing caught up: the season is fetched again although it is 'ended' with wars stored.
    group = nov;
    requests.length = 0;
    const caughtUp = await run(data, ck, ROUND6_END + 2 * DAY);
    expect(requests).toEqual(['seasons', `group ${NOV}`]);
    expect(caughtUp.updated).toEqual([NOV]);
    expect(data.file(NOV).wars).toHaveLength(28);

    // Complete now: not fetched again.
    requests.length = 0;
    await run(data, ck, ROUND6_END + 2.5 * DAY);
    expect(requests).toEqual(['seasons']);
  });

  it('after the grace period it is reported as a permanent gap and only --full fetches it', async () => {
    const lagging = withoutRound7(nov, 'ended');
    const data = memoryStore([lagging]);
    const { ck, requests } = fakeClashKing(() => ({ [NOV]: lagging }));
    const lines: string[] = [];
    const set = new SeasonSet(await data.store.loadAllSeasons());
    const later = ROUND6_END + ENDED_SEASON_GRACE_MS + DAY;
    const r = await collectHistory(ck, OUR_CLAN, set, { now: () => later, log: (...m) => lines.push(m.join(' ')), pauseMs: 0 });
    expect(requests).toEqual(['seasons']);
    expect(r).toMatchObject({ status: 'ok', fetched: [], gaps: [{ id: NOV, missing: 4, rounds: [7] }] });
    expect(lines.at(-1)).toBe('ended seasons with wars ClashKing never stored (not re-fetched; --full retries): 2026-11-02 (4)');

    requests.length = 0;
    await collectHistory(ck, OUR_CLAN, set, { full: true, now: () => later, pauseMs: 0 });
    expect(requests).toEqual(['seasons', `group ${NOV}`]);
  });
});

describe('collect: ClashKing failures', () => {
  const refused = new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }),
  });

  it('describes errors with their cause', () => {
    expect(describeError(refused)).toBe('fetch failed (connect ECONNREFUSED 127.0.0.1:443)');
    expect(describeError(new TypeError('fetch failed', { cause: Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }) }))).toBe(
      'fetch failed (ECONNREFUSED)',
    );
    expect(describeError(new Error('GET x -> HTTP 503'))).toBe('GET x -> HTTP 503');
    expect(describeError('boom')).toBe('boom');
  });

  it('an outage keeps the stored history, still runs meta and the official API, writes live.json and resolves', async () => {
    const current = stored(CURRENT);
    const data = memoryStore([nov, current]);
    const { ck, requests } = fakeClashKing(() => ({}), { down: refused });
    let officialCalls = 0;
    const official: LiveSource = {
      getCurrentSeason: async () => {
        officialCalls++;
        return { ...json(current), source: 'official', fetchedAt: iso(NOW) };
      },
    };
    const warnings: string[] = [];
    const r = await collect({
      args: ARGS,
      clanTag: OUR_CLAN,
      ck,
      official: () => official,
      store: data.store,
      now: () => NOW,
      warn: (...m) => warnings.push(m.join(' ')),
      pauseMs: 0,
    });
    expect(r.history).toBe('unavailable');
    expect(r.historyError).toBe('season list: fetch failed (connect ECONNREFUSED 127.0.0.1:443)');
    expect(warnings[0]).toBe(
      'ClashKing unavailable (season list: fetch failed (connect ECONNREFUSED 127.0.0.1:443)); keeping the 2 stored seasons as they are',
    );
    expect(requests).toEqual(['seasons', 'members', 'war']);
    // Both meta parts failed too: data/meta.json keeps the last good member list.
    expect(r.meta).toBeUndefined();
    expect(data.state.metas).toEqual([]);
    expect(officialCalls).toBe(1);
    expect(r.live?.id).toBe(CURRENT);
    expect(data.state.lives.map((s) => s?.id)).toEqual([CURRENT]);
    // The official API's ended wars still reach the history; nothing else is rewritten.
    expect(r.updated).toEqual([CURRENT]);
    expect(data.file(NOV)).toEqual(nov);
  });

  it('a season that fails to load does not stop the others', async () => {
    const data = memoryStore([withoutRound7(nov, 'inWar')]);
    const { ck } = fakeClashKing(() => ({ [CURRENT]: new Error('GET group -> HTTP 500'), [NOV]: nov }));
    const set = new SeasonSet(await data.store.loadAllSeasons());
    const warnings: string[] = [];
    const r = await collectHistory(ck, OUR_CLAN, set, { now: () => NOW, warn: (...m) => warnings.push(m.join(' ')), pauseMs: 0 });
    expect(r).toMatchObject({ status: 'partial', fetched: [NOV], failed: [CURRENT], error: `${CURRENT}: GET group -> HTTP 500` });
    expect(warnings).toEqual([`  ${CURRENT}: fetch failed, keeping the stored copy (GET group -> HTTP 500)`]);
    expect(set.get(NOV)?.wars).toHaveLength(28);
  });
});

describe('collect: change detection against the files as loaded', () => {
  it("doesn't rewrite a season when ClashKing's frozen group and the official API's current one disagree", async () => {
    // ClashKing's group copy is from the start of the season; the official API reports the clan level after a level-up.
    const current = stored(CURRENT);
    const levelledUp = current.clans.map((c) => (c.tag === OUR_CLAN ? { ...c, clanLevel: (c.clanLevel ?? 0) + 1 } : c));
    const data = memoryStore([current]);
    let clock = NOW;
    const { ck } = fakeClashKing(() => ({ [CURRENT]: current }), { clock: () => clock });
    const official: LiveSource = {
      getCurrentSeason: async () => ({ ...json(current), clans: json(levelledUp), source: 'official', fetchedAt: iso(clock + 1000) }),
    };
    const run = () => collect({ args: ARGS, clanTag: OUR_CLAN, ck, official: () => official, store: data.store, now: () => clock, pauseMs: 0 });

    const first = await run();
    expect(first.updated).toEqual([CURRENT]);
    expect(data.file(CURRENT).clans.find((c) => c.tag === OUR_CLAN)?.clanLevel).toBe(levelledUp.find((c) => c.tag === OUR_CLAN)?.clanLevel);
    const file = data.files.get(CURRENT);
    const index = data.state.index;

    // Every later run flips the clans to ClashKing's and back to the official API's: nothing to write.
    for (const minutes of [30, 60, 90]) {
      clock = NOW + minutes * 60_000;
      const r = await run();
      expect(r.updated).toEqual([]);
      expect(r.live?.id).toBe(CURRENT);
      expect(data.files.get(CURRENT)).toBe(file);
      expect(data.state.index).toBe(index);
    }
    expect(data.state.writes).toEqual([CURRENT]);
  });

  it('a season changed and changed back within a run gets its loaded record (and fetchedAt) back', () => {
    const set = new SeasonSet([nov]);
    set.upsert({ ...nov, clans: [], league: { id: 1, name: 'Changed' }, source: 'clashking', fetchedAt: iso(NOW) });
    set.upsert({ ...nov, source: 'clashking', fetchedAt: iso(NOW + 1000) });
    expect(set.settle()).toEqual([]);
    expect(set.get(NOV)).toBe(nov);
  });
});

describe('collect --import-dir (offline)', () => {
  let dir: string | undefined;
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('imports group files without calling ClashKing or the official API, and leaves live.json and meta.json alone', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'cwl-import-'));
    const raw: RawLeagueGroup = {
      state: 'ended',
      season: '2099-01',
      clans: [{ tag: OUR_CLAN, name: 'Reddit Alpha', clanLevel: 35, members: [] }],
      rounds: [{ warTags: ['#0'] }],
    } as unknown as RawLeagueGroup;
    await writeFile(path.join(dir, 'group_2099-01.json'), JSON.stringify(raw));
    await writeFile(path.join(dir, 'notes.json'), '{}');
    const data = memoryStore([nov]);
    const { ck, requests } = fakeClashKing(() => ({ [NOV]: nov }));
    let clientsCreated = 0;
    const lines: string[] = [];
    const r = await collect({
      args: parseArgs(['--import-dir', dir]),
      clanTag: OUR_CLAN,
      ck,
      official: () => {
        clientsCreated++;
        return { getCurrentSeason: async () => undefined };
      },
      store: data.store,
      now: () => NOW,
      log: (...m) => lines.push(m.join(' ')),
    });
    expect(clientsCreated).toBe(0);
    expect(requests).toEqual([]);
    expect(data.state.lives).toEqual([]);
    expect(data.state.metas).toEqual([]);
    expect(r).toMatchObject({ history: 'imported', updated: ['2099-01'], seasons: 2 });
    expect(lines).toContain('live: skipped (offline import); data/live.json left as is');
    expect(lines).toContain('meta: skipped (offline import); data/meta.json left as is');
  });

  it('needs a directory', () => {
    expect(() => parseArgs(['--import-dir'])).toThrow('--import-dir needs a directory');
    expect(() => parseArgs(['--import-dir', '--full'])).toThrow('--import-dir needs a directory');
  });

  it('without COC_API_TOKEN a normal run writes live.json as null (no stale battle day)', async () => {
    const data = memoryStore([nov]);
    const { ck } = fakeClashKing(() => ({ [NOV]: nov }));
    const r = await collect({ args: { ...ARGS, noMeta: true }, clanTag: OUR_CLAN, ck, store: data.store, now: () => NOW, pauseMs: 0 });
    expect(r.live).toBeUndefined();
    expect(data.state.lives).toEqual([undefined]);
  });

  it('with ClashKing up, an empty meta (no member list, not in a war) is still written', async () => {
    const data = memoryStore([nov]);
    const { ck } = fakeClashKing(() => ({ [NOV]: nov }));
    const r = await collect({ args: ARGS, clanTag: OUR_CLAN, ck, store: data.store, now: () => NOW, pauseMs: 0 });
    expect(r.meta).toEqual({ fetchedAt: iso(NOW) });
    expect(data.state.metas).toEqual([{ fetchedAt: iso(NOW) }]);
  });
});
