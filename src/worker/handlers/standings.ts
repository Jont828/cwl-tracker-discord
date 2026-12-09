/**
 * /cwl standings — league group table (rank, W-L(-T), total stars incl. +10 per win, destruction, simulated
 * promotion/demotion chances), our clan marked with ">", the outlook sentence from the data pipeline, and who
 * we still play ("Round 6 vs Asya Hunları (live)" when the round is known).
 */
import type { StandingRow, Standings } from '../../core/analytics/types';
import { normalizeTag } from '../../core/tags';
import { Limits, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, escapeMarkdown, fitLines, phoneTable } from '../format';
import type { CommandContext, CommandHandler } from '../router';
import { footer, md, remainingOpponents, requireSnapshot, roundLabel, roundStatus, type SnapshotView } from './common';
import { noticeEmbed } from './wars';

const chance = (p: number | undefined) => (typeof p === 'number' && Number.isFinite(p) ? String(Math.round(p * 100)) : '—');

/** The standings table (≤ 38 columns). */
export function standingsTable(standings: Standings, clanTag: string): string {
  const rows = [...standings.rows].sort((a, b) => a.rank - b.rank);
  const ties = rows.some((r) => r.ties > 0);
  const promo = rows.some((r) => r.promotionChance !== undefined);
  const demo = rows.some((r) => r.demotionChance !== undefined);
  const us = normalizeTag(clanTag);
  const header = ['#', 'Clan', ties ? 'W-L-T' : 'W-L', '★', 'Dest', ...(promo ? ['Up%'] : []), ...(demo ? ['Dn%'] : [])];
  const body = rows.map((r: StandingRow) => [
    `${normalizeTag(r.clanTag) === us ? '>' : ''}${r.rank}`,
    r.name,
    ties ? `${r.wins}-${r.losses}-${r.ties}` : `${r.wins}-${r.losses}`,
    r.totalStars,
    Math.round(r.destruction),
    ...(promo ? [chance(r.promotionChance)] : []),
    ...(demo ? [chance(r.demotionChance)] : []),
  ]);
  return phoneTable(header, body, { flex: 1, align: ['right', 'left', 'right', 'right', 'right', 'right', 'right'], maxLength: Limits.fieldValue });
}

export function buildStandingsMessage(view: SnapshotView, standings: Standings, footerText: string): MessagePayload {
  const league = standings.league?.name ?? view.current?.league?.name ?? 'CWL';
  const lines: string[] = [];
  if (standings.outlook) lines.push(escapeMarkdown(standings.outlook));
  const spots = (n: number, where: string, verb: string) => `${where} ${n} ${verb}${n === 1 ? 's' : ''}`;
  const zones = [
    standings.promotionSpots ? spots(standings.promotionSpots, 'Top', 'promote') : '',
    standings.demotionSpots ? spots(standings.demotionSpots, 'bottom', 'drop') : '',
  ].filter(Boolean);
  lines.push(`${zones.length ? `${zones.join(', ')} · ` : ''}score = war stars + 10 per win; ties go to total destruction.`);

  const fields: EmbedField[] = [{ name: `After ${standings.roundsCompleted} of 7 rounds`, value: standingsTable(standings, view.clanTag) }];
  const liveRows = standings.rows.filter((r) => r.live);
  if (liveRows.length) {
    fields.push({
      name: 'Live wars (not counted yet)',
      value: liveRows.map((r) => `${md(r.name)}: ${r.live!.stars}★ vs ${r.live!.opponentStars}★`).join('\n'),
    });
  }
  const remaining = remainingOpponents(view);
  if (remaining.length) {
    // "Round 6 vs Asya Hunları (live)" when the round is known, else just the clan.
    const status = roundStatus(view);
    const sorted = [...remaining].sort((a, b) => (a.round ?? 99) - (b.round ?? 99));
    const lines = sorted.map((o) => (o.round !== undefined ? roundLabel(view, o.round, status) : md(o.name)));
    fields.push({ name: `${md(view.clanName)} still to play`, value: fitLines(lines, Limits.fieldValue) });
  }
  const hasChances = standings.rows.some((r) => r.promotionChance !== undefined || r.demotionChance !== undefined);
  if (hasChances) lines.push('Up% / Dn% = simulated promotion / demotion chance from the remaining wars.');
  return {
    embeds: [
      {
        title: `Standings — ${league} (${standings.season})`,
        color: COLORS.brand,
        description: lines.join('\n'),
        fields,
        footer: { text: footerText },
      },
    ],
  };
}

export async function runStandings(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const standings = view.current?.standings;
  if (!standings || !Array.isArray(standings.rows) || !standings.rows.length) {
    return noticeEmbed('Standings', ['No standings for the current season yet.'], footer(view, ctx).text);
  }
  return buildStandingsMessage(view, standings, footer(view, ctx).text);
}

export const standingsHandler: CommandHandler = {
  fast: true,
  run: runStandings,
};
