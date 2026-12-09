/**
 * /cwl player <player> — one player's rating (± interval, confidence), TH, target tier and advice, form this
 * season / recently / all time, 3★ streak, defense, active flags and their latest attacks. A player who left
 * the clan is marked "(left)".
 *
 * One strength number per meaning: the Rating (career, 3★ odds vs a same-TH base at a mirror spot — the same number
 * as /cwl leaderboard's Rtg) and the tier's odds by kind of base, from their usual lineup spot. ±★ columns are stars
 * above or below an average attacker on the same bases.
 *
 * The latest attacks come from the dashboard's data/players/<tag>.json (fetched with a short timeout); when
 * that file can't be loaded the reply simply links to the dashboard instead.
 */
import type { AttackRecord, PlayerDetail, PlayerSeasonLine, SnapshotPlayer, StatBlock } from '../../core/analytics/types';
import { Limits, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, escapeMarkdown, fitLines, fixed, isHttpUrl, NONE, pct, phoneTable, playerUrl, signed } from '../format';
import type { CommandContext, CommandHandler } from '../router';
import { playerDetailPath } from '../site-data';
import {
  attacksOf,
  dedupeFlags,
  findPlayer,
  footer,
  guidanceTiers,
  isFormerMember,
  memberName,
  requireSnapshot,
  shortSeason,
  urlField,
  type SnapshotView,
  type TierEntry,
} from './common';
import { FLAG_SECTIONS } from './flags';

/** Latest attacks listed. */
export const RECENT_ATTACKS = 6;
/** Seasons listed in the per-season table. */
export const HISTORY_SEASONS = 6;
/** Budget for the player's detail file. */
export const PLAYER_DETAIL_TIMEOUT_MS = 2_000;

const TIER_LABEL: Record<TierEntry['tier'], string> = { anchor: 'Anchor', flex: 'Flex', support: 'Support', unproven: 'Unproven' };
const TIER_ADVICE: Record<TierEntry['tier'], string> = {
  anchor: 'take one of their hardest bases early — the bases with the lowest 3★ odds for an average attacker.',
  flex: 'solid on typical same-TH bases.',
  support: 'best on lower-TH and bottom bases.',
  unproven: 'little CWL history — a mirror or lower-TH base.',
};

/** Latest attacks from a players/<tag>.json payload (newest first), or undefined when unusable. */
export function latestAttacks(detail: unknown, count = RECENT_ATTACKS): AttackRecord[] | undefined {
  const attacks = (detail as Partial<PlayerDetail> | undefined)?.attacks;
  if (!Array.isArray(attacks)) return undefined;
  return attacks
    .filter((a) => a && typeof a.stars === 'number')
    .sort((a, b) => (b.seasonIndex ?? 0) - (a.seasonIndex ?? 0) || b.round - a.round || b.order - a.order)
    .slice(0, count);
}

/** Per-season lines from a players/<tag>.json payload (newest first), or undefined when unusable. */
export function seasonHistory(detail: unknown, count = HISTORY_SEASONS): PlayerSeasonLine[] | undefined {
  const lines = (detail as Partial<PlayerDetail> | undefined)?.summary?.bySeason;
  if (!Array.isArray(lines)) return undefined;
  return lines
    .filter((l) => l && l.stats && typeof l.season === 'string')
    .sort((a, b) => (b.seasonIndex ?? 0) - (a.seasonIndex ?? 0))
    .slice(0, count);
}

const LEAGUE_ABBR: Record<string, string> = { Bronze: 'BL', Silver: 'SL', Gold: 'GL', Crystal: 'CrL', Master: 'ML', Champion: 'CL', Titan: 'TL', Legend: 'LL' };
const ROMAN: Record<string, string> = { I: '1', II: '2', III: '3' };

/** "Champion League III" → "CL3", "Legend League" → "LL", unknown → "". */
export function leagueAbbr(name: string | undefined): string {
  const m = /^(\w+) League(?: (I{1,3}))?$/.exec(name ?? '');
  if (!m) return '';
  return `${LEAGUE_ABBR[m[1]!] ?? m[1]!.slice(0, 2)}${m[2] ? (ROMAN[m[2]] ?? '') : ''}`;
}

