/**
 * /cwl plan [round] — who should hit which base, in what order: the hardest bases (the lowest 3★ odds for an average
 * attacker) go to the strongest hitters, who go EARLY (so a failed hard base can still be cleaned up).
 *
 * Layout: when the plan has attack waves (newer planner), one embed field per wave — "Wave 1 — go early"
 * (anchors on the hardest bases + support hitters on lower-TH freebies, so no top hitter is left with one),
 * "Wave 2", "Wave 3" — rows in sequence order. A reserved base is marked 🔒 with how hard it is ("their hardest base
 * (3★ odds for an average hitter: 61%)", from PlanRow.hardness / avgPTriple), its skill premium ("18 points better
 * than anyone else", when positive) and its backup, which replace the planner's note on that row; the description
 * says until when reservations hold (WarPlan.releaseAt as Discord timestamps: clock time in each viewer's time zone +
 * relative). Plans without waves (older snapshots) render as one ordered list in the description, as before.
 *
 * Once the reservations have lapsed (now ≥ releaseAt on battle day) the planner re-solves the plan itself: no 🔒 rows,
 * and a base that was held goes to someone else now (PlanRow.takesOverFrom) — the description says
 * "🔓 Tyler takes #9 now (held for Lord Thanatos until 23:10 UTC)". Only a plan made BEFORE the release (a snapshot
 * plan, or an older planner) still has 🔒 rows then: those are re-dealt here as a fallback
 * ({@link resolveLapsedReservations}): the backup's row becomes "take #9 now", the anchor who waited takes the
 * backup's old base (if they still attack), nobody is on two rows and no 🔒 is shown.
 *
 * - Live (COC_API_TOKEN set): our war from the official API → one createModel(snapshot.model) +
 *   buildWarPlan(war, clanTag, model, opts) with the same options as the data pipeline (medal tie-break from
 *   starsThisSeason, season index, top-hitter cut). On battle day that re-plans from the current state (attacks
 *   left, bases not yet tripled); a war in preparation gets a full plan from its lineups.
 * - Otherwise: the snapshot's plan (battle day) / nextPlan (preparation) when the pipeline had live data.
 * - Otherwise: how to enable live data, how to split the bases against that opponent ("Round 7 vs Dutch Loyality:
 *   15 TH19 — no freebies; anchors take the hardest", from remainingOpponents[].thCounts when the snapshot has it)
 *   turned into concrete waves, and who's who by target-guidance tier, every percentage labelled.
 */
import { rankPct } from '../../core/analytics/dataset';
import type { PlanRow, WarPlan } from '../../core/analytics/types';
import { createModel } from '../../core/model';
import { buildWarPlan, type BuildWarPlanOptions } from '../../core/planner/plan';
import { expectedNewStars, formatUtcTime, ordinal } from '../../core/planner/state';
import type { Tag, War } from '../../core/types';
import { Limits, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, discordTimestamp, escapeMarkdown, fitLines, pct, warUrl } from '../format';
import { errorMessage } from '../util';
import type { CommandContext, CommandHandler } from '../router';
import {
  fitFields,
  footer,
  guidanceTiers,
  linesToFields,
  loadLive,
  lowerTHLabel,
  md,
  remainingOpponents,
  requireSnapshot,
  roundLabel,
  roundStatus,
  tierMembers,
  urlField,
  type Guidance,
  type LiveState,
  type RoundStatus,
  type SnapshotView,
  type Tier,
  type TierEntry,
} from './common';
import { noticeEmbed } from './wars';

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * The planner options the data pipeline uses (src/core/snapshot.ts), so the bot's live plan and the dashboard's plan
 * agree for the same war state: generatedAt = now, the top-hitter cut from the snapshot's thresholds and — when the
 * war belongs to the snapshot's current season (`seasonId` = LiveState.seasonId) — that season's index and every
 * player's starsThisSeason (the medal tie-break on freebie bases).
 */
export function livePlanOptions(view: SnapshotView, now: Date, seasonId?: string): BuildWarPlanOptions {
  const opts: BuildWarPlanOptions = { generatedAt: now.toISOString() };
  const top = view.snapshot.config?.thresholds?.topHitterXTriple;
  if (finite(top)) opts.topHitterXTriple = top;
  if (seasonId !== undefined && seasonId === view.current?.season) {
    const index = view.seasons.find((s) => s.id === seasonId)?.index;
    if (finite(index)) opts.seasonIndex = index;
    const stars = view.players.filter((p) => finite(p.starsThisSeason)).map((p) => [p.tag, p.starsThisSeason as number] as const);
    if (stars.length) opts.starsThisSeason = Object.fromEntries(stars);
  }
  return opts;
}

/**
 * Build a plan for a live war; undefined when the model is missing or planning fails. `opts.seasonId` (the war's
 * season as the snapshot knows it, LiveState.seasonId) enables the pipeline's season-specific options.
 */
export function planLiveWar(view: SnapshotView, war: War, now: Date, opts: { seasonId?: string } = {}): WarPlan | undefined {
  if (!view.snapshot.model) return undefined;
  try {
    const model = createModel(view.snapshot.model);
    return buildWarPlan(war, view.clanTag, model, livePlanOptions(view, now, opts.seasonId));
  } catch (err) {
    console.warn(`[cwl] live plan failed for round ${war.round}: ${errorMessage(err)}`);
    return undefined;
  }
}

