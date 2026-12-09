/**
 * Hash routing. Every page lives under `#/...` so the static site works from any base path
 * (GitHub Pages project sites) and deep links survive reloads:
 *
 *   #/                          dashboard
 *   #/leaderboard?scope=recent  leaderboard (scope=current|recent|all, roster=0|1, eligible=0|1, sort, dir, q)
 *   #/player/<TAG>              player page (tag without '#'; the Discord bot links here)
 *   #/flags?severity=high,medium&kind=low_star
 *   #/wars, #/wars/<seasonId>, #/wars/<seasonId>/<round>
 *   #/strategy, #/bonus (alias #/medals), #/about
 */
import { useSyncExternalStore } from 'react';

export type Route =
  | { page: 'dashboard' }
  | { page: 'leaderboard'; query: URLSearchParams }
  | { page: 'player'; tag: string }
  | { page: 'flags'; query: URLSearchParams }
  | { page: 'wars'; season?: string; round?: number }
  | { page: 'strategy' }
  | { page: 'bonus' }
  | { page: 'about' }
  | { page: 'notFound'; path: string };

export type PageName = Route['page'];

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Parse "#/player/ABC?x=1" (with or without the leading '#'). */
export function parseRoute(raw: string): Route {
  let s = raw.replace(/^#/, '');
  if (!s.startsWith('/')) s = `/${s}`;
  const q = s.indexOf('?');
  const pathPart = q >= 0 ? s.slice(0, q) : s;
  const query = new URLSearchParams(q >= 0 ? s.slice(q + 1) : '');
  const segs = pathPart.split('/').filter(Boolean).map(safeDecode);
  const [head, a, b] = segs;

  switch (head) {
    case undefined:
    case 'dashboard':
      return { page: 'dashboard' };
    case 'leaderboard':
      return { page: 'leaderboard', query };
    case 'player':
    case 'players':
      return a ? { page: 'player', tag: a } : { page: 'leaderboard', query };
    case 'flags':
      return { page: 'flags', query };
    case 'wars':
    case 'war': {
      const round = b !== undefined && /^\d+$/.test(b) ? Number(b) : undefined;
      return { page: 'wars', season: a, round };
    }
    case 'strategy':
      return { page: 'strategy' };
    case 'bonus':
    case 'medals':
      return { page: 'bonus' };
    case 'about':
      return { page: 'about' };
    default:
      return { page: 'notFound', path: pathPart };
  }
}

export const hrefs = {
  dashboard: () => '#/',
  leaderboard: (query?: string) => `#/leaderboard${query ? `?${query}` : ''}`,
  player: (tag: string) => `#/player/${encodeURIComponent(tag.replace(/^#/, ''))}`,
  flags: (query?: string) => `#/flags${query ? `?${query}` : ''}`,
  wars: (season?: string, round?: number) =>
    `#/wars${season ? `/${encodeURIComponent(season)}${round !== undefined ? `/${round}` : ''}` : ''}`,
  strategy: () => '#/strategy',
  bonus: () => '#/bonus',
  about: () => '#/about',
};

function subscribe(cb: () => void): () => void {
  window.addEventListener('hashchange', cb);
  return () => window.removeEventListener('hashchange', cb);
}

/** The current location hash ('' on the server). */
export function useHash(): string {
  return useSyncExternalStore(
    subscribe,
    () => window.location.hash,
    () => '',
  );
}

/**
 * Navigate to a hash route. Adds a history entry, or with `replace` swaps the current one (view pickers such as
 * the Wars season select, so stepping through options doesn't flood the history).
 */
export function navigate(hash: string, opts: { replace?: boolean } = {}): void {
  if (typeof window === 'undefined') return;
  if (window.location.hash === hash) return;
  if (opts.replace) {
    window.history.replaceState(window.history.state, '', hash);
    // replaceState fires no hashchange: tell the router (useHash) ourselves.
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  } else window.location.hash = hash;
}

/**
 * Rewrite the query part of the current hash without a history entry or a hashchange event
 * (page state like sort order and filters, kept shareable).
 */
export function replaceQuery(params: URLSearchParams): void {
  if (typeof window === 'undefined') return;
  const hash = window.location.hash || '#/';
  const q = hash.indexOf('?');
  const base = q >= 0 ? hash.slice(0, q) : hash;
  const qs = params.toString();
  const next = qs ? `${base}?${qs}` : base;
  if (next !== hash) window.history.replaceState(window.history.state, '', next);
}
