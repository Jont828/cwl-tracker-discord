/**
 * /cwl review [round] [season] — hindsight review of one of our wars: actual stars vs the stars expected
 * from the targets chosen vs the best plan at war start (one base each), the review's insights (without the ones
 * that repeat the header's numbers or the "What the best plan had instead" field), and every hit worth talking about
 * (overreach, ≤1★, no new stars, late — "hit #13 of our 15" —, top hitter on an easy base, clutch).
 *
 * "What the best plan had instead": hits under 3★ whose target choice cost the TEAM at least {@link NOTABLE_REGRET}
 * expected stars (ReviewedAttack.regret is team-level: the best plan at that moment for everyone still to hit, one
 * base each, vs this hit + the best plan for the others) — "the best plan had them on #6 (and Ciribaski on #2), about
 * +0.3★ for the team", from ReviewedAttack.bestAlt / planOnTarget.
 *
 * Current season: snapshot.current.reviews. Other seasons: data/seasons/<id>.json from the dashboard.
 */
import type { ReviewedAttack, SeasonDetail, WarReview } from '../../core/analytics/types';
import { Limits, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, escapeMarkdown, fitLines, pct, signed, warUrl } from '../format';
import { UserError, type CommandContext, type CommandHandler } from '../router';
import { seasonDetailPath } from '../site-data';
import { footer, md, requireSnapshot, resolveSeason, resultLabel, roundStatus, urlField, type SnapshotView } from './common';
import { noticeEmbed } from './wars';
import { SEASON_DETAIL_TIMEOUT_MS } from './war';

type ReviewTag = ReviewedAttack['tags'][number];

/** Tags called out, in display order (cleanup alone is not worth a line). "late" gets the hit's position. */
const TAG_LABEL: Partial<Record<ReviewTag, string>> = {
  overreach: 'overreach',
  low_star: '≤1★',
  zero_value: 'no new stars',
  top_hitter_on_easy: 'top hitter on an easy base',
  late: 'late',
  clutch: 'clutch',
};
const TAG_ORDER = Object.keys(TAG_LABEL) as ReviewTag[];
/**
 * Team-level regret (expected stars) from which a hit is listed under "What the best plan had instead". Regret is
 * team-level, so it is small: its 99th percentile over 281 wars is ≈ 0.12★.
 */
export const NOTABLE_REGRET = 0.15;
/** Smallest team-level regret mentioned on a tagged hit's line. */
export const MENTION_REGRET = 0.05;
/** Field title of the hits whose target choice cost the team (the pipeline's insight starts the same way). */
export const BEST_PLAN_TITLE = 'What the best plan had instead';

const stars1 = (x: number) => `${x.toFixed(1)}★`;
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function reviewsFromDetail(detail: unknown): WarReview[] {
  const wars = (detail as Partial<SeasonDetail> | undefined)?.wars;
  return Array.isArray(wars) ? wars.map((w) => w?.review).filter((r): r is WarReview => !!r && Array.isArray(r.attacks)) : [];
}

/** "about +0.3★ for the team". */
function forTheTeam(regret: number): string {
  return `about +${regret.toFixed(1)}★ for the team`;
}

/**
 * Short form of what the best plan at that moment had instead, for a tagged hit's line: "best plan had them on #15
 * (about +0.3★ for the team)" — or, when the plan left this attacker without a base, "best plan had someone else on
 * #4 (…)". Undefined for a 3★ hit or a team-level regret under {@link MENTION_REGRET}.
 */
export function regretText(a: Pick<ReviewedAttack, 'regret' | 'bestAlt'> & Partial<Pick<ReviewedAttack, 'stars' | 'defenderRank'>>): string | undefined {
  if (!(finite(a.regret) && a.regret >= MENTION_REGRET) || a.stars === 3) return undefined;
  if (a.bestAlt) return `best plan had them on #${a.bestAlt.defenderRank} (${forTheTeam(a.regret)})`;
  return `best plan had someone else on ${finite(a.defenderRank) ? `#${a.defenderRank}` : 'that base'} (${forTheTeam(a.regret)})`;
}

/** "late (hit #13 of our 15)" — the hit's place in our attack order, out of our lineup when the war is over. */
function lateLabel(position: number | undefined, total: number | undefined): string {
  if (position === undefined) return 'late';
  return `late (hit #${position}${total !== undefined && total >= position ? ` of our ${total}` : ''})`;
}

