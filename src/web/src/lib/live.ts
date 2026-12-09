/**
 * What is happening in the current CWL season right now, from the snapshot.
 *
 * Without the official API token the snapshot only holds ENDED wars (ClashKing stores them ~30–75 min
 * after they end), so the battle-day / prep wars are missing. The snapshot says so with
 * `current.liveDataAvailable` and names the rounds in `current.liveRound` / `current.prepRound`.
 * Older snapshots lack those fields; then the live round is estimated from the last stored war's end
 * time (each CWL round's battle day starts when the previous one ends).
 */
import type { Snapshot, WarSummary } from '../../../core/analytics/types';

const DAY_MS = 86_400_000;

/** One line of an opponent's TH mix. */
export interface THCount {
  th: number;
  count: number;
}

/**
 * An opponent's TH mix (snapshot.current.remainingOpponents[].thCounts / thCountsFrom, optional): from their lineup in
 * their latest war ('war'), or from their league roster's sign-up THs ('roster' — more players than they field).
 */
export interface OpponentMix {
  /** Highest TH first. */
  counts: THCount[];
  from?: 'war' | 'roster';
}

/** Lineups and rosters top out well below this; anything larger is not a TH mix. */
const MAX_MIX_TOTAL = 60;

/**
 * TH counts as the snapshot may give them — `{ 19: 12, 18: 3 }` or `[{ th: 19, count: 12 }, …]` — highest TH first.
 * Undefined when missing or malformed (older snapshots don't have them).
 */
export function parseTHCounts(raw: unknown): THCount[] | undefined {
  const counts = new Map<number, number>();
  const add = (th: unknown, n: unknown) => {
    const t = typeof th === 'string' && th.trim() ? Number(th) : th;
    if (typeof t === 'number' && Number.isInteger(t) && t >= 1 && t <= 30 && typeof n === 'number' && Number.isInteger(n) && n > 0) {
      counts.set(t, (counts.get(t) ?? 0) + n);
    }
  };
  if (Array.isArray(raw)) {
    for (const e of raw) if (e && typeof e === 'object') add((e as { th?: unknown }).th, (e as { count?: unknown }).count);
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) add(k, v);
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  if (!counts.size || total > MAX_MIX_TOTAL) return undefined;
  return [...counts].sort((a, b) => b[0] - a[0]).map(([th, count]) => ({ th, count }));
}

/** The mix of one remaining-opponent entry, when the snapshot has it. */
function mixOf(o: object): OpponentMix | undefined {
  const { thCounts, thCountsFrom } = o as { thCounts?: unknown; thCountsFrom?: unknown };
  const counts = parseTHCounts(thCounts);
  if (!counts) return undefined;
  return thCountsFrom === 'war' || thCountsFrom === 'roster' ? { counts, from: thCountsFrom } : { counts };
}

/** "12×TH19 + 3×TH18". */
export function thMixText(counts: readonly THCount[]): string {
  return counts.map((c) => `${c.count}×TH${c.th}`).join(' + ');
}

export interface LiveView {
  battleWar?: WarSummary;
  prepWar?: WarSummary;
  /** Most recent stored war with a final result. */
  latestEnded?: WarSummary;
  /** Live (battle-day / prep) data from the official API is in the snapshot. */
  liveDataAvailable: boolean;
  /** Round on battle day that has no war data in the snapshot. */
  liveRound?: number;
  /** Round in preparation that has no war data in the snapshot. */
  prepRound?: number;
  /** Rounds were estimated here from war end times (old snapshot without round fields). */
  inferred: boolean;
  /** Clans still to play, by round when known (unknown rounds last), with their TH mix when the snapshot has it. */
  remainingOpponents: { tag?: string; name: string; round?: number; mix?: OpponentMix }[];
}

