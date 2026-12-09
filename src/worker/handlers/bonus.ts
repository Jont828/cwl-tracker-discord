/**
 * /cwl bonus — who should get this season's league bonus medals, from snapshot.current.bonus (computed by the data
 * pipeline): how many bonuses there are (league base + 1 per war win), medals per bonus, how the score works (the
 * published rule: difficulty-adjusted stars, so taking a hard base is never penalised; a missed attack
 * disqualifies; one bonus per person), the recommended players, the next 3 in line, and who is disqualified and
 * why. Worded "so far" until the season ends, then final.
 */
import type { BonusRecommendation } from '../../core/analytics/types';
import { normalizeTag } from '../../core/tags';
import { Limits, truncate, type EmbedField, type MessagePayload } from '../discord';
import { bonusUrl, COLORS, escapeMarkdown, fixed, signed } from '../format';
import type { CommandContext, CommandHandler } from '../router';
import { fitFields, footer, linesToFields, memberName, playerByTag, requireSnapshot, urlField, type SnapshotView } from './common';
import { noticeEmbed } from './wars';

/** Players listed under "Next in line". */
export const NEXT_IN_LINE = 3;
/** Rounds in a CWL season. */
const CWL_ROUNDS = 7;
/** The scoring rule is one sentence; cap it so the description always fits. */
const MAX_METHOD = 1_000;

export type BonusCandidate = BonusRecommendation['candidates'][number];

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const bonuses = (n: number) => plural(n, 'bonus', 'bonuses');
const num = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);

/**
 * Highest score first — the order bonuses are handed out in. Used with a stable sort, so ties keep the
 * pipeline's order (it breaks them by more 3★ hits, then more destruction).
 */
export function byScore(a: BonusCandidate, b: BonusCandidate): number {
  return num(b.score) - num(a.score);
}

/** "score 27.4 · 21 new★ · +6.4 vs expected · 0 missed" */
export function candidateStats(c: BonusCandidate): string {
  return `score ${fixed(c.score, 1)} · ${num(c.newStars)} new★ · ${signed(c.starsOverExpected, 1)} vs expected · ${num(c.missed)} missed`;
}

export interface BonusGroups {
  /** Recommended (and not disqualified), best first. */
  recommended: BonusCandidate[];
  /** The best eligible players without a bonus (at most {@link NEXT_IN_LINE}). */
  next: BonusCandidate[];
  /** Not eligible, with the reason in `disqualified`. */
  disqualified: BonusCandidate[];
}

/** Split the candidates for display. */
export function groupCandidates(bonus: Pick<BonusRecommendation, 'candidates'>): BonusGroups {
  const all = (Array.isArray(bonus.candidates) ? bonus.candidates : []).filter((c) => c && typeof c.name === 'string');
  const disqualified = all.filter((c) => !!c.disqualified).sort(byScore);
  const eligible = all.filter((c) => !c.disqualified).sort(byScore);
  return {
    recommended: eligible.filter((c) => c.recommended === true),
    next: eligible.filter((c) => c.recommended !== true).slice(0, NEXT_IN_LINE),
    disqualified,
  };
}

/** Our wars left this season (0 when the season is over). */
function warsLeft(view: SnapshotView): number | undefined {
  const c = view.current;
  if (!c) return undefined;
  if (c.state === 'ended') return 0;
  const us = normalizeTag(view.clanTag);
  const row = (Array.isArray(c.standings?.rows) ? c.standings.rows : []).find((r) => normalizeTag(r.clanTag) === us);
  if (row && Number.isFinite(row.remainingWars)) return row.remainingWars;
  const wars = Array.isArray(c.wars) ? c.wars : [];
  return Math.max(0, CWL_ROUNDS - wars.filter((w) => w.state === 'warEnded').length);
}