function taggedLine(a: ReviewedAttack, opts: { position?: number; total?: number; showRegret: boolean }): string {
  const tags = TAG_ORDER.filter((t) => a.tags?.includes(t)).map((t) => (t === 'late' ? lateLabel(opts.position, opts.total) : TAG_LABEL[t]!));
  const regret = opts.showRegret ? regretText(a) : undefined;
  return `\`${a.attackerRank}→${a.defenderRank}\` **${md(a.attackerName)}** ${a.stars}★ ${Math.round(a.destruction)}% · ${tags.join(', ')}${regret ? ` · ${regret}` : ''}`;
}

/** A hit listed under "What the best plan had instead": under 3★, a plan alternative, team regret ≥ NOTABLE_REGRET. */
export function isNotableChoice(a: Pick<ReviewedAttack, 'stars' | 'regret' | 'bestAlt'>): boolean {
  return a.stars < 3 && finite(a.regret) && a.regret >= NOTABLE_REGRET && !!a.bestAlt;
}

/**
 * "**Ikkyo** (#4) took #2 for 1★ (55% 3★ odds); the best plan had them on #6 (and Ciribaski on #2), about +0.3★ for
 * the team" — the best plan at that moment (everyone still to hit, one base each). "(and … on #2)" only when the
 * review says who that plan had on the base they took (ReviewedAttack.planOnTarget, newer snapshots).
 */
export function betterTargetLine(a: ReviewedAttack): string | undefined {
  if (!a.bestAlt) return undefined;
  const prior = finite(a.priorStars) && a.priorStars > 0 ? a.priorStars : 0;
  const odds = prior >= 3 ? ' (already 3★)' : finite(a.pTriple) ? ` (${prior ? `already ${prior}★, ` : ''}${pct(a.pTriple)} 3★ odds)` : '';
  const other = a.planOnTarget?.attackerName ? ` (and ${md(a.planOnTarget.attackerName)} on #${a.defenderRank})` : '';
  return (
    `**${md(a.attackerName)}** (#${a.attackerRank}) took #${a.defenderRank} for ${a.stars}★${odds}; ` +
    `the best plan had them on #${a.bestAlt.defenderRank}${other}, ${forTheTeam(a.regret)}`
  );
}

/**
 * The pipeline's first insight restates the header ("Lost 38–42: 38★ vs 39.4★ expected from the targets chosen; the
 * best plan … projected 40.0★"): an insight quoting all three of the header's numbers is left out.
 */
export function repeatsHeader(insight: string, review: Pick<WarReview, 'ourStars' | 'expectedGivenChoices' | 'optimalExpected'>): boolean {
  const numbers = [`${review.ourStars}★`, stars1(review.expectedGivenChoices), stars1(review.optimalExpected)];
  return numbers.every((n) => insight.includes(n));
}

export function renderReview(review: WarReview, opts: { siteUrl: string; linkSeason: string; footerText: string }): MessagePayload {
  const attacks = Array.isArray(review.attacks) ? review.attacks : [];
  const label = resultLabel(review.result, review.ourStars, review.theirStars);
  const vsExpected = review.ourStars - review.expectedGivenChoices;
  const planGap = review.optimalExpected - review.expectedGivenChoices;
  const head: string[] = [
    `**${review.ourStars}★** actual · ${stars1(review.expectedGivenChoices)} expected from the targets chosen · ${stars1(review.optimalExpected)} from the best plan at war start (one base each)`,
    `Execution ${signed(vsExpected)}★ vs the odds of the hits taken; target choice cost ${Math.max(0, planGap).toFixed(1)}★ vs the best plan.`,
  ];
  if (review.state === 'inWar') head.push('*War in progress — reviewed up to the latest attack.*');
  const missed = Array.isArray(review.missed) ? review.missed : [];

  const fields: EmbedField[] = [];
  const ordered = [...attacks].sort((a, b) => a.order - b.order);
  const notable = [...attacks]
    .filter(isNotableChoice)
    .sort((a, b) => b.regret - a.regret)
    .slice(0, 5);
  const listed = new Set(notable);
  // Our hit number ("hit #13 of our 15"): one attack each in CWL, so a finished war's lineup = hits + misses.
  const total = review.state === 'warEnded' ? ordered.length + missed.length : undefined;
  const tagged = ordered.filter((a) => TAG_ORDER.some((t) => a.tags?.includes(t)));
  if (tagged.length) {
    const lines = tagged.map((a) => taggedLine(a, { position: ordered.indexOf(a) + 1, total, showRegret: !listed.has(a) }));
    fields.push({ name: `Hits worth a look (${tagged.length})`, value: fitLines(lines, Limits.fieldValue) });
  }
  const better = notable.map(betterTargetLine).filter((l): l is string => !!l);
  if (better.length) fields.push({ name: BEST_PLAN_TITLE, value: fitLines(better, Limits.fieldValue) });
  const insights = (Array.isArray(review.insights) ? review.insights : [])
    .filter((i) => typeof i === 'string' && !repeatsHeader(i, review) && !(better.length && i.startsWith(BEST_PLAN_TITLE)))
    .map((i) => `• ${escapeMarkdown(i)}`);
  if (missed.length) {
    fields.push({
      name: `Missed attacks (${missed.length})`,
      value: fitLines([missed.map((m) => `#${m.rank} ${md(m.playerName)}`).join(', ')], Limits.fieldValue),
    });
  }
  if (!tagged.length && !better.length && attacks.length) {
    fields.push({ name: 'Hits worth a look', value: 'None — every hit was a sensible target with no flags.' });
  }

  // Insights get what's left of the description and of the 6000-character message total.
  const title = `Review — R${review.round} vs ${review.opponent?.name ?? 'unknown'} — ${label}`;
  const headText = head.join('\n');
  const fieldsLength = fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  const budget =
    Math.min(Limits.embedDescription, Limits.embedTotal - Math.min(title.length, Limits.embedTitle) - opts.footerText.length - fieldsLength) - headText.length - 2;
  const description = insights.length && budget > 40 ? `${headText}\n\n${fitLines(insights, budget)}` : headText;
  const color = review.result === 'win' ? COLORS.good : review.result === 'loss' ? COLORS.bad : COLORS.warn;
  return {
    embeds: [
      {
        title,
        ...urlField(warUrl(opts.siteUrl, opts.linkSeason, review.round)),
        color,
        description,
        fields,
        footer: { text: opts.footerText },
      },
    ],
  };
}