const stars1 = (x: number) => `${x.toFixed(1)}★`;
const arr = <T>(value: T[] | undefined | null): T[] => (Array.isArray(value) ? value : []);

export type Wave = 1 | 2 | 3;

/** Field titles of the attack waves. */
export const WAVE_TITLES: Readonly<Record<Wave, string>> = { 1: 'Wave 1 — go early', 2: 'Wave 2', 3: 'Wave 3' };

/** Marker of a reserved base. */
export const RESERVED_MARK = '🔒';

/** True when the plan has attack waves (newer planner). Plans without them render as one list. */
export function hasWaves(plan: Pick<WarPlan, 'rows'>): boolean {
  return arr(plan.rows).some((r) => r.wave === 1 || r.wave === 2 || r.wave === 3);
}

/** A row's wave; a row without one (in a plan that has waves) counts as wave 3, "everyone else". */
export function rowWave(row: Pick<PlanRow, 'wave'>): Wave {
  return row.wave === 1 || row.wave === 2 ? row.wave : 3;
}

/**
 * Skill premium as "18 points better than anyone else": this attacker's P(3★) on the base minus the best other
 * attacker's, in percentage points. Only a positive premium argues for the reservation (a top hitter can be reserved
 * on a base where someone else is about as good), so anything below 1 point, or unknown, gives undefined.
 */
export function premiumText(premium: number | undefined): string | undefined {
  if (typeof premium !== 'number' || !Number.isFinite(premium)) return undefined;
  const pts = Math.round(premium * 100);
  return pts >= 1 ? `${pts} ${pts === 1 ? 'point' : 'points'} better than anyone else` : undefined;
}

export interface PlanRowLineOptions {
  /**
   * Write a backslash-escaped "1\." instead of "1." so Discord doesn't render the line as a markdown list item
   * (a list renumbers from its first item, which would show wrong sequence numbers once rows are grouped by wave).
   */
  escapeNumber?: boolean;
  /** Leave out the planner's note. */
  noNote?: boolean;
}

/**
 * "1. Lord Thanatos (#1) → #3 TH19 · 86% · +2.8★" (🔒 before the name when reserved, + the planner's note). The odds
 * and expected stars are left out when unknown (a row re-dealt without a model).
 */
export function planRowLine(row: PlanRow, opts: PlanRowLineOptions = {}): string {
  const lock = row.reserved ? `${RESERVED_MARK} ` : '';
  const odds = finite(row.pTriple) ? ` · ${pct(row.pTriple)}` : '';
  const gain = finite(row.expectedNewStars) ? ` · +${stars1(row.expectedNewStars)}` : '';
  const base =
    `${row.sequence}${opts.escapeNumber ? '\\.' : '.'} ${lock}**${md(row.attackerName)}** (#${row.attackerRank}) → ` +
    `#${row.defenderRank} TH${row.defenderTH}${odds}${gain}`;
  return row.note && !opts.noNote ? `${base} — *${escapeMarkdown(row.note)}*` : base;
}

/**
 * How hard a reserved base is, from the planner: "their hardest base (3★ odds for an average hitter: 61%)",
 * "their 4th-hardest base (…)" — PlanRow.hardness ranks the WHOLE enemy lineup by an average attacker's 3★ odds
 * (avgPTriple), which is what "hardest" means everywhere. Just the odds without a rank; undefined without the odds
 * (older plans).
 */
export function hardnessText(row: Pick<PlanRow, 'hardness' | 'avgPTriple'>): string | undefined {
  if (!finite(row.avgPTriple)) return undefined;
  const odds = `3★ odds for an average hitter: ${pct(row.avgPTriple)}`;
  const rank = row.hardness;
  if (!(typeof rank === 'number' && Number.isInteger(rank) && rank >= 1)) return odds;
  return `their ${rank === 1 ? 'hardest' : `${ordinal(rank)}-hardest`} base (${odds})`;
}

/**
 * A row in the wave layout: {@link planRowLine}, plus for a reserved base a second line with how hard the base is,
 * the skill premium, the backup and, on a partly starred base, the cleanup hint ("↳ their hardest base (3★ odds for
 * an average hitter: 61%) · 18 points better than anyone else · backup: **Ciribaski**").
 * When the backup or the release time is known, those structured fields replace the planner's note on a reserved
 * row (it repeats them, with the time in UTC; the description shows the release time in each viewer's time zone).
 */
export function waveRowText(row: PlanRow, ctx: { names?: ReadonlyMap<Tag, string>; releaseAt?: string } = {}): string {
  if (!row.reserved) return planRowLine(row, { escapeNumber: true });
  const backup = row.backupName || (row.backupTag ? ctx.names?.get(row.backupTag) : undefined);
  const structured = !!backup || !!ctx.releaseAt;
  const line = planRowLine(row, { escapeNumber: true, noNote: structured });
  const cleanup = structured && row.currentStars > 0 ? `#${row.defenderRank} is at ${row.currentStars}★, go for the triple` : undefined;
  const details = [hardnessText(row), premiumText(row.premium), backup ? `backup: **${md(backup)}**` : undefined, cleanup].filter((d): d is string => !!d);
  return details.length ? `${line}\n↳ ${details.join(' · ')}` : line;
}

