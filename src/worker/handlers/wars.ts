/**
 * One war, whatever its source — live official-API data, the snapshot (summary + review), or a season detail
 * file — normalized to a {@link WarView} and rendered as a compact embed (score, clock, our attacks).
 */
import type { SeasonDetail, WarDetail, WarReview, WarSummary } from '../../core/analytics/types';
import { sidesFor } from '../../core/normalize';
import type { Tag, War, WarState } from '../../core/types';
import { Limits, type Embed, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, discordTimestamp, fitLines, formatDuration, phoneTable, warUrl } from '../format';
import { md, resultLabel, urlField } from './common';

export interface AttackLine {
  /** 1-based index among our attacks in this war. */
  seq: number;
  order: number;
  attackerTag?: Tag;
  attackerName: string;
  attackerRank: number;
  defenderName?: string;
  defenderRank: number;
  defenderTH: number;
  stars: number;
  destruction: number;
  newStars: number;
}

export interface WarView {
  season: string;
  round: number;
  state: WarState;
  warTag?: Tag;
  opponent: string;
  ourStars: number;
  theirStars: number;
  ourDestruction: number;
  theirDestruction: number;
  ourAttacksUsed: number;
  theirAttacksUsed: number;
  teamSize: number;
  startTime?: string;
  endTime?: string;
  result?: WarSummary['result'];
  /** Our attacks by order; undefined when unknown (not just empty). */
  attacks?: AttackLine[];
  /** Our members who haven't attacked yet (battle day). */
  pending?: { name: string; rank: number }[];
  /** Our members who never attacked (ended war). */
  missed?: { name: string; rank: number }[];
  source: 'live' | 'snapshot' | 'detail';
}

function outcome(ourStars: number, theirStars: number, ourD: number, theirD: number): 'win' | 'loss' | 'tie' {
  if (ourStars !== theirStars) return ourStars > theirStars ? 'win' : 'loss';
  if (Math.abs(ourD - theirD) > 1e-9) return ourD > theirD ? 'win' : 'loss';
  return 'tie';
}

/** From a normalized live War (official API). */
export function warViewFromLive(war: War, clanTag: Tag, seasonId: string): WarView | undefined {
  const sides = sidesFor(war, clanTag);
  if (!sides) return undefined;
  const { us, them } = sides;
  const enemy = new Map(them.members.map((m) => [m.tag, m]));
  const best = new Map<Tag, number>();
  const ours = us.members
    .flatMap((member) => member.attacks.map((attack) => ({ member, attack })))
    .sort((a, b) => a.attack.order - b.attack.order);
  const attacks: AttackLine[] = ours.map(({ member, attack }, i) => {
    const defender = enemy.get(attack.defenderTag);
    const prior = best.get(attack.defenderTag) ?? 0;
    best.set(attack.defenderTag, Math.max(prior, attack.stars));
    return {
      seq: i + 1,
      order: attack.order,
      attackerTag: member.tag,
      attackerName: member.name,
      attackerRank: member.rank,
      defenderName: defender?.name,
      defenderRank: defender?.rank ?? 0,
      defenderTH: defender?.th ?? 0,
      stars: attack.stars,
      destruction: attack.destruction,
      newStars: Math.max(0, attack.stars - prior),
    };
  });
  const apm = war.attacksPerMember || 1;
  const notDone = us.members.filter((m) => m.attacks.length < apm).map((m) => ({ name: m.name, rank: m.rank }));
  const ended = war.state === 'warEnded';
  return {
    season: seasonId,
    round: war.round,
    state: war.state,
    warTag: war.warTag,
    opponent: them.name,
    ourStars: us.stars,
    theirStars: them.stars,
    ourDestruction: us.destruction,
    theirDestruction: them.destruction,
    ourAttacksUsed: us.attacksUsed,
    theirAttacksUsed: them.attacksUsed,
    teamSize: war.teamSize || us.members.length,
    startTime: war.startTime,
    endTime: war.endTime,
    result:
      war.state === 'preparation'
        ? 'preparation'
        : ended
          ? outcome(us.stars, them.stars, us.destruction, them.destruction)
          : 'inProgress',
    attacks,
    ...(war.state === 'inWar' ? { pending: notDone } : {}),
    ...(ended ? { missed: notDone } : {}),
    source: 'live',
  };
}

