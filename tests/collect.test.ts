/**
 * Collector pieces that don't need the network: ClashKing member-list / current-war parsing, the client's URLs
 * (mocked fetch), the best-effort meta fetch and the data/meta.json store.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { fetchMeta, type MetaSource } from '../scripts/collect';
import { loadMeta, saveMeta } from '../scripts/lib/store';
import { ClashKingClient, parseClanMembers, parseWarPointer } from '../src/core/sources/clashking';
import type { FetchLike } from '../src/core/sources/http';
import { loadSeasons, OUR_CLAN } from './helpers/data';

/** Trimmed real payloads (2026-12-08). */
const CLAN_CACHED = {
  name: 'Reddit Alpha',
  tag: '#JYVRY0L',
  warLeague: { id: 48000016, name: 'Champion League III' },
  memberCount: 4,
  members: [
    { tag: '#20LP2LCQQ', name: 'Andrew', townHallLevel: 19 },
    { tag: '#20GVJCYPV', name: 'sonhaha', townHallLevel: 19, role: 'coLeader' },
    { tag: '#28U0QV0PP', name: 'Lord Ash', townHallLevel: 17 },
    { tag: '#jpyjvqyg', name: 'Lord Thanatos', townHallLevel: 19 },
    { tag: '#20LP2LCQQ', name: 'Andrew (dupe)', townHallLevel: 19 },
    { name: 'no tag', townHallLevel: 12 },
  ],
};
const WAR_BASIC = {
  clan: { tag: '#JYVRY0L', publicWarLog: true },
  opponent: { tag: '#YC820RLP', publicWarLog: true },
  preparationStartTime: '20261208T011545.000Z',
  endTime: '20261210T015111.790Z',
  type: 'cwl',
  warTag: '#8RPCGLP8P',
};

describe('ClashKing clan meta parsing', () => {
  it('normalizes the member list (tags, TH, role), dropping duplicates and rows without a tag', () => {
    expect(parseClanMembers(CLAN_CACHED, OUR_CLAN)).toEqual([
      { tag: '#20GVJCYPV', name: 'sonhaha', th: 19, role: 'coLeader' },
      { tag: '#20LP2LCQQ', name: 'Andrew', th: 19 },
      { tag: '#28U0QV0PP', name: 'Lord Ash', th: 17 },
      { tag: '#JPYJVQYG', name: 'Lord Thanatos', th: 19 },
    ]);
  });

  it('treats another clan, an empty list or junk as unknown', () => {
    expect(parseClanMembers(CLAN_CACHED, '#2PPQLRYVG')).toBeUndefined();
    expect(parseClanMembers({ ...CLAN_CACHED, members: [] }, OUR_CLAN)).toBeUndefined();
    expect(parseClanMembers(null, OUR_CLAN)).toBeUndefined();
    expect(parseClanMembers({ tag: OUR_CLAN } as never, OUR_CLAN)).toBeUndefined();
  });

  it('parses the current-war pointer with ISO times', () => {
    expect(parseWarPointer(WAR_BASIC)).toEqual({
      clan: { tag: '#JYVRY0L' },
      opponent: { tag: '#YC820RLP' },
      warTag: '#8RPCGLP8P',
      type: 'cwl',
      preparationStartTime: '2026-12-08T01:15:45.000Z',
      endTime: '2026-12-10T01:51:11.790Z',
    });
    // Regular war: no war tag.
    expect(parseWarPointer({ ...WAR_BASIC, type: 'random', warTag: undefined })).toEqual({
      clan: { tag: '#JYVRY0L' },
      opponent: { tag: '#YC820RLP' },
      type: 'random',
      preparationStartTime: '2026-12-08T01:15:45.000Z',
      endTime: '2026-12-10T01:51:11.790Z',
    });
  });

  it('returns undefined when not in a war', () => {
    expect(parseWarPointer({})).toBeUndefined();
    expect(parseWarPointer({ clan: { tag: '#JYVRY0L' } })).toBeUndefined();
    expect(parseWarPointer(null)).toBeUndefined();
  });
});

