/**
 * /cwl leaderboard — strongest attackers. Rating (difficulty-adjusted model 3★ odds, a career-long estimate) is the
 * headline; 3★%, stars over an average attacker per attack (±★/a) and attack counts are for the chosen window.
 * Scopes season/recent rank the eligible roster (players who left the clan are out); scope all ranks everyone,
 * former members marked "(left)".
 *
 * Ranked by rating, the leaders whose ratings are within the model's uncertainty of #1 are called a tie
 * ("#1–3 ≈ tied"), and long current 3★ streaks are listed as the form cue the career rating moves slowly on.
 */
import type { SnapshotPlayer, StatBlock } from '../../core/analytics/types';
import {
  DEFAULT_LEADERBOARD_SCOPE,
  DEFAULT_LEADERBOARD_SORT,
  LEADERBOARD_SCOPES,
  LEADERBOARD_SORTS,
  type LeaderboardScope,
  type LeaderboardSort,
} from '../commands';
import { Limits, type MessagePayload } from '../discord';
import { COLORS, fitWithSuffix, NONE, pct, phoneFlexWidth, phoneTable, signed, type PhoneTableOptions } from '../format';
import type { CommandHandler } from '../router';
import { attacksOf, eligibleRoster, footer, isFormerMember, LEFT_MARKER, md, memberName, playerByTag, requireSnapshot, urlField, type SnapshotView } from './common';

/** Rows shown. */
export const LEADERBOARD_SIZE = 15;
/** Current 3★ streaks at least this long are listed under the table (the form cue). */
export const HOT_STREAK = 10;

const SORT_LABEL: Record<LeaderboardSort, string> = {
  rating: 'rating',
  triples: '3★ rate',
  stars: 'average stars',
  over_expected: 'stars over an average attacker per attack',
};

const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const joinNames = (names: string[]) => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/**
 * The leading rows that are statistically tied with #1 (ranked by rating): each one's latent skill is within
 * max(#1's, its own) posterior SD of #1's. [] when #1 stands alone or the ratings carry no skill/SD.
 */
export function tiedLeaders(rows: readonly LeaderboardRow[]): LeaderboardRow[] {
  const lead = rows[0]?.player.rating;
  if (!lead || !finite(lead.skill) || !finite(lead.skillSd)) return [];
  const group = [rows[0]!];
  for (const row of rows.slice(1)) {
    const r = row.player.rating;
    if (!r || !finite(r.skill) || !finite(r.skillSd) || Math.abs(lead.skill - r.skill) >= Math.max(lead.skillSd, r.skillSd)) break;
    group.push(row);
  }
  return group.length > 1 ? group : [];
}

/** The model's recency half-life in seasons (from the snapshot's model params), when known. */
function halfLifeSeasons(view: SnapshotView): number | undefined {
  const hyper = (view.snapshot.model as { hyper?: { halfLife?: unknown } } | undefined)?.hyper;
  return finite(hyper?.halfLife) && hyper.halfLife > 0 ? hyper.halfLife : undefined;
}

/** Eligible current members with no CWL hits in the data (lineup candidates without a rating), when known. */
function eligibleWithoutHits(view: SnapshotView): number {
  const candidates = Array.isArray(view.current?.lineup?.candidates) ? view.current.lineup.candidates : [];
  return candidates.filter((c) => {
    const p = playerByTag(view, c.tag);
    return !isFormerMember(p) && (c.th ?? 0) >= view.eligibleMinTH && !((p?.rating?.n ?? 0) > 0);
  }).length;
}

function windowSeasons(view: SnapshotView): number {
  return view.snapshot.config?.thresholds?.windowSeasons ?? 3;
}

export function scopeLabel(scope: LeaderboardScope, view: SnapshotView): string {
  if (scope === 'season') return view.currentSeasonId ? `This season (${view.currentSeasonId})` : 'This season';
  if (scope === 'recent') return `Recent (last ${windowSeasons(view)} seasons)`;
  return 'All time';
}

/** The player's stat block for a scope. */
export function blockFor(p: SnapshotPlayer, scope: LeaderboardScope): StatBlock | undefined {
  const w = p.windows;
  if (!w) return undefined;
  return scope === 'season' ? w.current : scope === 'recent' ? w.recent : w.all;
}

/** Sort value (higher = better); undefined when the player has no attacks in the window. */
function metric(p: SnapshotPlayer, block: StatBlock | undefined, sort: LeaderboardSort): number | undefined {
  if (sort === 'rating') return Number.isFinite(p.rating?.xTriple) ? p.rating.xTriple : undefined;
  const att = attacksOf(block);
  if (!att || !block) return undefined;
  if (sort === 'triples') return block.tripleRate;
  if (sort === 'stars') return block.avgStars;
  return block.starsOverExpected / att;
}

export interface LeaderboardRow {
  player: SnapshotPlayer;
  block?: StatBlock;
  value?: number;
}

/** Ranked rows: the eligible current roster (scope season/recent) or everyone (scope all). */
export function rankPlayers(view: SnapshotView, scope: LeaderboardScope, sort: LeaderboardSort): LeaderboardRow[] {
  const pool = scope === 'all' ? view.players : eligibleRoster(view);
  const rows = pool.map((player) => {
    const block = blockFor(player, scope);
    return { player, block, value: metric(player, block, sort) };
  });
  const rating = (r: LeaderboardRow) => r.player.rating?.xTriple ?? -1;
  return rows.sort(
    (a, b) =>
      Number(b.value !== undefined) - Number(a.value !== undefined) ||
      (b.value ?? 0) - (a.value ?? 0) ||
      attacksOf(b.block) - attacksOf(a.block) ||
      rating(b) - rating(a) ||
      (a.player.name < b.player.name ? -1 : a.player.name > b.player.name ? 1 : 0),
  );
}