/**
 * What 🔒 means and until when it holds: "🔒 = held for that hitter until <t:…:t> (<t:…:R>); if it's still
 * open then, the backup takes it." Once releaseAt has passed (by `now`), says the backups go now.
 */
export function reservationLine(releaseAt: string | undefined, now?: Date): string {
  const at = releaseAt ? Date.parse(releaseAt) : Number.NaN;
  if (!Number.isFinite(at)) return `${RESERVED_MARK} = base held for that hitter; if they can't make it, the backup takes it.`;
  if (now && now.getTime() >= at) {
    return `🔓 Reservations lapsed ${discordTimestamp(at, 'R')}: a ${RESERVED_MARK} base that is still open goes to its backup now.`;
  }
  return `${RESERVED_MARK} = base held for that hitter until ${discordTimestamp(at, 't')} (${discordTimestamp(at, 'R')}); if it's still open then, the backup takes it.`;
}

// ───────────────────────────── Lapsed reservations ─────────────────────────────

/** P(3★) and expected new stars of an attacker on a base (undefined when unknown). */
export type RowPredictor = (
  attacker: Pick<PlanRow, 'attackerTag' | 'attackerTH' | 'attackerRank'>,
  base: Pick<PlanRow, 'defenderTag' | 'defenderTH' | 'defenderRank' | 'currentStars'>,
) => { pTriple: number; expectedNewStars: number } | undefined;

/**
 * A {@link RowPredictor} from the snapshot's model (built on first use), for re-dealt rows; undefined without a model.
 * `teamSize` = the war's lineup size; `seasonIndex` as for the planner.
 */
export function planPredictor(view: SnapshotView, teamSize: number, seasonIndex?: number): RowPredictor | undefined {
  const params = view.snapshot.model;
  if (!params) return undefined;
  let model: ReturnType<typeof createModel> | undefined | null;
  return (a, b) => {
    try {
      model ??= createModel(params);
    } catch {
      model = null;
    }
    if (!model) return undefined;
    try {
      const dist = model.predict({
        attackerTag: a.attackerTag,
        attackerTH: a.attackerTH,
        attackerRankPct: rankPct(a.attackerRank, teamSize),
        defenderTag: b.defenderTag,
        defenderTH: b.defenderTH,
        defenderRankPct: rankPct(b.defenderRank, teamSize),
        isCleanup: b.currentStars > 0,
        ...(seasonIndex !== undefined ? { seasonIndex } : {}),
      });
      return finite(dist[3]) ? { pTriple: dist[3], expectedNewStars: expectedNewStars(dist, b.currentStars) } : undefined;
    } catch {
      return undefined;
    }
  };
}

/** One reservation that lapsed: base, who it was held for, and who takes it now (the backup, when one is free). */
export interface LapsedReservation {
  defenderRank: number;
  heldFor: string;
  takenBy?: string;
}

/**
 * Fallback for a plan made BEFORE its reservations lapsed (a snapshot plan, or an older planner): once `now` ≥
 * releaseAt on battle day, re-deal the reserved rows instead of only saying so: the named backup takes the reserved
 * base now (wave 1, first), and the anchor who waited takes the backup's old row ("if you still attack"), so nobody is
 * planned on two bases. A reserved base whose backup isn't free (no backup, or already taking another lapsed base, or
 * reserved themselves) stays with its anchor, open to anyone. Re-dealt rows get the model's odds from `predict` (left
 * out when unknown). Before the release, on a plan without reserved rows, or on a plan the planner already re-solved
 * after the release (rows with takesOverFrom), returns the plan unchanged.
 */
