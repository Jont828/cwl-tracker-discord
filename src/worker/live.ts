/**
 * Live CWL data straight from the official Clash of Clans API (through the RoyaleAPI proxy by default):
 * the current season with our wars, including the in-progress battle day and the war in preparation,
 * which ClashKing doesn't have yet. Optional — everything works from the snapshot without it.
 *
 * Cache (per isolate, resolved values only): a fetched season is reused for {@link LIVE_TTL_MS}. When a refresh
 * fails, the last good season keeps being served while it is at most {@link LIVE_STALE_MAX_MS} old (a single proxy
 * hiccup shouldn't swap minute-old live data for a snapshot that may be half an hour old), and the API isn't called
 * again for {@link LIVE_FAILURE_BACKOFF_MS}. {@link liveSeasonAgeMs} tells how old a returned season is.
 */
import type { FetchLike } from '../core/sources/http';
import { OfficialApiClient, ROYALEAPI_PROXY_BASE_URL } from '../core/sources/official';
import type { Season } from '../core/types';
import { clanTagOf, type Env } from './env';
import { errorMessage, withTimeout } from './util';

/** A fetched season (or "not in CWL") is reused for this long. */
export const LIVE_TTL_MS = 60_000;
/** After a failure, don't call the API again for this long (the last good season is served meanwhile). */
export const LIVE_FAILURE_BACKOFF_MS = 30_000;
/** After a failed refresh, the last good season is still served while it is at most this old. */
export const LIVE_STALE_MAX_MS = 5 * 60_000;
/** Overall budget for one refresh (league group + our war in each round). */
export const LIVE_TIMEOUT_MS = 12_000;
/** Per-HTTP-request timeout passed to the API client. */
export const LIVE_REQUEST_TIMEOUT_MS = 5_000;

export interface LiveOptions {
  fetchImpl?: FetchLike;
  /** Clock in ms since epoch (default Date.now). */
  now?: () => number;
  /** Overall budget (default {@link LIVE_TIMEOUT_MS}). */
  timeoutMs?: number;
}

interface LiveEntry {
  /** The last good season (kept across failed refreshes while it is fresh enough). */
  season?: Season;
  /** When `season` was fetched. */
  seasonAt?: number;
  /** When this entry was written (success or failure). */
  at: number;
  failed: boolean;
}

const cache = new Map<string, LiveEntry>();
/** Fetch time of every season object handed out (same clock as the cache). */
const fetchedAt = new WeakMap<Season, number>();

/** Forget cached live data (tests). */
export function clearLiveCache(): void {
  cache.clear();
}

/**
 * How old a season returned by {@link getLiveSeason} is, in ms (undefined for a season that didn't come from it).
 * Over {@link LIVE_TTL_MS} means a refresh failed and the last good data is being served.
 */
export function liveSeasonAgeMs(season: Season | undefined, now: number = Date.now()): number | undefined {
  const at = season ? fetchedAt.get(season) : undefined;
  return at === undefined ? undefined : Math.max(0, now - at);
}

/** The last good season of a cache entry, while it is at most LIVE_STALE_MAX_MS old. */
function servable(entry: LiveEntry | undefined, now: number): Season | undefined {
  if (!entry?.season || entry.seasonAt === undefined) return undefined;
  return now - entry.seasonAt <= LIVE_STALE_MAX_MS ? entry.season : undefined;
}

/**
 * Our current CWL season from the official API (scope 'ours': only the wars involving our clan).
 * Returns undefined when COC_API_TOKEN is not set, when the clan is not in CWL, or on an error with no recent good
 * data to fall back to. Never throws.
 */
export async function getLiveSeason(env: Env, opts: LiveOptions = {}): Promise<Season | undefined> {
  const token = env.COC_API_TOKEN?.trim();
  if (!token) return undefined;
  const baseUrl = env.COC_API_BASE_URL?.trim() || ROYALEAPI_PROXY_BASE_URL;
  const clanTag = clanTagOf(env);
  const key = `${baseUrl}|${clanTag}`;
  const now = opts.now ?? Date.now;

  const hit = cache.get(key);
  if (hit) {
    const t = now();
    if (hit.failed && t - hit.at < LIVE_FAILURE_BACKOFF_MS) return servable(hit, t);
    if (!hit.failed && t - hit.at < LIVE_TTL_MS) return hit.season;
  }

  try {
    const client = new OfficialApiClient({ token, baseUrl, fetchImpl: opts.fetchImpl, timeoutMs: LIVE_REQUEST_TIMEOUT_MS });
    const season = await withTimeout(client.getCurrentSeason(clanTag, 'ours'), opts.timeoutMs ?? LIVE_TIMEOUT_MS);
    const at = now();
    if (season) fetchedAt.set(season, at);
    cache.set(key, { season, seasonAt: season ? at : undefined, at, failed: false });
    return season;
  } catch (err) {
    console.warn(`[cwl] live season unavailable: ${errorMessage(err)}`);
    const t = now();
    // Keep the last good season (and when it was fetched) so the next calls can still serve it.
    cache.set(key, { season: hit?.season, seasonAt: hit?.seasonAt, at: t, failed: true });
    return servable(hit, t);
  }
}
