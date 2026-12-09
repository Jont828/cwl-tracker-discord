/** App-wide context: the loaded snapshot, the clock ("now", injectable for tests) and season labels. */
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { Snapshot } from '../../../core/analytics/types';
import { buildSeasonLabels, labelFor, type SeasonLabel } from './seasons';

const SnapshotContext = createContext<Snapshot | null>(null);
const NowContext = createContext<number | null>(null);

export function SnapshotProvider({ snapshot, children }: { snapshot: Snapshot; children: ReactNode }) {
  return <SnapshotContext.Provider value={snapshot}>{children}</SnapshotContext.Provider>;
}

export function NowProvider({ now, children }: { now: number; children: ReactNode }) {
  return <NowContext.Provider value={now}>{children}</NowContext.Provider>;
}

/** The snapshot (pages render only once it has loaded). */
export function useSnapshot(): Snapshot {
  const s = useContext(SnapshotContext);
  if (!s) throw new Error('useSnapshot() outside <SnapshotProvider>');
  return s;
}

/** The snapshot if loaded (layout chrome renders before it is). */
export function useOptionalSnapshot(): Snapshot | null {
  return useContext(SnapshotContext);
}

/** Epoch ms used for relative times ("5 min ago"). */
export function useNow(): number {
  return useContext(NowContext) ?? Date.now();
}

const formerCache = new WeakMap<Snapshot['players'], ReadonlySet<string>>();
const NONE: ReadonlySet<string> = new Set();

/**
 * Tags of players known to have left the clan (inClan === false). Empty when the snapshot has no
 * membership data (inClan undefined = unknown, never shown as "left").
 */
export function useFormerMembers(): ReadonlySet<string> {
  const players = useOptionalSnapshot()?.players;
  if (!players) return NONE;
  let set = formerCache.get(players);
  if (!set) {
    set = new Set(players.filter((p) => p.inClan === false).map((p) => p.tag));
    formerCache.set(players, set);
  }
  return set;
}

const labelCache = new WeakMap<Snapshot['seasons'], Map<string, SeasonLabel>>();

/** Season id → labels ("Dec 2026", "Dec ’26", "Dec 2026 · Champion League III"). */
export function useSeasonLabels(): (id: string) => SeasonLabel {
  const snap = useOptionalSnapshot();
  const seasons = snap?.seasons;
  return useMemo(() => {
    if (!seasons) return (id: string) => labelFor(new Map(), id);
    let map = labelCache.get(seasons);
    if (!map) {
      map = buildSeasonLabels(seasons);
      labelCache.set(seasons, map);
    }
    const m = map;
    return (id: string) => labelFor(m, id);
  }, [seasons]);
}