export function resolveLapsedReservations(plan: WarPlan, now: Date | undefined, predict?: RowPredictor): { plan: WarPlan; lapsed: LapsedReservation[] } {
  const rows = arr(plan.rows);
  const at = plan.releaseAt ? Date.parse(plan.releaseAt) : Number.NaN;
  if (!now || plan.state !== 'inWar' || !Number.isFinite(at) || now.getTime() < at) return { plan, lapsed: [] };
  if (!rows.some((r) => r.reserved) || rows.some((r) => r.takesOverFrom)) return { plan, lapsed: [] };
  const until = formatUtcTime(plan.releaseAt) || 'the release time';
  const out = rows.map((r) => ({ ...r }));
  const ordered = [...out].sort((a, b) => a.sequence - b.sequence);
  const takers = new Set<PlanRow>();
  const used = new Set<Tag>();
  const lapsed: LapsedReservation[] = [];
  let delta = 0;
  let deltaKnown = true;
  const reprice = (row: PlanRow, before: PlanRow) => {
    const p = predict?.(row, row);
    if (p) {
      row.pTriple = p.pTriple;
      row.expectedNewStars = p.expectedNewStars;
      delta += p.expectedNewStars - (finite(before.expectedNewStars) ? before.expectedNewStars : 0);
    } else {
      row.pTriple = Number.NaN;
      row.expectedNewStars = Number.NaN;
      deltaKnown = false;
    }
  };
  const clearReservation = (row: PlanRow) => {
    row.reserved = false;
    delete row.premium;
    delete row.backupTag;
    delete row.backupName;
  };

  const reserved = ordered.filter((r) => r.reserved);
  // Anchors whose reservation lapsed haven't hit in time: none of them is handed another base "now".
  const late = new Set(reserved.map((r) => r.attackerTag));
  for (const row of reserved) {
    const anchor = { attackerTag: row.attackerTag, attackerName: row.attackerName, attackerRank: row.attackerRank, attackerTH: row.attackerTH };
    const backupTag = row.backupTag ?? ordered.find((r) => r.attackerName === row.backupName)?.attackerTag;
    // The backup's own first row (not a base they already took over, and not a reservation of their own).
    const own =
      backupTag && !late.has(backupTag) && !used.has(backupTag) ? ordered.find((r) => r.attackerTag === backupTag && !takers.has(r)) : undefined;
    if (!own || own.reserved) {
      clearReservation(row);
      row.note = `Was held for ${anchor.attackerName} until ${until} — open to anyone free now`;
      lapsed.push({ defenderRank: row.defenderRank, heldFor: anchor.attackerName });
      continue;
    }
    const backup = { attackerTag: own.attackerTag, attackerName: own.attackerName, attackerRank: own.attackerRank, attackerTH: own.attackerTH };
    const reservedBefore = { ...row };
    const ownBefore = { ...own };
    // The backup takes the reserved base now…
    Object.assign(row, backup);
    clearReservation(row);
    row.wave = 1;
    row.note = `Take it now — it was held for ${anchor.attackerName} until ${until}`;
    reprice(row, reservedBefore);
    // …and the anchor, if they still attack, takes the backup's old base.
    Object.assign(own, anchor);
    clearReservation(own);
    own.note = `If ${anchor.attackerName} still attacks: ${backup.attackerName} took #${row.defenderRank}, so take #${own.defenderRank}`;
    reprice(own, ownBefore);
    takers.add(row);
    used.add(backup.attackerTag);
    lapsed.push({ defenderRank: row.defenderRank, heldFor: anchor.attackerName, takenBy: backup.attackerName });
  }

  // Takers go first (they hit now); everything else keeps its wave and order. Sequences are renumbered.
  const resequenced = [...out]
    .sort((a, b) => Number(takers.has(b)) - Number(takers.has(a)) || rowWave(a) - rowWave(b) || a.sequence - b.sequence)
    .map((r, i) => ({ ...r, sequence: i + 1 }));
  const expectedFinalStars = deltaKnown && finite(plan.expectedFinalStars) ? plan.expectedFinalStars + delta : plan.expectedFinalStars;
  return { plan: { ...plan, rows: resequenced, expectedFinalStars }, lapsed };
}

/** Most 🔓 lines in the description; the rows themselves say the rest. */
export const MAX_TAKEOVER_LINES = 5;

/**
 * "🔓 **Tyler** takes #9 now (held for Lord Thanatos until 23:10 UTC)", or without a taker "🔓 #5 is open to anyone
 * now (held for Ciribaski until 23:10 UTC)"; "until …" only when the release time is known.
 */
export function takeoverLine(takenBy: string | undefined, defenderRank: number, heldFor: string, releaseAt: string | undefined): string {
  const until = formatUtcTime(releaseAt);
  const held = `held for ${md(heldFor)}${until ? ` until ${until}` : ''}`;
  return takenBy ? `🔓 **${md(takenBy)}** takes #${defenderRank} now (${held})` : `🔓 #${defenderRank} is open to anyone now (${held})`;
}

/** At most `max` lines, then one "🔓 … +N more" line. */
function capTakeovers(lines: string[], max: number): string[] {
  return lines.length > max ? [...lines.slice(0, max), `🔓 … +${lines.length - max} more (see the plan rows)`] : lines;
}

/**
 * The planner's own takeovers once reservations have lapsed (newer planner: the re-solved plan has no 🔒 rows, and a
 * row that takes a held base carries PlanRow.takesOverFrom): one line per base, in sequence order —
 * "🔓 **Tyler** takes #9 now (held for Lord Thanatos until 23:10 UTC)". [] for any other plan.
 */
export function takeoverLines(plan: Pick<WarPlan, 'rows' | 'releaseAt'>, max = MAX_TAKEOVER_LINES): string[] {
  const rows = arr(plan.rows)
    .filter((r) => typeof r.takesOverFrom?.attackerName === 'string')
    .sort((a, b) => a.sequence - b.sequence);
  return capTakeovers(
    rows.map((r) => takeoverLine(r.attackerName, r.defenderRank, r.takesOverFrom!.attackerName, plan.releaseAt)),
    max,
  );
}

/**
 * The same 🔓 lines for reservations re-dealt here ({@link resolveLapsedReservations}, older plans), one per line:
 * "🔓 **Tyler** takes #9 now (held for Lord Thanatos until 23:10 UTC)" · "🔓 #5 is open to anyone now (held for …)".
 */