/** Header of the "stars over an average attacker on the same bases" columns. */
export const OVER_AVG_HEADER = '±★';

function historyTable(lines: PlayerSeasonLine[]): string {
  return phoneTable(
    ['Season', 'Lg', 'TH', 'Att', '3★%', OVER_AVG_HEADER],
    lines.map((l) => {
      const att = attacksOf(l.stats);
      return [shortSeason(l.season), leagueAbbr(l.league) || NONE, l.th, att, att ? pct(l.stats.tripleRate) : NONE, att ? signed(l.stats.starsOverExpected, 1) : NONE];
    }),
    { flex: 0, align: ['left', 'left', 'right', 'right', 'right', 'right'] },
  );
}

function formTable(p: SnapshotPlayer, windowSeasons: number): string {
  const rows: [string, StatBlock | undefined][] = [
    ['Season', p.windows?.current],
    [`Last ${windowSeasons}`, p.windows?.recent],
    ['All', p.windows?.all],
  ];
  return phoneTable(
    ['', 'Att', '★', '3★%', '≤1★', 'Miss', OVER_AVG_HEADER],
    rows.map(([label, b]) => {
      const att = attacksOf(b);
      return [
        label,
        att,
        b ? b.stars : 0,
        att && b ? pct(b.tripleRate) : NONE,
        b ? b.ones + b.zeros : 0,
        b ? b.missed : 0,
        att && b ? signed(b.starsOverExpected, 1) : NONE,
      ];
    }),
    { flex: 0, align: ['left', 'right', 'right', 'right', 'right', 'right', 'right'] },
  );
}

function attacksTable(attacks: AttackRecord[]): string {
  return phoneTable(
    ['Season', 'R', 'Hit', 'TH', '★', '%', '+'],
    attacks.map((a) => [shortSeason(a.season), a.round, `${a.attackerRank}→${a.defenderRank}`, a.defenderTH, a.stars, Math.round(a.destruction), a.newStars]),
    { flex: 0, align: ['left', 'right', 'right', 'right', 'right', 'right', 'right'] },
  );
}

function defenseLine(label: string, b: StatBlock | undefined): string | undefined {
  const d = b?.defense;
  if (!d || !d.defended) return undefined;
  return `${label}: ${d.defended} hits taken · ${fixed(d.avgStarsAllowed, 2)}★ allowed per hit · 3★'d ${pct(d.tripleAllowedRate)}`;
}

export interface PlayerMessageInput {
  view: SnapshotView;
  player: SnapshotPlayer;
  /** Latest attacks (newest first); undefined when the detail file couldn't be loaded. */
  attacks?: AttackRecord[];
  /** Per-season lines (newest first); undefined when the detail file couldn't be loaded. */
  history?: PlayerSeasonLine[];
  siteUrl: string;
  footerText: string;
}