/** The latest finished war's review (else the latest in-progress one). */
function defaultReview(reviews: WarReview[]): WarReview | undefined {
  const byRound = [...reviews].sort((a, b) => b.round - a.round);
  return byRound.find((r) => r.state === 'warEnded') ?? byRound[0];
}

async function seasonReviews(ctx: CommandContext, seasonId: string): Promise<WarReview[] | undefined> {
  const detail = await ctx.loadSiteJson(seasonDetailPath(seasonId), { timeoutMs: SEASON_DETAIL_TIMEOUT_MS });
  return detail ? reviewsFromDetail(detail) : undefined;
}

function pick(view: SnapshotView, reviews: WarReview[], round: number | undefined, seasonId: string, current: boolean): WarReview {
  if (round === undefined) {
    const latest = defaultReview(reviews);
    if (!latest) throw new UserError(`No reviewed wars for ${seasonId} yet — reviews appear once a war is stored.`);
    return latest;
  }
  const found = reviews.find((r) => r.round === round);
  if (found) return found;
  if (current) {
    const status = roundStatus(view);
    if (round === status.liveRound) throw new UserError(`Round ${round} is still on battle day — the review appears once its attacks are in the data. Try \`/cwl war\` for the live score.`);
    if (round === status.prepRound) throw new UserError(`Round ${round} is in preparation — nothing to review yet. Try \`/cwl plan round:${round}\`.`);
  }
  const rounds = reviews.map((r) => r.round).sort((a, b) => a - b);
  throw new UserError(`No review for round ${round} of ${seasonId}${rounds.length ? ` (reviewed rounds: ${rounds.join(', ')})` : ''}.`);
}

export async function runReview(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const round = ctx.getInteger('round');
  const seasonInput = ctx.getString('season');
  const seasonId = seasonInput ? resolveSeason(view, seasonInput).id : view.currentSeasonId;
  if (!seasonId) return noticeEmbed('Review', ['No seasons in the data yet.'], footer(view, ctx).text);
  const isCurrent = seasonId === view.current?.season;

  let reviews = isCurrent && Array.isArray(view.current?.reviews) ? view.current.reviews : [];
  if (!reviews.length) {
    const loaded = await seasonReviews(ctx, seasonId);
    if (!loaded) throw new UserError(`Couldn't load the ${seasonId} reviews from the dashboard right now. Please try again in a minute.`);
    reviews = loaded;
  }
  const review = pick(view, reviews, round, seasonId, isCurrent);
  return renderReview(review, { siteUrl: ctx.siteUrl, linkSeason: seasonId, footerText: footer(view, ctx).text });
}

export const reviewHandler: CommandHandler = {
  fast: true,
  run: runReview,
};
