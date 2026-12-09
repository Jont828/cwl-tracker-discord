/**
 * App shell: loads data/snapshot.json, routes on the location hash and code-splits every page but the
 * dashboard. `path` / `now` props override the hash and the clock (server rendering in tests).
 */
import { Component, lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import type { Snapshot } from '../../core/analytics/types';
import { normalizeTag } from '../../core/tags';
import { Layout } from './components/Layout';
import { Card, Empty, ErrorNote, focusPageHeading, Loading, PageHeader } from './components/ui';
import { NowProvider, SnapshotProvider } from './lib/context';
import { load, PATHS, useData } from './lib/data';
import { hrefs, parseRoute, useHash, type Route } from './lib/route';
import { defaultSeasonId } from './lib/seasons';
import DashboardPage from './pages/Dashboard';

/**
 * A code-split page whose chunk can be fetched before its first render (`preload`, started by main.tsx for a
 * deep link). Once the chunk is in, the lazy component resolves synchronously, so React renders the page
 * straight away instead of suspending for a tick and holding the fallback.
 */
function splitPage<C extends ComponentType<any>>(factory: () => Promise<{ default: C }>) {
  let loaded: { default: C } | undefined;
  let pending: Promise<{ default: C }> | undefined;
  const preload = (): Promise<{ default: C }> =>
    (pending ??= factory().then(
      (m) => (loaded = m),
      (err: unknown) => {
        pending = undefined; // a later render retries a chunk that failed to load
        throw err;
      },
    ));
  const Page = lazy(() => {
    const m = loaded;
    // React.lazy reads a thenable that settles synchronously without suspending.
    return m ? ({ then: (resolve: (v: { default: C }) => void) => resolve(m) } as unknown as Promise<{ default: C }>) : preload();
  });
  return { Page, preload };
}

const PAGES = {
  leaderboard: splitPage(() => import('./pages/Leaderboard')),
  player: splitPage(() => import('./pages/Player')),
  flags: splitPage(() => import('./pages/Flags')),
  wars: splitPage(() => import('./pages/Wars')),
  strategy: splitPage(() => import('./pages/Strategy')),
  bonus: splitPage(() => import('./pages/Bonus')),
  about: splitPage(() => import('./pages/About')),
};
const LeaderboardPage = PAGES.leaderboard.Page;
const PlayerPage = PAGES.player.Page;
const FlagsPage = PAGES.flags.Page;
const WarsPage = PAGES.wars.Page;
const StrategyPage = PAGES.strategy.Page;
const BonusPage = PAGES.bonus.Page;
const AboutPage = PAGES.about.Page;

const ignore = () => {};

/**
 * Start everything `route` needs at once — the snapshot, the page's chunk and its detail JSON — instead of one
 * after the other (snapshot → render → chunk → mount → detail). Browser entry (main.tsx); `useData` picks the
 * requests up from the shared cache. Resolves once they have all settled (failures are left to the page to show).
 */
export function preloadRoute(route: Route): Promise<void> {
  const snapshot = load<Snapshot>(PATHS.snapshot);
  const started: Promise<unknown>[] = [snapshot];
  switch (route.page) {
    case 'dashboard':
    case 'notFound':
      break;
    case 'player': {
      started.push(PAGES.player.preload());
      const tag = normalizeTag(route.tag);
      if (tag) started.push(load(PATHS.player(tag)));
      break;
    }
    case 'wars':
      started.push(PAGES.wars.preload());
      started.push(
        route.season
          ? load(PATHS.season(route.season))
          : snapshot.then((s) => {
              const id = defaultSeasonId(s);
              return id ? load(PATHS.season(id)) : undefined;
            }),
      );
      break;
    default:
      started.push(PAGES[route.page].preload());
  }
  return Promise.allSettled(started).then(ignore);
}

const TITLES: Record<Route['page'], string> = {
  dashboard: 'Dashboard',
  leaderboard: 'Leaderboard',
  player: 'Player',
  flags: 'Flags',
  wars: 'Wars',
  strategy: 'Strategy',
  bonus: 'Bonus medals',
  about: 'About',
  notFound: 'Not found',
};

/**
 * Identity of the mounted page: a new key remounts it, scrolls to the top and focuses its heading. The Wars page
 * keeps one mount across seasons and rounds — it scrolls to the picked war itself, and the season select keeps
 * keyboard focus while stepping through seasons.
 */
export function routeKey(route: Route): string {
  return route.page === 'player' ? `player:${route.tag}` : route.page;
}

/** When a page that hit an error gets another chance: on any change of what it shows. */
export function boundaryKey(route: Route): string {
  return route.page === 'wars' ? `wars:${route.season ?? ''}:${route.round ?? ''}` : routeKey(route);
}

export function PageFor({ route }: { route: Route }): ReactNode {
  switch (route.page) {
    case 'dashboard':
      return <DashboardPage />;
    case 'leaderboard':
      return <LeaderboardPage query={route.query} />;
    case 'player':
      return <PlayerPage tag={route.tag} />;
    case 'flags':
      return <FlagsPage query={route.query} />;
    case 'wars':
      return <WarsPage season={route.season} round={route.round} />;
    case 'strategy':
      return <StrategyPage />;
    case 'bonus':
      return <BonusPage />;
    case 'about':
      return <AboutPage />;
    case 'notFound':
      return (
        <>
          <PageHeader title="Page not found" />
          <Card>
            <Empty>
              Nothing lives at “{route.path}”. Try the <a href={hrefs.dashboard()}>dashboard</a>.
            </Empty>
          </Card>
        </>
      );
  }
}

/** Keeps one broken page from blanking the whole site. */
class PageBoundary extends Component<{ resetKey: string; children: ReactNode }, { error: Error | null; key: string }> {
  override state: { error: Error | null; key: string } = { error: null, key: this.props.resetKey };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  static getDerivedStateFromProps(props: { resetKey: string }, state: { error: Error | null; key: string }) {
    return props.resetKey !== state.key ? { error: null, key: props.resetKey } : null;
  }
  override render() {
    if (this.state.error) {
      return (
        <ErrorNote title="This page hit an error">
          <p>{this.state.error.message}</p>
          <p>
            <a href={hrefs.dashboard()}>Back to the dashboard</a>
          </p>
        </ErrorNote>
      );
    }
    return this.props.children;
  }
}

/** Ticks once a minute so relative times stay fresh. */
function useClock(fixed?: number): number {
  const [now, setNow] = useState(() => fixed ?? Date.now());
  useEffect(() => {
    if (fixed !== undefined) return;
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [fixed]);
  return fixed ?? now;
}

export function App({ path, now: fixedNow }: { path?: string; now?: number }) {
  const hash = useHash();
  const route = parseRoute(path ?? hash);
  const now = useClock(fixedNow);
  const snap = useData<Snapshot>(PATHS.snapshot);
  const key = routeKey(route);
  const shownKey = useRef(key);

  // Title, scroll and focus on page changes (not on query-only changes).
  const playerTag = route.page === 'player' ? normalizeTag(route.tag) : '';
  useEffect(() => {
    const data = snap.state === 'ready' ? snap.data : undefined;
    const playerName = playerTag ? data?.players.find((p) => p.tag === playerTag)?.name : undefined;
    document.title = `${playerName ?? TITLES[route.page]} · ${data ? `${data.clan.name} CWL` : 'CWL tracker'}`;
  }, [route.page, playerTag, snap]);
  // A layout effect, so it runs before any page's own (passive) effects in the same commit: a page that scrolls
  // to a deep-linked section (Wars → #war-detail) isn't sent back to the top afterwards.
  useLayoutEffect(() => {
    if (shownKey.current === key) return;
    shownKey.current = key;
    window.scrollTo(0, 0);
    // Move focus to the new page heading for keyboard and screen-reader users (or to the next heading to
    // mount, when the page is still loading).
    focusPageHeading();
  }, [key]);

  let body: ReactNode;
  if (snap.state === 'loading') body = <Loading label="Loading CWL data…" />;
  else if (snap.state === 'error')
    body = (
      <ErrorNote title="Couldn't load the CWL data">
        <p>{snap.error}</p>
        <p>The data file (data/snapshot.json) is built by the scheduled update job. Try reloading in a minute.</p>
      </ErrorNote>
    );
  else
    body = (
      <PageBoundary resetKey={boundaryKey(route)}>
        <Suspense fallback={<Loading />}>
          <PageFor key={key} route={route} />
        </Suspense>
      </PageBoundary>
    );

  const content = <Layout page={route.page}>{body}</Layout>;
  return (
    <NowProvider now={now}>
      {snap.state === 'ready' ? <SnapshotProvider snapshot={snap.data}>{content}</SnapshotProvider> : content}
    </NowProvider>
  );
}
