/**
 * War-plan presentation helpers (pure; rendered by components/Plan.tsx).
 *
 * Plans from newer snapshots carry attack waves and base reservations (PlanRow.wave / reserved /
 * backupTag / backupName / premium, WarPlan.releaseAt), the backups holding their hit (backupFor), take-overs once
 * reservations lapse (takesOverFrom) and how hard each base is (hardness / avgPTriple). Every one of those fields is
 * optional: older snapshots render as a single table without them.
 */
import type { PlanRow, WarPlan } from '../../../core/analytics/types';
import { RELEASE_BEFORE_END_MS, REMIND_BEFORE_END_MS } from '../../../core/planner/plan';
import { ordinal } from './format';

export type Wave = 1 | 2 | 3;

/** Wave headings, matching the planner's definitions (src/core/planner/plan.ts). */
export const WAVES: Record<Wave, { title: string; blurb: string }> = {
  1: {
    title: 'Wave 1 — go early',
    blurb: 'Reserved anchors on the hardest bases first, then one support hitter on each lower-TH base, so no top hitter ends up on one.',
  },
  2: { title: 'Wave 2 — everyone else', blurb: 'The remaining same-TH bases, hardest first.' },
  3: {
    title: 'Wave 3 — cleanups and backups',
    blurb:
      "Backups holding their hit for a reserved base, second hits on bases that aren't tripled yet, and top hitters left on lower-TH bases once nothing harder is open.",
  },
};

export interface WaveGroup {
  wave: Wave;
  /** In suggested order (sequence ascending). */
  rows: PlanRow[];
}

/** Waves outside 1..3 (or missing, when other rows have one) count as "everyone else". */
const waveOf = (r: PlanRow): Wave => (r.wave === 1 || r.wave === 2 ? r.wave : 3);

/** Rows grouped by attack wave, or null when the plan has no waves (older snapshots). Empty waves are left out. */
export function planWaves(rows: readonly PlanRow[]): WaveGroup[] | null {
  if (!rows.some((r) => r.wave !== undefined)) return null;
  const sorted = [...rows].sort((a, b) => a.sequence - b.sequence);
  return ([1, 2, 3] as const)
    .map((wave) => ({ wave, rows: sorted.filter((r) => waveOf(r) === wave) }))
    .filter((g) => g.rows.length > 0);
}

export interface Reservation {
  row: PlanRow;
  /** When the hold lapses (plan-wide), if the plan says. */
  releaseAt?: string;
  /** releaseAt has passed: the backup may take the base now. */
  released: boolean;
}

/** When to remind anchors who haven't attacked: the planner's reminder lead (end − 4h) before its release (end − 2h). */
export function remindAt(releaseAt: string | undefined): string | undefined {
  const t = releaseAt ? Date.parse(releaseAt) : Number.NaN;
  return Number.isFinite(t) ? new Date(t - (REMIND_BEFORE_END_MS - RELEASE_BEFORE_END_MS)).toISOString() : undefined;
}

/**
 * Plan notes for the web. The planner writes them for Discord (UTC times); its "Reserved: …" note repeats the
 * reservations, backups and release / reminder times the web shows with local times, so it's dropped when
 * the reservation note is shown.
 */
export function planNotes(notes: readonly string[], showsReservations: boolean): string[] {
  return showsReservations ? notes.filter((n) => !/^Reserved:/.test(n)) : [...notes];
}

/** The instruction after the last " — " of a planner note, capitalized (names before it may contain anything). */
function instruction(note: string): string | undefined {
  const at = note.lastIndexOf(' — ');
  const tail = at >= 0 ? note.slice(at + 3).trim() : '';
  return tail ? tail.charAt(0).toUpperCase() + tail.slice(1) : undefined;
}

/**
 * A row's note for the web. The planner writes its notes for Discord, with UTC times; where the web shows the same thing
 * structured, with local times, only the instruction is kept:
 * - reserved: "Reserved for you until 21:30 UTC · backup: X — hit early" (badge, backup line, reservation note) → "Hit early";
 * - backup holding its hit: "Backup for #1 (X): hold your hit until 21:30 UTC — if #1 is still open then, take it;
 *   otherwise hit #5" (backup line) → "If #1 is still open then, take it; otherwise hit #5";
 * - take-over: "Take #3 now — it was held for X until 21:30 UTC" (older plans: "Take it now — …"; take-over line) →
 *   nothing left to add.
 * Names in the planner's text may be wrapped in Unicode isolates (U+2068 … U+2069); only the instruction is matched.
 */
export function rowNote(r: PlanRow): string | undefined {
  if (!r.note) return undefined;
  if (r.takesOverFrom && /^Take (?:it|#\d+) now\b/.test(r.note)) return undefined;
  if (r.backupFor && /^Backup for #\d+/.test(r.note)) return instruction(r.note);
  if (r.reserved && /^Reserved for you\b/.test(r.note)) return instruction(r.note);
  return r.note;
}

/** "hardest", "2nd-hardest", "3rd-hardest" for the top `upTo` of their lineup by difficulty (PlanRow.hardness); else undefined. */
export function hardestLabel(hardness: number | undefined, upTo = 3): string | undefined {
  if (hardness === undefined || !Number.isInteger(hardness) || hardness < 1 || hardness > upTo) return undefined;
  return hardness === 1 ? 'hardest' : `${ordinal(hardness)}-hardest`;
}

/** Plans whose rows say how hard each base is (an average hitter's 3★ odds): older plans don't. */
export const hasBaseDifficulty = (rows: readonly PlanRow[]): boolean => rows.some((r) => typeof r.avgPTriple === 'number' && Number.isFinite(r.avgPTriple));

/** The plan-wide release time (when readable) and whether it has passed at `now` (epoch ms). */
export function releaseState(releaseAt: string | undefined, now: number): { releaseAt?: string; released: boolean } {
  const at = releaseAt ? Date.parse(releaseAt) : Number.NaN;
  return Number.isFinite(at) ? { releaseAt, released: at <= now } : { released: false };
}

/** Reserved bases in suggested order, with their release state at `now` (epoch ms). */
export function reservations(plan: Pick<WarPlan, 'rows' | 'releaseAt'>, now: number): Reservation[] {
  const { releaseAt, released } = releaseState(plan.releaseAt, now);
  return plan.rows
    .filter((r) => r.reserved)
    .sort((a, b) => a.sequence - b.sequence)
    .map((row) => ({ row, releaseAt, released }));
}