export function lapsedLine(lapsed: readonly LapsedReservation[], releaseAt: string | undefined, max = MAX_TAKEOVER_LINES): string {
  return capTakeovers(
    lapsed.map((l) => takeoverLine(l.takenBy, l.defenderRank, l.heldFor, releaseAt)),
    max,
  ).join('\n');
}

// ───────────────────────────── Rendering ─────────────────────────────

export interface RenderPlanOptions {
  siteUrl: string;
  linkSeason: string;
  footerText: string;
  /** Where the plan comes from, shown first. */
  sourceLine: string;
  startTime?: string;
  endTime?: string;
  /**
   * Current time: once WarPlan.releaseAt has passed, a plan that still has 🔒 rows (made before the release, or by an
   * older planner) is re-dealt to the backups. A plan the planner already re-solved (PlanRow.takesOverFrom) is shown
   * as it is.
   */
  now?: Date;
  /** Odds for rows re-dealt after the reservations lapsed (see {@link planPredictor}); without it they show none. */
  predict?: RowPredictor;
}

export function renderPlan(input: WarPlan, opts: RenderPlanOptions): MessagePayload {
  // The planner re-solves a plan made after the release itself (takesOverFrom, no 🔒 rows); re-dealing here is only
  // the fallback for older plans.
  const takeovers = takeoverLines(input);
  const { plan, lapsed } = takeovers.length
    ? { plan: input, lapsed: [] as LapsedReservation[] }
    : resolveLapsedReservations(input, opts.now, opts.predict);
  const rows = arr(plan.rows);
  // The 🔓 lines replace the planner's own "Reservations lapsed …" note, and after a re-deal here its "Reserved: … held
  // until 23:10" note is out of date.
  const notes = arr(plan.notes).filter(
    (n) => typeof n === 'string' && !(takeovers.length && /^Reservations lapsed\b/.test(n)) && !(lapsed.length && /^Reserved?\b/.test(n)),
  );
  const openBases = arr(plan.openBases);
  const waves = hasWaves(plan);
  const head: string[] = [`*${opts.sourceLine}*`];
  if (plan.state === 'preparation') {
    head.push(`Preparation day${opts.startTime ? ` — battle day starts ${discordTimestamp(opts.startTime, 'R')}` : ''} · full plan from both lineups`);
  } else if (plan.state === 'inWar') {
    head.push(
      `Battle day · **${plan.ourStars}★** – ${plan.theirStars}★ · ${plan.attacksLeft} attacks left${opts.endTime ? ` · ends ${discordTimestamp(opts.endTime, 'R')}` : ''}`,
    );
  }
  if (rows.length && finite(plan.expectedFinalStars)) head.push(`Expected finish ≈ **${stars1(plan.expectedFinalStars)}** if everyone follows the plan.`);
  if (takeovers.length) head.push(...takeovers);
  else if (lapsed.length) head.push(lapsedLine(lapsed, plan.releaseAt));
  else if (rows.some((r) => r.reserved)) head.push(reservationLine(plan.releaseAt, opts.now));

  const extra: EmbedField[] = [];
  if (notes.length) extra.push({ name: 'Notes', value: fitLines(notes.map((n) => `• ${escapeMarkdown(n)}`), Limits.fieldValue) });
  if (plan.state !== 'preparation' && openBases.length) {
    const lines = openBases.map((b) => {
      const best = b.bestAttacker ? ` · best: ${md(b.bestAttacker)}${b.bestPTriple !== undefined ? ` ${pct(b.bestPTriple)}` : ''}` : '';
      return `#${b.rank} TH${b.th} · ${b.currentStars}★ now${best}`;
    });
    extra.push({ name: `Open bases (${openBases.length})`, value: fitLines(lines, Limits.fieldValue) });
  }

  const title = `Plan — R${plan.round} vs ${plan.opponent?.name ?? 'unknown opponent'}`;
  const titleLength = Math.min(title.length, Limits.embedTitle);
  const headText = head.join('\n');
  let description: string;
  let fields: EmbedField[];
  if (waves) {
    // One field per wave (rows in sequence order), then the notes and open bases, within the 6000 total.
    const names = new Map(rows.map((r) => [r.attackerTag, r.attackerName]));
    const waveFields: EmbedField[] = [];
    for (const wave of [1, 2, 3] as const) {
      const list = rows.filter((r) => rowWave(r) === wave).sort((a, b) => a.sequence - b.sequence);
      if (list.length) {
        const lines = list.map((r) => waveRowText(r, { names, releaseAt: plan.releaseAt }));
        waveFields.push(...linesToFields(`${WAVE_TITLES[wave]} (${list.length})`, lines, 2));
      }
    }
    description = headText;
    fields = fitFields([...waveFields, ...extra], Limits.embedTotal - titleLength - description.length - opts.footerText.length - 20);
  } else {
    // Older plans: rows get what's left of the description and of the 6000-character message total.
    fields = extra;
    const fieldsLength = fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
    const lines = rows.map((r) => planRowLine(r));
    const rowBudget = Math.min(Limits.embedDescription, Limits.embedTotal - titleLength - opts.footerText.length - fieldsLength) - headText.length - 2;
    description = lines.length ? `${headText}\n\n${fitLines(lines, rowBudget, (n) => `… +${n} more on the dashboard`)}` : headText;
  }
  return {
    embeds: [
      {
        title,
        ...urlField(warUrl(opts.siteUrl, opts.linkSeason, plan.round)),
        color: plan.state === 'inWar' ? COLORS.warn : COLORS.info,
        description,
        fields,
        footer: { text: opts.footerText },
      },
    ],
  };
}