export function liveView(snapshot: Snapshot): LiveView {
  const cur = snapshot.current;
  if (!cur) return { liveDataAvailable: snapshot.sources.officialLive, inferred: false, remainingOpponents: [] };

  const liveDataAvailable = cur.liveDataAvailable ?? snapshot.sources.officialLive;
  const ended = cur.wars.filter((w) => w.result === 'win' || w.result === 'loss' || w.result === 'tie');
  const latestEnded = ended.reduce<WarSummary | undefined>((best, w) => (!best || w.round > best.round ? w : best), undefined);
  const view: LiveView = {
    battleWar: cur.battleWar,
    prepWar: cur.prepWar,
    latestEnded,
    liveDataAvailable,
    inferred: false,
    remainingOpponents: (cur.remainingOpponents ?? [])
      .map((o) => {
        const mix = mixOf(o);
        return { tag: o.tag, name: o.name, round: o.round, ...(mix ? { mix } : {}) };
      })
      .sort((a, b) => (a.round ?? 99) - (b.round ?? 99)),
  };

  if (cur.liveRound !== undefined || cur.prepRound !== undefined || cur.liveDataAvailable !== undefined) {
    if (cur.liveRound !== undefined && !cur.battleWar) view.liveRound = cur.liveRound;
    if (cur.prepRound !== undefined && !cur.prepWar) view.prepRound = cur.prepRound;
    return view;
  }

  // Old snapshot: estimate only when nothing live is stored and the season is still running.
  if (liveDataAvailable || cur.battleWar || cur.state === 'ended' || !latestEnded?.endTime) return view;
  const end = Date.parse(latestEnded.endTime);
  const at = Date.parse(snapshot.generatedAt);
  if (!Number.isFinite(end) || !Number.isFinite(at) || at < end) return view;
  const round = latestEnded.round + 1 + Math.floor((at - end) / DAY_MS);
  if (round <= 7) {
    view.liveRound = round;
    view.inferred = true;
    if (!cur.prepWar && round + 1 <= 7) view.prepRound = round + 1;
  }
  return view;
}

export interface ScheduleView {
  /** Opponents with a known round, by round, with what that round is doing now (and their TH mix when known). */
  known: { tag?: string; name: string; round: number; phase?: 'battle day' | 'preparation'; mix?: OpponentMix }[];
  /** Opponents whose round isn't known yet. */
  unknown: { tag?: string; name: string; mix?: OpponentMix }[];
  /** Rounds still to play that have no known opponent (when it matches the unknown opponents). */
  openRounds: number[];
}

/**
 * Who we still play and when: remaining opponents by round (with the battle-day / preparation round
 * marked), plus the rounds left for opponents whose round isn't known yet.
 */
export function scheduleView(snapshot: Snapshot, view: LiveView = liveView(snapshot)): ScheduleView {
  const cur = snapshot.current;
  if (!cur) return { known: [], unknown: [], openRounds: [] };
  // Stored live wars are the surest source; then the snapshot's round fields; then the estimate for old snapshots.
  const battleRound = view.battleWar?.round ?? cur.liveRound ?? view.liveRound;
  const prepRound = view.prepWar?.round ?? cur.prepRound ?? view.prepRound;
  const phase = (r: number): ScheduleView['known'][number]['phase'] =>
    r === battleRound ? 'battle day' : r === prepRound ? 'preparation' : undefined;
  const known = view.remainingOpponents
    .filter((o): o is typeof o & { round: number } => o.round !== undefined)
    .map((o) => ({ tag: o.tag, name: o.name, round: o.round, phase: phase(o.round), ...(o.mix ? { mix: o.mix } : {}) }));
  const unknown = view.remainingOpponents
    .filter((o) => o.round === undefined)
    .map((o) => ({ tag: o.tag, name: o.name, ...(o.mix ? { mix: o.mix } : {}) }));
  // Rounds with no known opponent: not stored (any stored war names its opponent) and not given to a known opponent.
  const total = Math.max(cur.standings?.rows?.length ? cur.standings.rows.length - 1 : 7, ...cur.wars.map((w) => w.round));
  const stored = new Set(cur.wars.map((w) => w.round));
  const taken = new Set(known.map((o) => o.round));
  const open: number[] = [];
  for (let r = 1; r <= total; r++) if (!stored.has(r) && !taken.has(r)) open.push(r);
  return { known, unknown, openRounds: open.length === unknown.length ? open : [] };
}

/** [6] → "round 6", [6, 7] → "rounds 6 and 7", [5, 6, 7] → "rounds 5–7", [3, 5, 7] → "rounds 3, 5 and 7". */
export function roundsText(rounds: readonly number[]): string {
  if (!rounds.length) return '';
  if (rounds.length === 1) return `round ${rounds[0]}`;
  const consecutive = rounds.every((r, i) => i === 0 || r === rounds[i - 1]! + 1);
  if (consecutive && rounds.length > 2) return `rounds ${rounds[0]}–${rounds.at(-1)}`;
  return `rounds ${rounds.slice(0, -1).join(', ')} and ${rounds.at(-1)}`;
}
