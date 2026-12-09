import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearSiteJsonCache,
  fileSafe,
  loadSiteJson,
  playerDetailPath,
  seasonDetailPath,
  SITE_JSON_CACHE_ENTRIES,
  SITE_JSON_TTL_MS,
  siteFileUrl,
} from '../../src/worker/site-data';
import { jsonResponse, mockFetch, SITE } from './helpers';

const env = { SITE_URL: SITE };

beforeEach(() => {
  clearSiteJsonCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function clock(start = 1_765_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

describe('paths', () => {
  it('match scripts/build-snapshot.ts file names', () => {
    expect(playerDetailPath('#JPYJVQYG')).toBe('data/players/JPYJVQYG.json');
    expect(seasonDetailPath('2026-12-01')).toBe('data/seasons/2026-12-01.json');
    expect(fileSafe('a/b c#d')).toBe('a_b_c_d');
    expect(siteFileUrl({ SITE_URL: 'https://x.test/site' }, '/data/a.json')).toBe('https://x.test/site/data/a.json');
  });
});

describe('loadSiteJson', () => {
  const url = `${SITE}data/players/JPYJVQYG.json`;

  it('fetches, caches for the TTL, then refetches', async () => {
    const c = clock();
    const mock = mockFetch({ [url]: () => jsonResponse({ attacks: [1] }) });
    expect(await loadSiteJson(env, 'data/players/JPYJVQYG.json', mock.fetch, { now: c.now })).toEqual({ attacks: [1] });
    c.advance(SITE_JSON_TTL_MS - 1);
    await loadSiteJson(env, 'data/players/JPYJVQYG.json', mock.fetch, { now: c.now });
    expect(mock.calls).toHaveLength(1);
    c.advance(2);
    await loadSiteJson(env, 'data/players/JPYJVQYG.json', mock.fetch, { now: c.now });
    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]?.headers.accept).toBe('application/json');
  });

  it('is undefined on HTTP errors and bad JSON, never throws', async () => {
    const down = mockFetch({ [url]: () => new Response('nope', { status: 404 }) });
    expect(await loadSiteJson(env, 'data/players/JPYJVQYG.json', down.fetch)).toBeUndefined();
    const garbage = mockFetch({ [url]: () => new Response('{not json', { status: 200 }) });
    expect(await loadSiteJson(env, 'data/players/JPYJVQYG.json', garbage.fetch)).toBeUndefined();
    const broken = mockFetch({ [url]: () => Promise.reject(new Error('network')) });
    expect(await loadSiteJson(env, 'data/players/JPYJVQYG.json', broken.fetch)).toBeUndefined();
  });

  it('gives up on a hanging fetch within the timeout', async () => {
    const hang = mockFetch({ [url]: () => new Promise<Response>(() => {}) });
    const started = Date.now();
    expect(await loadSiteJson(env, 'data/players/JPYJVQYG.json', hang.fetch, { timeoutMs: 30 })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('serves the stale copy when a refresh fails, and keeps at most a few files', async () => {
    const c = clock();
    let up = true;
    const mock = mockFetch({ [SITE]: (u) => (up ? jsonResponse({ u }) : new Response('down', { status: 503 })) });
    await loadSiteJson(env, 'data/players/A.json', mock.fetch, { now: c.now });
    up = false;
    c.advance(SITE_JSON_TTL_MS + 1);
    expect(await loadSiteJson(env, 'data/players/A.json', mock.fetch, { now: c.now })).toEqual({ u: `${SITE}data/players/A.json` });
    up = true;
    for (let i = 0; i < SITE_JSON_CACHE_ENTRIES + 3; i++) await loadSiteJson(env, `data/players/P${i}.json`, mock.fetch, { now: c.now });
    const before = mock.calls.length;
    await loadSiteJson(env, 'data/players/P0.json', mock.fetch, { now: c.now }); // evicted → refetched
    expect(mock.calls.length).toBe(before + 1);
    await loadSiteJson(env, `data/players/P${SITE_JSON_CACHE_ENTRIES + 2}.json`, mock.fetch, { now: c.now }); // still cached
    expect(mock.calls.length).toBe(before + 1);
  });
});