/** From the snapshot's war summary, with our attacks from its review when available. */
export function warViewFromSnapshot(summary: WarSummary, review?: WarReview): WarView {
  const attacks = Array.isArray(review?.attacks)
    ? [...review.attacks]
        .sort((a, b) => a.order - b.order)
        .map(
          (a, i): AttackLine => ({
            seq: i + 1,
            order: a.order,
            attackerTag: a.attackerTag,
            attackerName: a.attackerName,
            attackerRank: a.attackerRank,
            defenderName: a.defenderName,
            defenderRank: a.defenderRank,
            defenderTH: a.defenderTH,
            stars: a.stars,
            destruction: a.destruction,
            newStars: a.newStars,
          }),
        )
    : undefined;
  return {
    ...summaryFields(summary),
    attacks,
    ...(summary.state === 'warEnded' && Array.isArray(review?.missed) ? { missed: review.missed.map((m) => ({ name: m.playerName, rank: m.rank })) } : {}),
    source: 'snapshot',
  };
}

/** From a season detail file's war (both lineups + every attack). */
export function warViewFromDetail(detail: WarDetail): WarView {
  const ours = [...(detail.attacks ?? [])].filter((a) => a.isOurs).sort((a, b) => a.order - b.order);
  const attacks = ours.map(
    (a, i): AttackLine => ({
      seq: i + 1,
      order: a.order,
      attackerTag: a.attackerTag,
      attackerName: a.attackerName,
      attackerRank: a.attackerRank,
      defenderName: a.defenderName,
      defenderRank: a.defenderRank,
      defenderTH: a.defenderTH,
      stars: a.stars,
      destruction: a.destruction,
      newStars: a.newStars,
    }),
  );
  const attacked = new Set(ours.map((a) => a.attackerTag));
  const notDone = (detail.lineups?.ours ?? []).filter((m) => !attacked.has(m.tag)).map((m) => ({ name: m.name, rank: m.rank }));
  return {
    ...summaryFields(detail),
    attacks,
    ...(detail.state === 'inWar' ? { pending: notDone } : {}),
    ...(detail.state === 'warEnded' ? { missed: notDone } : {}),
    source: 'detail',
  };
}

function summaryFields(s: WarSummary): Omit<WarView, 'source'> {
  return {
    season: s.season,
    round: s.round,
    state: s.state,
    warTag: s.warTag,
    opponent: s.opponent?.name ?? 'unknown opponent',
    ourStars: s.ourStars,
    theirStars: s.theirStars,
    ourDestruction: s.ourDestruction,
    theirDestruction: s.theirDestruction,
    ourAttacksUsed: s.ourAttacksUsed,
    theirAttacksUsed: s.theirAttacksUsed,
    teamSize: s.teamSize,
    startTime: s.startTime,
    endTime: s.endTime,
    result: s.result,
  };
}

/** Our war of `round` in a season detail file. */
export function detailWar(detail: unknown, round: number): WarDetail | undefined {
  const wars = (detail as Partial<SeasonDetail> | undefined)?.wars;
  return Array.isArray(wars) ? wars.find((w) => w && w.round === round) : undefined;
}

/** Rounds of our wars in a season detail file (ascending). */
export function detailRounds(detail: unknown): number[] {
  const wars = (detail as Partial<SeasonDetail> | undefined)?.wars;
  return Array.isArray(wars) ? wars.map((w) => w.round).filter((r) => Number.isFinite(r)).sort((a, b) => a - b) : [];
}

// ───────────────────────────── Rendering ─────────────────────────────

const pct1 = (x: number) => `${(Math.round(x * 10) / 10).toFixed(1)}%`;