// ───────────────────────────── Fallback: no plan in the data ─────────────────────────────

const TIER_TEXT: Record<Tier, { label: string; how: string }> = {
  anchor: { label: 'Anchors', how: 'hit early, on the hardest bases (the bases with the lowest 3★ odds for an average attacker)' },
  flex: { label: 'Flex', how: 'typical same-TH bases in the middle of their lineup' },
  support: { label: 'Support', how: 'lower-TH bases (e.g. TH18s) and the bottom of their lineup, weakest first' },
  unproven: { label: 'Unproven', how: 'little CWL history — a mirror or a lower-TH base' },
};

/** What the odds next to a tier's names are ("3★ odds on a top-3 base"); undefined = no odds shown. */
function tierOddsLabel(tier: Tier, entries: readonly TierEntry[], derived: boolean): string | undefined {
  if (derived) return tier === 'anchor' || tier === 'support' ? 'rating: 3★ odds vs a same-TH base' : undefined;
  if (tier === 'anchor') return '3★ odds on a top-3 base';
  if (tier === 'support') {
    if (!entries.every((e) => e.pLowerTH !== undefined)) return '3★ odds on a same-TH base';
    return `3★ odds ${lowerTHLabel(entries) ?? 'one TH lower'}`;
  }
  return undefined;
}

function tierOdds(e: TierEntry, tier: Tier, derived: boolean): number | undefined {
  if (derived) return e.pSameTH;
  if (tier === 'anchor') return e.pTop3;
  if (tier === 'support') return e.pLowerTH ?? e.pSameTH;
  return undefined;
}

/** "Ikkyo 87%, Ciribaski 86%, Lord Thanatos 85% (3★ odds on a top-3 base)" — at most `max` names, then "+N more". */
function tierNames(guidance: Guidance, tier: Tier, max: number): string {
  const list = tierMembers(guidance.entries, tier);
  const label = tierOddsLabel(tier, list, guidance.derived);
  const shown = list.slice(0, max).map((e) => {
    const p = label ? tierOdds(e, tier, guidance.derived) : undefined;
    return `${md(e.name)}${finite(p) ? ` ${pct(p)}` : ''}`;
  });
  if (!shown.length) return '';
  const more = list.length > max ? ` +${list.length - max} more` : '';
  return `${shown.join(', ')}${more}${label ? ` (${label})` : ''}`;
}

/** Who's who by target-guidance tier (used when there's no plan to show); every percentage says what it's for. */
export function guidanceLines(view: SnapshotView): string[] {
  const guidance = guidanceTiers(view);
  const lines: string[] = [];
  for (const tier of ['anchor', 'flex', 'support', 'unproven'] as const) {
    const names = tierNames(guidance, tier, 6);
    if (names) lines.push(`• **${TIER_TEXT[tier].label}** — ${TIER_TEXT[tier].how}: ${names}`);
  }
  if (guidance.derived && guidance.entries.length) lines.push('*Tiers estimated from player ratings.*');
  return lines;
}

/** An opponent's TH mix: bases per TH level, and where it comes from (when the snapshot says). */
export interface OpponentMix {
  counts: Map<number, number>;
  /** 'war' = the lineup of their latest war this season; 'roster' = the league roster (sign-up THs). */
  from?: 'war' | 'roster';
}

/** Parse a TH → count record ({"19": 12, "18": 3}) or list ([{th: 19, count: 12}]); undefined unless sane. */
export function parseTHCounts(raw: unknown): Map<number, number> | undefined {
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
  return counts.size && total <= 60 ? counts : undefined;
}

/**
 * The TH mix of the opponent we play in `round`, from snapshot.current.remainingOpponents[].thCounts (optional
 * fields `thCounts` and `thCountsFrom`; absent in older snapshots → undefined).
 */
export function opponentMix(view: SnapshotView, round: number): OpponentMix | undefined {
  const o = remainingOpponents(view).find((x) => x.round === round) as { thCounts?: unknown; thCountsFrom?: unknown } | undefined;
  const counts = parseTHCounts(o?.thCounts);
  if (!counts) return undefined;
  const from = o?.thCountsFrom === 'war' || o?.thCountsFrom === 'roster' ? o.thCountsFrom : undefined;
  return { counts, ...(from ? { from } : {}) };
}

/** Most common TH among the tiered players (our hitters), else the eligibility minimum. */
function ourMainTH(view: SnapshotView, guidance: Guidance): number {
  const counts = new Map<number, number>();
  for (const e of guidance.entries) if (finite(e.th)) counts.set(e.th, (counts.get(e.th) ?? 0) + 1);
  let th = view.eligibleMinTH;
  let best = 0;
  for (const [t, n] of counts) if (n > best || (n === best && t > th)) [th, best] = [t, n];
  return th;
}