/** The /cwl bonus message for a recommendation. */
export function buildBonusMessage(view: SnapshotView, bonus: BonusRecommendation, siteUrl: string, footerText: string): MessagePayload {
  const { recommended, next, disqualified } = groupCandidates(bonus);
  const count = Math.max(0, Math.round(num(bonus.count)));
  const final = bonus.final === true;
  const league = view.current?.league?.name;
  const name = (c: BonusCandidate) => `**${memberName(c.name, playerByTag(view, c.tag))}**`;

  const lines: string[] = [];
  const medals = typeof bonus.medalsEach === 'number' && bonus.medalsEach > 0 ? ` · ${bonus.medalsEach} medals each` : '';
  lines.push(`**${bonuses(count)}${final ? '' : ' so far'}**${medals}`);
  const wins = Math.max(0, Math.round(num(bonus.wins)));
  const base = Math.max(0, Math.round(num(bonus.base)));
  const source = `${league ? escapeMarkdown(league) : 'The league'} gives ${base}, plus 1 per war win (${final ? plural(wins, 'win') : `${wins} so far`}).`;
  const left = warsLeft(view);
  if (bonus.partial && typeof bonus.note === 'string' && bonus.note.trim()) {
    lines.push(`⚠️ ${escapeMarkdown(truncate(bonus.note.trim(), MAX_METHOD))}`);
  }
  if (final) lines.push(`${source} Final — the season is over.`);
  else if (left === 1) lines.push(`${source} A win in the last war adds one more.`);
  else lines.push(`${source}${left ? ` Each win in the ${left} wars left adds one more.` : ''}`);
  if (typeof bonus.method === 'string' && bonus.method.trim()) {
    lines.push(`**How it's scored:** ${escapeMarkdown(truncate(bonus.method.trim(), MAX_METHOD))}`);
  }
  if (count > 0 && recommended.length < count) {
    lines.push(`Only ${plural(recommended.length, 'eligible player')} for ${bonuses(count)}.`);
  }

  const fields: EmbedField[] = [];
  if (recommended.length) {
    const label = `Recommended${final ? '' : ' so far'} (${recommended.length})`;
    fields.push(...linesToFields(label, recommended.map((c, i) => `${i + 1}. ${name(c)} — ${candidateStats(c)}`), 2));
  } else {
    fields.push({ name: 'Recommended', value: count > 0 ? 'Nobody is eligible yet.' : 'No bonuses to hand out.' });
  }
  if (next.length) fields.push({ name: 'Next in line', value: next.map((c) => `• ${name(c)} — ${candidateStats(c)}`).join('\n') });
  if (disqualified.length) {
    const why = (c: BonusCandidate) => `• ${name(c)} — ${escapeMarkdown(String(c.disqualified))}`;
    fields.push(...linesToFields(`Disqualified (${disqualified.length})`, disqualified.map(why), 2));
  }

  const title = `Bonus medals — ${bonus.season || view.currentSeasonId || 'this season'}${final ? '' : ' (so far)'}`;
  const description = lines.join('\n');
  return {
    embeds: [
      {
        title,
        ...urlField(bonusUrl(siteUrl)),
        color: final ? COLORS.good : COLORS.brand,
        description,
        fields: fitFields(fields, Limits.embedTotal - Math.min(title.length, Limits.embedTitle) - description.length - footerText.length - 20),
        footer: { text: footerText },
      },
    ],
  };
}

export async function runBonus(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const bonus = view.current?.bonus;
  if (!bonus || typeof bonus !== 'object' || !Array.isArray(bonus.candidates)) {
    const why = view.current
      ? "There's no bonus-medal recommendation in the data yet — it appears with the next data update."
      : 'No CWL season is in the data yet.';
    return noticeEmbed('Bonus medals', [why], footer(view, ctx).text);
  }
  return buildBonusMessage(view, bonus, ctx.siteUrl, footer(view, ctx).text);
}

export const bonusHandler: CommandHandler = {
  fast: true,
  run: runBonus,
};
