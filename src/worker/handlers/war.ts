/**
 * /cwl war [round] [season] — score, clock and every one of our hits for a war.
 *
 * Default: the war on battle day. With COC_API_TOKEN the in-progress (or preparation) round comes live from
 * the official API; without it the reply says which rounds are in progress — with the opponent when the
 * snapshot knows it ("Round 6 vs Asya Hunları (live) · Round 7 vs Dutch Loyality (prep)") — and shows the
 * latest stored war. Past seasons are read from the dashboard's data/seasons/<id>.json.
 */
import type { WarSummary } from '../../core/analytics/types';
import type { MessagePayload } from '../discord';
import { COLORS } from '../format';
import { UserError, type CommandContext, type CommandHandler } from '../router';
import { seasonDetailPath } from '../site-data';
import {
  footer,
  liveNotice,
  loadLive,
  opponentForRound,
  requireSnapshot,
  resolveSeason,
  roundLabel,
  roundStatus,
  unplacedOpponentNames,
  type LiveState,
  type RoundStatus,
  type SnapshotView,
} from './common';
import { detailRounds, detailWar, noticeEmbed, renderWar, warViewFromDetail, warViewFromLive, warViewFromSnapshot, type WarView } from './wars';

/** Timeout for a season detail file (past seasons / missing review data). */
export const SEASON_DETAIL_TIMEOUT_MS = 2_500;

function storedWars(view: SnapshotView): WarSummary[] {
  return Array.isArray(view.current?.wars) ? view.current.wars : [];
}

function storedWar(view: SnapshotView, round: number): WarSummary | undefined {
  return storedWars(view).find((w) => w.round === round);
}

/** A stored war of the current season as a WarView (our attacks from the review, else the season file). */
async function snapshotWarView(ctx: CommandContext, view: SnapshotView, summary: WarSummary): Promise<WarView> {
  const review = (view.current?.reviews ?? []).find((r) => r.warTag === summary.warTag || r.round === summary.round);
  if (review || summary.state === 'preparation') return warViewFromSnapshot(summary, review);
  const detail = detailWar(await ctx.loadSiteJson(seasonDetailPath(summary.season), { timeoutMs: SEASON_DETAIL_TIMEOUT_MS }), summary.round);
  return detail ? warViewFromDetail(detail) : warViewFromSnapshot(summary);
}

function latestStored(view: SnapshotView): WarSummary | undefined {
  const wars = storedWars(view);
  const ended = wars.filter((w) => w.state === 'warEnded');
  return (ended.length ? ended : wars).reduce<WarSummary | undefined>((best, w) => (!best || w.round > best.round ? w : best), undefined);
}

/** Notices for an in-progress war taken from the snapshot (the pipeline had live data when it ran). */
function snapshotCopyNotices(summary: WarSummary, live: LiveState): string[] {
  const what = summary.state === 'preparation' ? 'Preparation-day lineups' : 'Battle-day score';
  return [
    `${what} as of the last data update.`,
    ...(live.configured && !live.available ? ["Live data couldn't be loaded right now."] : []),
  ];
}

/**
 * "Round 6 vs Asya Hunları (live) · Round 7 vs Dutch Loyality (prep) — live data isn't configured (see /cwl help)."
 * When the data doesn't know who we play in those rounds: "… Still to play: Asya Hunları and Dutch Loyality."
 */
function roundNotice(view: SnapshotView, status: RoundStatus, live: LiveState): string | undefined {
  const notice = liveNotice(live, status, view);
  if (!notice) return undefined;
  const inProgress = [status.liveRound, status.prepRound].filter((r): r is number => r !== undefined);
  const unplaced = inProgress.some((r) => !opponentForRound(view, r)) ? unplacedOpponentNames(view) : undefined;
  return unplaced ? `${notice} Still to play: ${unplaced}.` : notice;
}

async function pastSeasonWar(ctx: CommandContext, view: SnapshotView, seasonId: string, round: number | undefined): Promise<MessagePayload> {
  const detail = await ctx.loadSiteJson(seasonDetailPath(seasonId), { timeoutMs: SEASON_DETAIL_TIMEOUT_MS });
  const rounds = detailRounds(detail);
  const foot = footer(view, ctx).text;
  if (!detail) throw new UserError(`Couldn't load season ${seasonId} from the dashboard right now. Please try again in a minute.`);
  if (!rounds.length) return noticeEmbed(`Season ${seasonId}`, ['No wars of ours are stored for this season.'], foot);
  const r = round ?? rounds.at(-1)!;
  const war = detailWar(detail, r);
  if (!war) throw new UserError(`No stored war for round ${r} of ${seasonId} (stored rounds: ${rounds.join(', ')}).`);
  return renderWar(warViewFromDetail(war), { siteUrl: ctx.siteUrl, now: ctx.now(), footerText: foot });
}