describe('ClashKingClient meta endpoints (mocked fetch)', () => {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    if (url.endsWith('/v2/clan/%23JYVRY0L/cached')) return Response.json(CLAN_CACHED);
    if (url.endsWith('/v2/war/%23JYVRY0L/basic')) return Response.json(WAR_BASIC);
    return new Response('not found', { status: 404 });
  };
  const ck = new ClashKingClient({ baseUrl: 'https://ck.test/', fetchImpl });

  it('fetches members and the war pointer from the documented paths', async () => {
    expect((await ck.getClanMembers(OUR_CLAN))?.map((m) => m.tag)).toHaveLength(4);
    expect(await ck.getWarPointer('jyvry0l')).toMatchObject({ warTag: '#8RPCGLP8P', opponent: { tag: '#YC820RLP' } });
    expect(calls).toEqual(['https://ck.test/v2/clan/%23JYVRY0L/cached', 'https://ck.test/v2/war/%23JYVRY0L/basic']);
  });

  it('maps 404 to undefined', async () => {
    expect(await ck.getClanMembers('#2PPQLRYVG')).toBeUndefined();
    expect(await ck.getWarPointer('#2PPQLRYVG')).toBeUndefined();
  });
});

describe('fetchMeta (best-effort)', () => {
  const NOW = () => '2026-12-08T23:28:00.000Z';
  const members = parseClanMembers(CLAN_CACHED, OUR_CLAN)!;
  const pointer = parseWarPointer(WAR_BASIC)!;
  const source = (over: Partial<MetaSource> = {}): MetaSource => ({
    getClanMembers: async () => members,
    getWarPointer: async () => pointer,
    ...over,
  });
  const fail = async (): Promise<never> => {
    throw new Error('HTTP 503');
  };

  it('collects both parts and describes the pointer by round', async () => {
    const lines: string[] = [];
    const meta = await fetchMeta(source(), OUR_CLAN, { now: NOW, log: (...m) => lines.push(m.join(' ')), seasons: loadSeasons() });
    expect(meta).toEqual({ fetchedAt: NOW(), members, warPointer: pointer });
    expect(lines).toEqual([
      'meta: 4 clan members',
      'meta: current war = 2026-12-01 round 7 vs Dutch Loyality (#YC820RLP), preparation from 2026-12-08 01:15 UTC',
    ]);
  });

  it('keeps going when a part fails, and never throws', async () => {
    const warnings: string[] = [];
    const warn = (...m: unknown[]) => warnings.push(m.join(' '));
    expect(await fetchMeta(source({ getClanMembers: fail }), OUR_CLAN, { now: NOW, warn })).toEqual({ fetchedAt: NOW(), warPointer: pointer });
    expect(await fetchMeta(source({ getWarPointer: fail }), OUR_CLAN, { now: NOW, warn })).toEqual({ fetchedAt: NOW(), members });
    expect(await fetchMeta(source({ getClanMembers: fail, getWarPointer: fail }), OUR_CLAN, { now: NOW, warn })).toEqual({ fetchedAt: NOW() });
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toContain('member list fetch failed');
    expect(warnings[1]).toContain('current-war fetch failed');
  });

  it('records "not in a war" as no pointer', async () => {
    const meta = await fetchMeta(source({ getWarPointer: async () => undefined }), OUR_CLAN, { now: NOW });
    expect(meta).toEqual({ fetchedAt: NOW(), members });
  });
});

describe('data/meta.json store', () => {
  let dir: string | undefined;
  const tmp = async () => (dir ??= await mkdtemp(path.join(tmpdir(), 'cwl-meta-')));
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('round-trips the meta', async () => {
    const file = path.join(await tmp(), 'meta.json');
    const meta = { fetchedAt: '2026-12-08T23:28:00.000Z', members: parseClanMembers(CLAN_CACHED, OUR_CLAN), warPointer: parseWarPointer(WAR_BASIC) };
    await saveMeta(meta, file);
    expect(await loadMeta(file)).toEqual(meta);
  });

  it('treats a missing, unreadable or foreign file as no meta', async () => {
    const d = await tmp();
    expect(await loadMeta(path.join(d, 'missing.json'))).toBeUndefined();
    await writeFile(path.join(d, 'junk.json'), '{not json');
    const warn = console.warn;
    console.warn = () => {};
    try {
      expect(await loadMeta(path.join(d, 'junk.json'))).toBeUndefined();
    } finally {
      console.warn = warn;
    }
    await writeFile(path.join(d, 'null.json'), 'null');
    expect(await loadMeta(path.join(d, 'null.json'))).toBeUndefined();
    await writeFile(path.join(d, 'other.json'), JSON.stringify({ members: [] }));
    expect(await loadMeta(path.join(d, 'other.json'))).toBeUndefined();
  });
});