export function buildPlayerMessage({ view, player: p, attacks, history, siteUrl, footerText }: PlayerMessageInput): MessagePayload {
  const url = playerUrl(siteUrl, p.tag);
  const r = p.rating;
  const windowSeasons = view.snapshot.config?.thresholds?.windowSeasons ?? 3;
  const lines: string[] = [];
  if (r && Number.isFinite(r.xTriple)) {
    const range = Number.isFinite(r.xTripleLow) && Number.isFinite(r.xTripleHigh) ? ` (80% range ${pct(r.xTripleLow)}–${pct(r.xTripleHigh)})` : '';
    const conf = r.confidence ? ` · ${r.confidence} confidence${Number.isFinite(r.n) ? `, ${r.n} attacks` : ''}` : '';
    lines.push(`**Rating ${pct(r.xTriple)}**${range}${conf}`);
    lines.push('Career rating: 3★ odds vs a same-TH base at a mirror spot, adjusted for target difficulty (recent hits count more).');
  } else {
    lines.push('No rating yet (no CWL attacks in the data).');
  }
  const guidance = guidanceTiers(view);
  const tier = guidance.entries.find((e) => e.tag === p.tag);
  if (tier) {
    const lower = tier.pLowerTH !== undefined && Number.isFinite(tier.th) ? [`a TH${tier.th - 1} ${pct(tier.pLowerTH)}`] : [];
    const odds = guidance.derived
      ? `estimated from the rating: ${pct(tier.pSameTH)} on a same-TH base`
      : [`from their usual lineup spot: top-3 ${pct(tier.pTop3)}`, `mid ${pct(tier.pSameTH)}`, ...(tier.pBottom3 !== undefined ? [`bottom-3 ${pct(tier.pBottom3)}`] : []), ...lower].join(' · ');
    // The pipeline's advice is data (escaped); the fallback is our own text.
    const advice = tier.advice ? escapeMarkdown(tier.advice) : `${TIER_LABEL[tier.tier]}: ${TIER_ADVICE[tier.tier]}`;
    lines.push(`**${TIER_LABEL[tier.tier]}** — ${advice} (3★ odds ${odds})`);
  }
  const roster = isFormerMember(p)
    ? `left the clan (last CWL ${p.lastSeason ?? 'unknown'})`
    : p.inCurrentRoster
      ? 'in the current CWL roster'
      : `not in the current roster (last CWL ${p.lastSeason ?? 'unknown'})`;
  lines.push(`${p.tag} · TH${p.th} · ${roster}${p.seasonsPlayed ? ` · ${p.seasonsPlayed} seasons` : ''}`);
  if (p.streaks) {
    lines.push(
      p.streaks.currentTriple > 0
        ? `3★ streak: **${p.streaks.currentTriple}** in a row (best ${p.streaks.bestTriple})`
        : `3★ streak: none right now (best ${p.streaks.bestTriple})`,
    );
  }
  if (typeof p.starsThisSeason === 'number') lines.push(`Stars this season: ${p.starsThisSeason} (8+ earns full league medals)`);
  lines.push(`*${OVER_AVG_HEADER} = stars above (+) or below (−) an average attacker on the same bases.*`);

  const fields: EmbedField[] = [{ name: 'Form', value: formTable(p, windowSeasons) }];
  const defense = [defenseLine(`Last ${windowSeasons} seasons`, p.windows?.recent), defenseLine('All time', p.windows?.all)].filter((l): l is string => !!l);
  if (defense.length) fields.push({ name: 'Defense', value: defense.join('\n') });

  const flags = dedupeFlags(view.flags.filter((f) => f.playerTag === p.tag));
  if (flags.length) {
    const flagLines = FLAG_SECTIONS.flatMap((s) => flags.filter(s.match).map((f) => `**${s.title}** · ${escapeMarkdown(f.title)}`));
    fields.push({ name: `Active flags, last ${windowSeasons} seasons (${flags.length})`, value: fitLines(flagLines, Limits.fieldValue) });
  }

  if (attacks === undefined) {
    fields.push({
      name: 'Latest attacks',
      value: `Couldn't load the latest attacks and season history right now${isHttpUrl(url) ? ` — they're on the [dashboard](${url})` : ''}.`,
    });
  } else if (attacks.length) {
    fields.push({ name: `Latest ${attacks.length} attacks`, value: attacksTable(attacks) });
  } else {
    fields.push({ name: 'Latest attacks', value: 'No CWL attacks in the data yet.' });
  }
  if (history && history.length > 1) fields.push({ name: `Last ${history.length} seasons`, value: historyTable(history) });

  return {
    embeds: [
      {
        title: `${memberName(p.name, p, { plain: true })} · TH${p.th}`,
        ...urlField(url),
        color: tier?.tier === 'anchor' ? COLORS.good : tier?.tier === 'support' ? COLORS.warn : COLORS.brand,
        description: lines.join('\n'),
        fields,
        footer: { text: footerText },
      },
    ],
  };
}

export async function runPlayer(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const player = findPlayer(view, ctx.getString('player') ?? '');
  const detail = await ctx.loadSiteJson(playerDetailPath(player.tag), { timeoutMs: PLAYER_DETAIL_TIMEOUT_MS });
  return buildPlayerMessage({
    view,
    player,
    attacks: latestAttacks(detail),
    history: seasonHistory(detail),
    siteUrl: ctx.siteUrl,
    footerText: footer(view, ctx).text,
  });
}

export const playerHandler: CommandHandler = {
  fast: true,
  run: runPlayer,
};