/** Lineup size of our wars this season (15 when unknown). */
function warSize(view: SnapshotView): number {
  const sizes = arr(view.current?.wars).map((w) => w.teamSize).filter((n) => finite(n) && n > 0);
  return sizes.at(-1) ?? 15;
}

const joinNames = (names: string[]) => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** "12 TH19 · 3 TH18": bases per TH, highest TH first. */
function mixList(counts: ReadonlyMap<number, number>): string {
  return [...counts].sort((a, b) => b[0] - a[0]).map(([t, n]) => `${n} TH${t}`).join(' · ');
}

/**
 * The first line of "How to split the bases": the opponent, their TH mix and what it means for the freebies —
 * "• Round 7 vs Dutch Loyality: 15 TH19 — no freebies; anchors take the hardest." Exact for a war lineup, a range
 * for a league roster (they field `size` of its members); without a mix in the data, says to count in-game.
 */
function mixLine(label: string, mix: OpponentMix | undefined, lower: { min: number; max: number } | undefined, th: number, size: number): string {
  if (!mix || !lower) return `• ${label}: their TH mix isn't in the data yet — count their bases below TH${th} in-game.`;
  const source = mix.from === 'war' ? ' (their lineup in their latest war)' : mix.from === 'roster' ? ' on their league roster (sign-up THs)' : '';
  const lowerTHs = [...mix.counts.keys()].filter((t) => t < th);
  const n = lower.max;
  const which = lowerTHs.length === 1 ? `the TH${lowerTHs[0]}${n === 1 ? '' : 's'}` : `below TH${th}`;
  const freebies =
    n === 0
      ? 'no freebies'
      : lower.min === n
        ? `${n} ${n === 1 ? 'freebie' : 'freebies'} for support hitters (${which}, usually ${n === 1 ? `#${size}` : `#${size - n + 1}–#${size}`})`
        : `about ${lower.min === 0 ? `up to ${n}` : `${lower.min}–${n}`} freebies for support hitters (below TH${th}, usually at the bottom once they pick their ${size})`;
  return `• ${label}: ${mixList(mix.counts)}${source} — ${freebies}; anchors take the hardest.`;
}

/**
 * How to split the bases in `round` when there's no plan: the opponent's TH mix (remainingOpponents[].thCounts, when
 * the snapshot has it) and the waves it implies — anchors early on the hardest bases (the lowest 3★ odds for an
 * average attacker), the weakest support hitters on the lower-TH bases (else the bottom ones) in wave 1, everyone else
 * in wave 2, nobody waiting for leftovers.
 */
export function roundGuidanceLines(view: SnapshotView, round: number, guidance: Guidance = guidanceTiers(view)): string[] {
  const th = ourMainTH(view, guidance);
  const size = warSize(view);
  const mix = opponentMix(view, round);
  const anchors = tierMembers(guidance.entries, 'anchor');
  const strong = anchors.length ? anchors : tierMembers(guidance.entries, 'flex').slice(0, 3);
  const support = tierMembers(guidance.entries, 'support');

  // Lower-TH bases: exact for a war lineup, a range for a roster (they field `size` of its members).
  let lower: { min: number; max: number } | undefined;
  if (mix) {
    const total = [...mix.counts.values()].reduce((a, b) => a + b, 0);
    const below = [...mix.counts].filter(([t]) => t < th).reduce((sum, [, n]) => sum + n, 0);
    const atOrAbove = total - below;
    lower = total > size ? { min: Math.max(0, size - atOrAbove), max: Math.min(below, size) } : { min: below, max: below };
  }
  const lines: string[] = [mixLine(roundLabel(view, round, {}), mix, lower, th, size)];

  const strongNames = strong.slice(0, 5).map((e) => md(e.name));
  const strongList = strong.length > 5 ? `${strongNames.join(', ')} +${strong.length - 5} more` : joinNames(strongNames);
  const strongText = strong.length ? `${anchors.length ? 'anchors' : 'your strongest hitters'} ${strongList}` : 'your strongest hitters';
  const freebies = lower?.max;
  /** Bottom bases the support hitters take when there are no lower-TH ones. */
  const BOTTOM = 3;
  const supportCount = Math.min(freebies === undefined ? 4 : freebies === 0 ? BOTTOM : freebies, support.length);
  const supportNames = support.slice(0, supportCount).map((e) => md(e.name));
  const listed = freebies === undefined && support.length > supportCount ? `${supportNames.join(', ')}, …` : joinNames(supportNames);
  const who = supportNames.length ? `${listed} (whoever of them is in this war)` : 'the weakest hitters in this war';
  const target =
    freebies === undefined
      ? `on any bases below TH${th}, else the bottom ones`
      : freebies === 0
        ? `on the bottom ${BOTTOM}`
        : lower && lower.min !== lower.max
          ? `on the bases below TH${th}`
          : `on the ${freebies === 1 ? `TH${th - 1}` : `${freebies} bases below TH${th}`}`;
  const top = freebies === 0 ? 'their hardest bases' : `their hardest TH${th}s`;
  lines.push(`• **Wave 1 — first hours:** ${strongText} on ${top}; support hitters, weakest first, ${target}: ${who}.`);
  lines.push(`• **Wave 2:** everyone else, hardest same-TH base first.`);
  lines.push(
    freebies
      ? `• **Nobody waits:** once the TH${th}s are gone, a late hit finds only lower-TH leftovers — a wasted anchor. If a hard base fails, the next anchor takes it.`
      : '• **Nobody waits:** late hits land on leftovers. If a hard base fails, the next anchor takes it.',
  );
  return lines;
}