function stateLine(w: WarView, now: Date): string {
  if (w.state === 'preparation') {
    return w.startTime ? `Preparation day — battle day starts ${discordTimestamp(w.startTime, 'R')}` : 'Preparation day';
  }
  if (w.state === 'inWar') {
    if (!w.endTime) return 'Battle day';
    const left = Date.parse(w.endTime) - now.getTime();
    return `Battle day — ends ${discordTimestamp(w.endTime, 'R')}${left > 0 ? ` (${formatDuration(left)} left)` : ''}`;
  }
  if (w.state === 'warEnded') return w.endTime ? `Ended ${discordTimestamp(w.endTime, 'R')}` : 'Ended';
  return '';
}

/** Monospace table of our attacks: "#  Player  Hit  TH ★ % +". */
export function attackTable(attacks: readonly AttackLine[], maxLength: number = Limits.fieldValue): string {
  return phoneTable(
    ['#', 'Player', 'Hit', 'TH', '★', '%', '+'],
    attacks.map((a) => [a.seq, a.attackerName, `${a.attackerRank}→${a.defenderRank}`, a.defenderTH || '?', a.stars, Math.round(a.destruction), a.newStars]),
    { flex: 1, align: ['right', 'left', 'right', 'right', 'right', 'right', 'right'], maxLength },
  );
}

function rankList(members: readonly { name: string; rank: number }[]): string {
  return [...members]
    .sort((a, b) => a.rank - b.rank)
    .map((m) => `#${m.rank} ${md(m.name)}`)
    .join(', ');
}

export interface RenderWarOptions {
  siteUrl: string;
  now: Date;
  footerText: string;
  /** Lines shown first (e.g. "Round 6 is live — live data isn't configured"). */
  notices?: string[];
  /** Season for the dashboard link (default: the war's season). */
  linkSeason?: string;
}

export function renderWar(w: WarView, opts: RenderWarOptions): MessagePayload {
  const label = resultLabel(w.result, w.ourStars, w.theirStars);
  const title = `R${w.round} vs ${w.opponent} — ${label}`;
  const description: string[] = [...(opts.notices ?? []).map((n) => `*${n}*`)];
  if (w.state !== 'preparation') {
    description.push(
      `**${w.ourStars}★** – ${w.theirStars}★ · destruction ${pct1(w.ourDestruction)} – ${pct1(w.theirDestruction)}`,
      `Attacks used: ${w.ourAttacksUsed}/${w.teamSize} – ${w.theirAttacksUsed}/${w.teamSize}`,
    );
  } else {
    description.push(`${w.teamSize}v${w.teamSize} vs **${md(w.opponent)}** — use \`/cwl plan round:${w.round}\` for target assignments.`);
  }
  const state = stateLine(w, opts.now);
  if (state) description.push(state);
  if (w.source === 'live') description.push('Live from the Clash of Clans API.');

  const fields: EmbedField[] = [];
  if (w.attacks && w.attacks.length) {
    fields.push({ name: `Our attacks (${w.attacks.length})`, value: attackTable(w.attacks) });
  } else if (w.attacks && w.state !== 'preparation') {
    fields.push({ name: 'Our attacks', value: 'No attacks yet.' });
  } else if (!w.attacks && w.state !== 'preparation') {
    fields.push({ name: 'Our attacks', value: 'Attack details are not available for this war right now — see the dashboard.' });
  }
  if (w.pending && w.pending.length) fields.push({ name: `Yet to attack (${w.pending.length})`, value: fitLines([rankList(w.pending)], Limits.fieldValue) });
  if (w.missed && w.missed.length) fields.push({ name: `Missed (${w.missed.length})`, value: fitLines([rankList(w.missed)], Limits.fieldValue) });

  const color = w.result === 'win' ? COLORS.good : w.result === 'loss' ? COLORS.bad : w.state === 'inWar' ? COLORS.warn : COLORS.info;
  const embed: Embed = {
    title,
    ...urlField(warUrl(opts.siteUrl, opts.linkSeason ?? w.season, w.round)),
    color,
    description: description.join('\n'),
    fields,
    footer: { text: opts.footerText },
  };
  return { embeds: [embed] };
}

/** Simple notice embed (no war to show). */
export function noticeEmbed(title: string, lines: string[], footerText: string, color: number = COLORS.neutral): MessagePayload {
  return { embeds: [{ title, color, description: lines.join('\n'), footer: { text: footerText } }] };
}
