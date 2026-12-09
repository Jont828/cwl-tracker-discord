import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../../src/core/config';
import { ROYALEAPI_PROXY_BASE_URL } from '../../src/core/sources/official';
import { clearLiveCache, getLiveSeason, LIVE_FAILURE_BACKOFF_MS, LIVE_STALE_MAX_MS, LIVE_TTL_MS, liveSeasonAgeMs } from '../../src/worker/live';
import { clearSnapshotCache, isSnapshot, loadSnapshot, SNAPSHOT_FAILURE_BACKOFF_MS, SNAPSHOT_TTL_MS, snapshotUrl } from '../../src/worker/snapshot-loader';
import { fakeSnapshot, jsonResponse, mockFetch, SITE, SNAPSHOT_URL } from './helpers';

const env = { SITE_URL: SITE };

beforeEach(() => {
  clearSnapshotCache();
  clearLiveCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A controllable clock. */
function clock(start = 1_765_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe('snapshotUrl', () => {
  it('uses SITE_URL (any trailing slash) or the configured site', () => {
    expect(snapshotUrl({ SITE_URL: 'https://example.test/cwl' })).toBe('https://example.test/cwl/data/snapshot.json');
    expect(snapshotUrl({ SITE_URL: 'https://example.test/cwl//' })).toBe('https://example.test/cwl/data/snapshot.json');
    expect(snapshotUrl({})).toBe(`${CONFIG.siteUrl}data/snapshot.json`);
  });
});

describe('loadSnapshot', () => {
  const snapshot = fakeSnapshot([{ tag: '#JPYJVQYG', name: 'Lord Thanatos' }]);

  it('caches for the TTL, then refetches', async () => {
    const c = clock();
    const mock = mockFetch({ [SNAPSHOT_URL]: () => jsonResponse(snapshot) });
    expect(await loadSnapshot(env, mock.fetch, { now: c.now })).toEqual(snapshot);
    c.advance(SNAPSHOT_TTL_MS - 1);
    await loadSnapshot(env, mock.fetch, { now: c.now });
    expect(mock.calls).toHaveLength(1);
    c.advance(2);
    await loadSnapshot(env, mock.fetch, { now: c.now });
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]?.headers.accept).toBe('application/json');
  });

  it('returns undefined when the site is down and nothing is cached', async () => {
    const mock = mockFetch({ [SNAPSHOT_URL]: () => new Response('oops', { status: 500 }) });
    expect(await loadSnapshot(env, mock.fetch)).toBeUndefined();
  });

  it('rejects JSON that is not a snapshot', async () => {
    const mock = mockFetch({ [SNAPSHOT_URL]: () => jsonResponse({ hello: 'world' }) });
    expect(await loadSnapshot(env, mock.fetch)).toBeUndefined();
    expect(isSnapshot(snapshot)).toBe(true);
    expect(isSnapshot({ schemaVersion: 2, players: [], generatedAt: 'x' })).toBe(false);
  });

  it('serves the last good snapshot when a refresh fails', async () => {
    const c = clock();
    let up = true;
    const mock = mockFetch({ [SNAPSHOT_URL]: () => (up ? jsonResponse(snapshot) : new Response('down', { status: 503 })) });
    await loadSnapshot(env, mock.fetch, { now: c.now });
    up = false;
    c.advance(SNAPSHOT_TTL_MS + 1);
    expect(await loadSnapshot(env, mock.fetch, { now: c.now })).toEqual(snapshot);
  });

  it('times out a hanging fetch and backs off for same-budget callers only', async () => {
    const c = clock();
    const hang = mockFetch({ [SNAPSHOT_URL]: () => new Promise<Response>(() => {}) });
    const started = Date.now();
    expect(await loadSnapshot(env, hang.fetch, { timeoutMs: 40, now: c.now })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);

    const ok = mockFetch({ [SNAPSHOT_URL]: () => jsonResponse(snapshot) });
    expect(await loadSnapshot(env, ok.fetch, { timeoutMs: 40, now: c.now })).toBeUndefined();
    expect(ok.calls).toHaveLength(0);
    expect(await loadSnapshot(env, ok.fetch, { timeoutMs: 5000, now: c.now })).toEqual(snapshot);
    expect(ok.calls).toHaveLength(1);
  });

  it('retries after the failure backoff', async () => {
    const c = clock();
    const down = mockFetch({ [SNAPSHOT_URL]: () => new Response('down', { status: 503 }) });
    await loadSnapshot(env, down.fetch, { now: c.now });
    const ok = mockFetch({ [SNAPSHOT_URL]: () => jsonResponse(snapshot) });
    await loadSnapshot(env, ok.fetch, { now: c.now });
    expect(ok.calls).toHaveLength(0);
    c.advance(SNAPSHOT_FAILURE_BACKOFF_MS);
    expect(await loadSnapshot(env, ok.fetch, { now: c.now })).toEqual(snapshot);
  });
});

describe('getLiveSeason', () => {
  const ours = '#JYVRY0L';
  const base = 'https://proxy.example/v1';
  const groupUrl = `${base}/clans/%23JYVRY0L/currentwar/leaguegroup`;
  const member = (tag: string, i: number) => ({ tag, name: `P${i}`, townhallLevel: 19, mapPosition: i + 1, attacks: [] });
  const war = (clanTag: string, opponentTag: string, state = 'inWar') => ({
    state,
    teamSize: 2,
    preparationStartTime: '20261207T230000.000Z',
    startTime: '20261208T230000.000Z',
    endTime: '20261209T230000.000Z',
    clan: { tag: clanTag, name: 'A', stars: 3, destructionPercentage: 50, attacks: 1, members: [member('#P1', 0), member('#P2', 1)] },
    opponent: { tag: opponentTag, name: 'B', stars: 1, destructionPercentage: 20, attacks: 1, members: [member('#Q1', 0), member('#Q2', 1)] },
  });
  const group = {
    state: 'inWar',
    season: '2026-12',
    clans: [],
    rounds: [{ warTags: ['#2PP', '#2QQ'] }, { warTags: ['#0', '#0'] }],
  };

  function liveApi() {
    return mockFetch({
      [groupUrl]: () => jsonResponse(group),
      [`${base}/clanwarleagues/wars/%232PP`]: () => jsonResponse(war('#8YY', '#9UU')),
      [`${base}/clanwarleagues/wars/%232QQ`]: () => jsonResponse(war('#2CC', ours)),
    });
  }

  it('is undefined without a token and never calls the API', async () => {
    const mock = liveApi();
    expect(await getLiveSeason({ DISCORD_PUBLIC_KEY: '', DISCORD_APPLICATION_ID: '' }, { fetchImpl: mock.fetch })).toBeUndefined();
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it("fetches our clan's current wars with the token, then caches for 60 s", async () => {
    const c = clock();
    const mock = liveApi();
    const env = { DISCORD_PUBLIC_KEY: '', DISCORD_APPLICATION_ID: '', COC_API_TOKEN: 'secret', COC_API_BASE_URL: base, CLAN_TAG: 'jyvryol' };
    const season = await getLiveSeason(env, { fetchImpl: mock.fetch, now: c.now });
    expect(season?.id).toBe('2026-12');
    expect(season?.wars.map((w) => [w.warTag, w.state])).toEqual([['#2QQ', 'inWar']]);
    expect(mock.calls[0]?.headers.authorization).toBe('Bearer secret');
    const callsAfterFirst = mock.calls.length;
    c.advance(LIVE_TTL_MS - 1);
    await getLiveSeason(env, { fetchImpl: mock.fetch, now: c.now });
    expect(mock.calls).toHaveLength(callsAfterFirst);
    c.advance(2);
    await getLiveSeason(env, { fetchImpl: mock.fetch, now: c.now });
    expect(mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('defaults to the RoyaleAPI proxy', async () => {
    const mock = mockFetch();
    await getLiveSeason({ DISCORD_PUBLIC_KEY: '', DISCORD_APPLICATION_ID: '', COC_API_TOKEN: 'secret' }, { fetchImpl: mock.fetch });
    expect(mock.calls[0]?.url.startsWith(`${ROYALEAPI_PROXY_BASE_URL}/clans/`)).toBe(true);
  });

  it('is undefined on API errors and backs off before retrying', async () => {
    const c = clock();
    const forbidden = mockFetch({ [groupUrl]: () => jsonResponse({ reason: 'accessDenied.invalidIp' }, 403) });
    const env = { DISCORD_PUBLIC_KEY: '', DISCORD_APPLICATION_ID: '', COC_API_TOKEN: 'secret', COC_API_BASE_URL: base };
    expect(await getLiveSeason(env, { fetchImpl: forbidden.fetch, now: c.now })).toBeUndefined();
    // The log says why (the official API's reason, e.g. a key not allow-listed for the proxy's IP) — never the token.
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('accessDenied.invalidIp'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 403'));
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('secret'));
    const working = liveApi();
    expect(await getLiveSeason(env, { fetchImpl: working.fetch, now: c.now })).toBeUndefined();
    expect(working.fetch).not.toHaveBeenCalled();
    c.advance(LIVE_FAILURE_BACKOFF_MS);
    expect((await getLiveSeason(env, { fetchImpl: working.fetch, now: c.now }))?.wars).toHaveLength(1);
  });

  it('keeps serving the last good season after a failed refresh, while it is fresh enough', async () => {
    const c = clock();
    const env = { DISCORD_PUBLIC_KEY: '', DISCORD_APPLICATION_ID: '', COC_API_TOKEN: 'secret', COC_API_BASE_URL: base };
    const first = await getLiveSeason(env, { fetchImpl: liveApi().fetch, now: c.now });
    expect(first?.wars).toHaveLength(1);
    expect(liveSeasonAgeMs(first, c.now())).toBe(0);
    // One failed refresh after the TTL: the earlier season, not "no live data".
    c.advance(LIVE_TTL_MS + 1);
    const forbidden = mockFetch({ [groupUrl]: () => jsonResponse({ reason: 'accessDenied.invalidIp' }, 403) });
    expect(await getLiveSeason(env, { fetchImpl: forbidden.fetch, now: c.now })).toBe(first);
    expect(liveSeasonAgeMs(first, c.now())).toBe(LIVE_TTL_MS + 1);
    // Within the backoff: still that season, and no call.
    c.advance(10_000);
    const working = liveApi();
    expect(await getLiveSeason(env, { fetchImpl: working.fetch, now: c.now })).toBe(first);
    expect(working.fetch).not.toHaveBeenCalled();
    // Failing until the data is too old: nothing.
    c.advance(LIVE_STALE_MAX_MS);
    expect(await getLiveSeason(env, { fetchImpl: forbidden.fetch, now: c.now })).toBeUndefined();
    // Once the API recovers (after the backoff), fresh data again.
    c.advance(LIVE_FAILURE_BACKOFF_MS);
    const fresh = await getLiveSeason(env, { fetchImpl: working.fetch, now: c.now });
    expect(fresh?.wars).toHaveLength(1);
    expect(liveSeasonAgeMs(fresh, c.now())).toBe(0);
    expect(liveSeasonAgeMs(undefined)).toBeUndefined();
  });

  it('is undefined (not an error) when the clan is not in CWL', async () => {
    const mock = mockFetch();
    const env = { DISCORD_PUBLIC_KEY: '', DISCORD_APPLICATION_ID: '', COC_API_TOKEN: 'secret', COC_API_BASE_URL: base };
    expect(await getLiveSeason(env, { fetchImpl: mock.fetch })).toBeUndefined();
    expect(console.warn).not.toHaveBeenCalled();
  });
});