function fallback(view: SnapshotView, status: RoundStatus, live: LiveState, round: number | undefined, footerText: string): MessagePayload {
  const target = round ?? status.liveRound ?? status.prepRound;
  const lines: string[] = [];
  if (target && (target === status.liveRound || target === status.prepRound)) {
    const what = target === status.liveRound ? 'on battle day' : 'in preparation';
    lines.push(`${roundLabel(view, target, {}, { bold: true })} is ${what}, but there's no plan for it in the data.`);
  } else if (target) {
    lines.push(`${roundLabel(view, target, status, { bold: true })} isn't in preparation or on battle day yet, so there's nothing to plan from.`);
  } else {
    lines.push('No war is on battle day or in preparation right now.');
  }
  if (!live.configured) {
    lines.push(
      'Live re-plans need live war data: a bot admin sets `COC_API_TOKEN` on the Worker (docs/SETUP.md, step b). Then `/cwl plan` re-plans from the current score before every hit.',
    );
  } else if (!live.available) {
    lines.push("Live war data couldn't be loaded right now — please try again in a minute.");
  }
  const guidance = guidanceTiers(view);
  if (target && guidance.entries.length) {
    lines.push('', '**How to split the bases**', ...roundGuidanceLines(view, target, guidance));
  }
  const tiers = guidanceLines(view);
  if (tiers.length) lines.push('', "**Who's who**", ...tiers);
  else lines.push('', "• Don't wait: late hits land on leftovers. If a hard base fails, re-plan before the next hit.");
  return noticeEmbed(target ? `Plan — ${roundLabel(view, target, status, { plain: true })}` : 'Plan', lines, footerText, COLORS.info);
}

export async function runPlan(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const round = ctx.getInteger('round');
  const status = roundStatus(view);
  const now = ctx.now();
  const current = view.current;
  const ended = (r: number) => (current?.wars ?? []).find((w) => w.round === r)?.state === 'warEnded';

  if (round !== undefined && ended(round)) {
    return noticeEmbed(`Round ${round}`, [`Round ${round} is over — see \`/cwl review round:${round}\` for the hindsight review.`], footer(view, ctx).text);
  }

  const live = await loadLive(ctx, view);
  if (live.available) {
    const war =
      round !== undefined
        ? live.wars.find((w) => w.round === round)
        : (live.wars.find((w) => w.state === 'inWar') ?? live.wars.find((w) => w.state === 'preparation'));
    const liveFooter = footer(view, ctx, { live: true, liveAgeMs: live.ageMs }).text;
    if (war && war.state === 'warEnded') {
      return noticeEmbed(`Round ${war.round}`, [`Round ${war.round} is over — see \`/cwl review round:${war.round}\`.`], liveFooter);
    }
    const plan = war ? planLiveWar(view, war, now, { seasonId: live.seasonId }) : undefined;
    if (war && plan) {
      const options = livePlanOptions(view, now, live.seasonId);
      return renderPlan(plan, {
        siteUrl: ctx.siteUrl,
        linkSeason: live.seasonId ?? war.season,
        footerText: liveFooter,
        sourceLine: war.state === 'inWar' ? 'Live re-plan from the current war state.' : 'Live lineups from the Clash of Clans API.',
        startTime: war.startTime,
        endTime: war.endTime,
        now,
        predict: planPredictor(view, war.teamSize || 15, options.seasonIndex),
      });
    }
  }

  const plans = [current?.plan, current?.nextPlan].filter((p): p is WarPlan => !!p && Array.isArray(p.rows));
  const plan = round !== undefined ? plans.find((p) => p.round === round) : plans[0];
  if (plan) {
    const why = !live.configured
      ? 'live re-plans need `COC_API_TOKEN` (see /cwl help)'
      : live.available
        ? 'the live data has no war for this round'
        : "live data couldn't be loaded right now";
    const summary = plan.state === 'preparation' ? current?.prepWar : current?.battleWar;
    const seasonIndex = livePlanOptions(view, now, current?.season).seasonIndex;
    return renderPlan(plan, {
      siteUrl: ctx.siteUrl,
      linkSeason: current?.season ?? plan.season,
      footerText: footer(view, ctx).text,
      sourceLine: `Plan from the last data update — ${why}.`,
      startTime: summary?.startTime,
      endTime: summary?.endTime,
      now,
      predict: planPredictor(view, summary?.teamSize || 15, seasonIndex),
    });
  }
  return fallback(view, status, live, round, footer(view, ctx).text);
}

export const planHandler: CommandHandler = {
  fast: true,
  run: runPlan,
};