export function buildLeaderboard(view: SnapshotView, scope: LeaderboardScope, sort: LeaderboardSort, siteUrl: string, footerText: string): MessagePayload {
  const ranked = rankPlayers(view, scope, sort);
  const shown = ranked.slice(0, LEADERBOARD_SIZE);
  const label = scopeLabel(scope, view);
  const pool =
    scope === 'all'
      ? `players who have attacked for ${md(view.clanName)}`
      : `eligible (TH${view.eligibleMinTH}+) roster players with CWL hits`;

  if (!shown.length) {
    return {
      embeds: [
        {
          title: `Leaderboard — ${label}`,
          color: COLORS.neutral,
          description: `No ${pool} in the data yet.`,
          footer: { text: footerText },
        },
      ],
    };
  }

  const header = ['#', 'Player', 'Rtg', '3★%', '±★/a', 'Att'];
  const cells = shown.map((r, i) => {
    const att = attacksOf(r.block);
    return [
      i + 1,
      r.player.name,
      Number.isFinite(r.player.rating?.xTriple) ? pct(r.player.rating.xTriple) : NONE,
      att && r.block ? pct(r.block.tripleRate) : NONE,
      att && r.block ? signed(r.block.starsOverExpected / att, 2) : NONE,
      att,
    ];
  });
  const tableOpts: PhoneTableOptions = { flex: 1, align: ['right', 'left', 'right', 'right', 'right', 'right'], maxLength: Limits.embedDescription - 600 };
  // Former members keep their "(left)" marker when a long name is shortened to fit the phone width.
  const nameWidth = phoneFlexWidth(header, cells, tableOpts);
  shown.forEach((r, i) => {
    if (isFormerMember(r.player)) cells[i]![1] = fitWithSuffix(r.player.name, LEFT_MARKER, nameWidth);
  });
  const table = phoneTable(header, cells, tableOpts);
  const formerShown = shown.filter((r) => isFormerMember(r.player)).length;

  const window = scope === 'season' ? 'this season' : scope === 'recent' ? `the last ${windowSeasons(view)} seasons` : 'all time';
  const noHits = scope === 'all' ? 0 : eligibleWithoutHits(view);
  const lines = [
    `Top ${shown.length} of ${scope === 'all' ? 'the ' : ''}${ranked.length} ${pool}, by **${SORT_LABEL[sort]}**.` +
      (noHits ? ` ${noHits} more eligible ${noHits === 1 ? 'player has' : 'players have'} no CWL hits yet.` : ''),
    table,
  ];
  const tied = sort === 'rating' ? tiedLeaders(shown) : [];
  if (tied.length) {
    lines.push(
      `**#1–${tied.length} ≈ tied:** ${joinNames(tied.map((r) => md(r.player.name)))} are within the rating's uncertainty of each other — any of them for the hardest bases.`,
    );
  }
  const hot = shown
    .filter((r) => (r.player.streaks?.currentTriple ?? 0) >= HOT_STREAK)
    .sort((a, b) => (b.player.streaks?.currentTriple ?? 0) - (a.player.streaks?.currentTriple ?? 0))
    .slice(0, 5);
  if (hot.length) {
    lines.push(`🔥 **3★ streaks now:** ${hot.map((r, i) => `${memberName(r.player.name, r.player)} ${r.player.streaks.currentTriple}${i === 0 ? ' in a row' : ''}`).join(' · ')}`);
  }
  const halfLife = halfLifeSeasons(view);
  lines.push(
    `**Rtg** = career rating: 3★ odds vs a same-TH base at a mirror spot, adjusted for target difficulty, from all CWL hits` +
      `${halfLife ? ` (a hit ${halfLife} seasons ago counts half; after a TH upgrade it leans on career level)` : ''}. ` +
      `For current form see **±★/a**${hot.length ? ' and the 🔥 streaks' : ''}. ` +
      `**3★%**, **±★/a** (stars above or below an average attacker on the same bases, per attack) and **Att** cover ${window}.`,
  );
  if (scope === 'season' && sort === 'rating') {
    lines.push('Order = career rating, the same in every scope — `sort: Stars over expected` ranks this season’s form.');
  }
  if (sort !== 'rating' && shown.some((r) => attacksOf(r.block) > 0 && attacksOf(r.block) < 4)) {
    lines.push('Rates on a handful of attacks are noisy; Rtg accounts for that.');
  }
  if (formerShown) lines.push(`${LEFT_MARKER} = no longer in the clan.`);
  return {
    embeds: [
      {
        title: `Leaderboard — ${label}`,
        ...urlField(siteUrl),
        color: COLORS.brand,
        description: lines.join('\n'),
        footer: { text: footerText },
      },
    ],
  };
}

function parseChoice<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export const leaderboardHandler: CommandHandler = {
  fast: true,
  async run(ctx) {
    const view = await requireSnapshot(ctx);
    const scope = parseChoice(ctx.getString('scope'), LEADERBOARD_SCOPES, DEFAULT_LEADERBOARD_SCOPE);
    const sort = parseChoice(ctx.getString('sort'), LEADERBOARD_SORTS, DEFAULT_LEADERBOARD_SORT);
    return buildLeaderboard(view, scope, sort, ctx.siteUrl, footer(view, ctx).text);
  },
};
