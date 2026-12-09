/**
 * JSON loading with a module-level cache. The site only ever reads three kinds of files:
 *   data/snapshot.json, data/seasons/<id>.json, data/players/<tag>.json
 * `useData` reads the cache synchronously on first render, so a primed cache renders without a
 * loading flash (and lets tests render pages with react-dom/server after `load()` resolves).
 */
import { useEffect, useState } from 'react';
import { fileSafe, tagPath } from './format';

export type Resource<T> =
  | { state: 'loading' }
  | { state: 'ready'; data: T }
  | { state: 'error'; error: string; notFound: boolean };

export const PATHS = {
  snapshot: 'data/snapshot.json',
  season: (id: string) => `data/seasons/${fileSafe(id)}.json`,
  player: (tag: string) => `data/players/${fileSafe(tagPath(tag))}.json`,
} as const;

const settled = new Map<string, Resource<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
/** When each failed load failed (ms). */
const failedAt = new Map<string, number>();

/**
 * A failure younger than this is shown as is when a page mounts: it is the answer to a request made for this very
 * view (e.g. a deep link's file fetched before the page mounted), so refetching would only flash "Loading" again.
 * Older failures are retried.
 */
const FRESH_FAILURE_MS = 10_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    path: string,
  ) {
    super(status === 404 ? `Not found: ${path}` : `HTTP ${status} loading ${path}`);
  }
}

/** Fetch (once) and cache a JSON file relative to the site root. */
export function load<T>(path: string): Promise<T> {
  const done = settled.get(path);
  if (done?.state === 'ready') return Promise.resolve(done.data as T);
  const pending = inflight.get(path);
  if (pending) return pending as Promise<T>;
  const p = fetch(path, { cache: 'no-cache', headers: { accept: 'application/json' } })
    .then(async (res) => {
      if (!res.ok) throw new HttpError(res.status, path);
      return (await res.json()) as T;
    })
    .then(
      (data) => {
        settled.set(path, { state: 'ready', data });
        inflight.delete(path);
        return data;
      },
      (err: unknown) => {
        const notFound = err instanceof HttpError && err.status === 404;
        settled.set(path, { state: 'error', error: err instanceof Error ? err.message : String(err), notFound });
        failedAt.set(path, Date.now());
        inflight.delete(path);
        throw err;
      },
    );
  inflight.set(path, p);
  return p;
}

/** Current cache entry (loading when unknown). */
export function peek<T>(path: string): Resource<T> {
  return (settled.get(path) as Resource<T> | undefined) ?? { state: 'loading' };
}

/** Put data in the cache (tests, or data already in hand). */
export function prime<T>(path: string, data: T): void {
  settled.set(path, { state: 'ready', data });
}

/** Forget cached entries (all, or one path) so the next load refetches. */
export function invalidate(path?: string): void {
  if (path) {
    settled.delete(path);
    failedAt.delete(path);
  } else {
    settled.clear();
    failedAt.clear();
  }
}

/** Load `path` (null = nothing to load) and re-render when it settles. */
export function useData<T>(path: string | null): Resource<T> {
  const [res, setRes] = useState<{ path: string | null; value: Resource<T> }>(() => ({
    path,
    value: path ? peek<T>(path) : { state: 'loading' },
  }));
  // Path changed since the last render: show the cached value (or loading) for the new path right away.
  const current = res.path === path ? res.value : path ? peek<T>(path) : ({ state: 'loading' } as Resource<T>);

  useEffect(() => {
    if (!path) return;
    let alive = true;
    const cached = peek<T>(path);
    const freshFailure = cached.state === 'error' && Date.now() - (failedAt.get(path) ?? 0) < FRESH_FAILURE_MS;
    if (cached.state === 'ready' || freshFailure) {
      setRes((prev) => (prev.path === path && prev.value === cached ? prev : { path, value: cached }));
      return;
    }
    // Not loaded yet, or failed a while ago: (re)fetch.
    if (cached.state === 'error') settled.delete(path);
    setRes({ path, value: { state: 'loading' } });
    load<T>(path).then(
      () => alive && setRes({ path, value: peek<T>(path) }),
      () => alive && setRes({ path, value: peek<T>(path) }),
    );
    return () => {
      alive = false;
    };
  }, [path]);

  return current;
}
