/**
 * Loads the analytics snapshot (data/snapshot.json on the GitHub Pages site) with a small in-memory cache.
 *
 * Workers note: only resolved values are cached at module level — never in-flight promises — because a
 * promise started by one request must not be awaited by another (cross-request I/O is not allowed).
 * Within a single interaction, the router memoizes the call instead.
 */
import type { Snapshot } from '../core/analytics/types';
import type { FetchLike } from '../core/sources/http';
import { siteUrlOf, type Env } from './env';
import { errorMessage, withTimeout } from './util';

/** A loaded snapshot is reused for this long. */
export const SNAPSHOT_TTL_MS = 120_000;
/** Default fetch budget for command handlers. */
export const SNAPSHOT_TIMEOUT_MS = 8_000;
/** Budget for autocomplete callers (Discord needs the autocomplete answer within 3 s). */
export const AUTOCOMPLETE_SNAPSHOT_TIMEOUT_MS = 2_500;
/** After a failure, callers with the same or a smaller budget don't retry for this long. */
export const SNAPSHOT_FAILURE_BACKOFF_MS = 15_000;

export interface LoadSnapshotOptions {
  /** Give up after this many ms (default {@link SNAPSHOT_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** Clock in ms since epoch (default Date.now). */
  now?: () => number;
  /** Ignore a fresh cache entry and refetch. */
  force?: boolean;
}

interface CacheEntry {
  snapshot?: Snapshot;
  loadedAt?: number;
  failedAt?: number;
  failedTimeoutMs?: number;
}

const cache = new Map<string, CacheEntry>();

/** URL of the snapshot for this deployment: `${SITE_URL}data/snapshot.json`. */
export function snapshotUrl(env: Pick<Env, 'SITE_URL'>): string {
  return `${siteUrlOf(env)}data/snapshot.json`;
}

/** Forget every cached snapshot (tests, or after a known deploy). */
export function clearSnapshotCache(): void {
  cache.clear();
}

/** Cheap structural check so a broken/foreign JSON file can't crash handlers. */
export function isSnapshot(value: unknown): value is Snapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<Snapshot>;
  return s.schemaVersion === 1 && Array.isArray(s.players) && typeof s.generatedAt === 'string';
}

async function fetchSnapshot(url: string, fetchImpl: FetchLike, timeoutMs: number): Promise<Snapshot> {
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data: unknown = await res.json();
  if (!isSnapshot(data)) throw new Error('response is not a schemaVersion 1 snapshot');
  return data;
}

/**
 * The current analytics snapshot, or undefined when it can't be loaded.
 * - Fresh cache hit (< {@link SNAPSHOT_TTL_MS}) → no network.
 * - Fetch failure/timeout → the last good snapshot if this isolate has one (stale beats nothing), else undefined.
 * Never throws.
 */
export async function loadSnapshot(env: Pick<Env, 'SITE_URL'>, fetchImpl?: FetchLike, opts: LoadSnapshotOptions = {}): Promise<Snapshot | undefined> {
  const url = snapshotUrl(env);
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? SNAPSHOT_TIMEOUT_MS;
  const entry = cache.get(url) ?? {};
  const t = now();

  if (!opts.force && entry.snapshot && entry.loadedAt !== undefined && t - entry.loadedAt < SNAPSHOT_TTL_MS) return entry.snapshot;
  const recentlyFailed =
    entry.failedAt !== undefined && t - entry.failedAt < SNAPSHOT_FAILURE_BACKOFF_MS && timeoutMs <= (entry.failedTimeoutMs ?? 0);
  if (!opts.force && recentlyFailed) return entry.snapshot;

  const doFetch: FetchLike = fetchImpl ?? ((input, init) => fetch(input, init));
  try {
    // The race also covers fetch implementations that ignore the abort signal.
    const snapshot = await withTimeout(fetchSnapshot(url, doFetch, timeoutMs), timeoutMs + 50);
    cache.set(url, { snapshot, loadedAt: now() });
    return snapshot;
  } catch (err) {
    console.warn(`[cwl] snapshot unavailable (${url}): ${errorMessage(err)}`);
    cache.set(url, { ...entry, failedAt: now(), failedTimeoutMs: timeoutMs });
    return entry.snapshot;
  }
}