export async function runWar(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const round = ctx.getInteger('round');
  if (round !== undefined && (round < 1 || round > 7)) throw new UserError('Rounds go from 1 to 7.');
  const seasonInput = ctx.getString('season');
  if (seasonInput) {
    const season = resolveSeason(view, seasonInput);
    if (season.id !== view.currentSeasonId) return pastSeasonWar(ctx, view, season.id, round);
  }
  const status = roundStatus(view);
  const now = ctx.now();

  // A finished stored war needs nothing live.
  const stored = round !== undefined ? storedWar(view, round) : undefined;
  if (stored && stored.state === 'warEnded') {
    return renderWar(await snapshotWarView(ctx, view, stored), { siteUrl: ctx.siteUrl, now, footerText: footer(view, ctx).text });
  }

  const live = await loadLive(ctx, view);
  if (live.available) {
    const war =
      round !== undefined
        ? live.wars.find((w) => w.round === round)
        : (live.wars.find((w) => w.state === 'inWar') ?? live.wars.find((w) => w.state === 'preparation') ?? live.wars.at(-1));
    const wv = war ? warViewFromLive(war, view.clanTag, live.seasonId ?? war.season) : undefined;
    if (wv) return renderWar(wv, { siteUrl: ctx.siteUrl, now, footerText: footer(view, ctx, { live: true, liveAgeMs: live.ageMs }).text });
  }

  const notice = roundNotice(view, status, live);
  if (round === undefined) {
    // The snapshot may carry the battle-day war itself (when the data pipeline had live data).
    const battle = view.current?.battleWar;
    if (battle) {
      return renderWar(await snapshotWarView(ctx, view, battle), {
        siteUrl: ctx.siteUrl,
        now,
        footerText: footer(view, ctx).text,
        notices: snapshotCopyNotices(battle, live),
      });
    }
    const latest = latestStored(view);
    if (!latest) {
      return noticeEmbed('No war to show', [...(notice ? [notice] : []), 'No wars of ours are stored for the current season yet.'], footer(view, ctx).text);
    }
    const notices = notice ? [notice, `Showing round ${latest.round}, the latest stored war.`] : [];
    return renderWar(await snapshotWarView(ctx, view, latest), { siteUrl: ctx.siteUrl, now, footerText: footer(view, ctx).text, notices });
  }

  if (stored) {
    return renderWar(await snapshotWarView(ctx, view, stored), {
      siteUrl: ctx.siteUrl,
      now,
      footerText: footer(view, ctx).text,
      notices: snapshotCopyNotices(stored, live),
    });
  }
  if (round === status.liveRound || round === status.prepRound) {
    const opponent = opponentForRound(view, round);
    const remaining = opponent ? undefined : unplacedOpponentNames(view);
    const what = round === status.liveRound ? 'on battle day' : 'in preparation';
    const lines = [
      `${roundLabel(view, round, {}, { bold: true })} is ${what}, and it isn't stored yet (stored wars appear about an hour after they end).`,
      ...(remaining ? [`Still to play: ${remaining}.`] : []),
      live.configured
        ? "Live data couldn't be loaded right now — please try again in a minute."
        : 'Live battle-day data needs a Clash of Clans API key on the bot — see `/cwl help`.',
    ];
    return noticeEmbed(roundLabel(view, round, status, { plain: true }), lines, footer(view, ctx).text, COLORS.warn);
  }
  const last = status.lastEndedRound ?? 0;
  if (round > last) {
    return noticeEmbed(`Round ${round}`, [`Round ${round} hasn't been played yet${last ? ` (latest stored: round ${last})` : ''}.`], footer(view, ctx).text);
  }
  throw new UserError(`Round ${round} isn't stored for ${view.currentSeasonId ?? 'the current season'}.`);
}

export const warHandler: CommandHandler = {
  fast: true,
  run: runWar,
};
