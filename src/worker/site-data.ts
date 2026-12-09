/**
 * Loads extra JSON files from the dashboard (data/players/<tag>.json, data/seasons/<id>.json) for the few
 * replies that need more than snapshot.json: a player's latest attacks, a past season's wars.
 *
 * Short timeout, small LRU cache of RESOLVED values only (never in-flight promises: Workers forbids
 * awaiting another request's I/O), and it never throws — callers degrade gracefully on undefined.
 */
import type { FetchLike } from '../core/sources/http';
import { siteUrlOf, type Env } from './env';
import { errorMessage, withTimeout } from './util';

/** A loaded file is reused for this long (same as the snapshot). */
export const SITE_JSON_TTL_MS = 120_000;
/** Default fetch budget: these files are optional extras, so don't keep the user waiting. */
export const SITE_JSON_TIMEOUT_MS = 2_500;
/** Parsed files kept per isolate (player files are ~0.2–0.4 MB of JSON each). */
export const SITE_JSON_CACHE_ENTRIES = 6;

export interface LoadSiteJsonOptions {
  timeoutMs?: number;
  /** Clock in ms since epoch (default Date.now). */
  now?: () => number;
}

interface Entry {
  value: unknown;
  at: number;
}

const cache = new Map<string, Entry>();

/** Forget cached files (tests). */
export function clearSiteJsonCache(): void {
  cache.clear();
}

/** Same file-name rule as scripts/build-snapshot.ts. */
export function fileSafe(id: string): string {
  return id.replace(/[^0-9A-Za-z_-]/g, '_');
}

/** Site path of a player's detail file: data/players/<tag without #>.json. */
export function playerDetailPath(tag: string): string {
  return `data/players/${fileSafe(tag.replace(/^#/, ''))}.json`;
}

/** Site path of a season's detail file: data/seasons/<season id>.json. */
export function seasonDetailPath(seasonId: string): string {
  return `data/seasons/${fileSafe(seasonId)}.json`;
}

/** Absolute URL of a site file. */
export function siteFileUrl(env: Pick<Env, 'SITE_URL'>, path: string): string {
  return `${siteUrlOf(env)}${path.replace(/^\/+/, '')}`;
}

/**
 * Fetch and parse `${SITE_URL}${path}`. Cached for {@link SITE_JSON_TTL_MS}; undefined on any error or timeout.
 */
export async function loadSiteJson(
  env: Pick<Env, 'SITE_URL'>,
  path: string,
  fetchImpl?: FetchLike,
  opts: LoadSiteJsonOptions = {},
): Promise<unknown> {
  const url = siteFileUrl(env, path);
  const now = opts.now ?? Date.now;
  const hit = cache.get(url);
  if (hit && now() - hit.at < SITE_JSON_TTL_MS) {
    cache.delete(url); // refresh LRU order
    cache.set(url, hit);
    return hit.value;
  }
  const timeoutMs = opts.timeoutMs ?? SITE_JSON_TIMEOUT_MS;
  const doFetch: FetchLike = fetchImpl ?? ((input, init) => fetch(input, init));
  try {
    const fetched = (async () => {
      const res = await doFetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as unknown;
    })();
    const value = await withTimeout(fetched, timeoutMs + 50);
    cache.set(url, { value, at: now() });
    while (cache.size > SITE_JSON_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return value;
  } catch (err) {
    console.warn(`[cwl] site file unavailable (${url}): ${errorMessage(err)}`);
    return hit?.value;
  }
}
