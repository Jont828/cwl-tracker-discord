/**
 * /cwl lineup [mode] — recommended lineup for the next lineup decision, who sits, and why.
 *
 * The recommendation itself is snapshot.current.lineup, computed by planner/lineup.ts in the data pipeline
 * (mode "auto": strongest when promotion/demotion is realistically at stake, else balanced). When the user
 * asks for another mode, the snapshot's candidates are RE-RANKED HERE with the rules of planner/lineup.ts —
 * keep the two in sync:
 *   strongest  strength, highest first
 *   rotation   fewest wars this season first, then strength (reserves included)
 *   balanced   priority 1: at least a war behind the fair share and short of 8★ (full medals); priority 2:
 *              below the fair share and short of 8★ (more behind first, then fewer stars); then strength.
 *              Once 2 of our rounds are known, eligible players with no war this season (and not in the
 *              lineup set in-game) are reserves: no priority, and not counted in the fair share
 *              (known rounds × size / active players).
 * strength ("cautious rating") is the candidate's own value when the snapshot has it; otherwise it is recomputed the
 * way planner/lineup.ts does: the rating at the cautious (low) end of its ~80% interval, minus 0.08 per missed attack
 * this season, 0.03 per earlier missed attack (last 3 seasons) and 0.015 per low-star hit.
 *
 * Strength reasons (picked for strength, or benched below the cut) show the same two numbers for everyone —
 * "rating 65% (cautious 53%)": the headline rating, as in /cwl leaderboard and /cwl player, and the cautious rating
 * the selection ranks by — also on the pipeline's own pick, whose strength reasons are re-worded from the
 * candidate's numbers so both views read alike.
 *
 * Every name in the text is markdown-escaped (the pipeline's `why` included): player names like "**God’s Son**" or
 * "|| HEYECAN ||" must not turn into bold text or spoilers.
 *
 * Players who left the clan (PlayerSummary.inClan === false) are marked "(left)"; a re-rank never picks them
 * (they go to the bench and don't count toward the fair share).
 */
import type { LineupCandidate, LineupRecommendation, SnapshotPlayer } from '../../core/analytics/types';
import { LINEUP_MODES, type LineupMode } from '../commands';
import { Limits, truncate, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, escapeMarkdown, pct } from '../format';
import type { CommandContext, CommandHandler } from '../router';
import {
  fitFields,
  footer,
  isFormerMember,
  linesToFields,
  md,
  memberName,
  playerByTag,
  requireSnapshot,
  roundStatus,
  type SnapshotView,
} from './common';
import { noticeEmbed } from './wars';

type ConcreteMode = LineupRecommendation['mode'];

/** Mirrors planner/lineup.ts. */
const CWL_ROUNDS = 7;
const FULL_MEDAL_STARS = 8;
const RESERVE_AFTER_ROUNDS = 2;
const PENALTY = { missedThisSeason: 0.08, missedEarlier: 0.03, lowStar: 0.015 } as const;
const LOW_STAR_MENTION = 2;
const TALK_TO: Record<string, string> = {
  chronic_overreach: 'chronic overreach',
  overreach_fail: 'failed overreach',
  repeat_low_star: 'repeat low stars',
  underperforming: 'below expectation',
  wasted_top_hitter: 'top hitter on easy bases',
  late_top_hitter: 'hits late',
  zero_value_hit: 'zero-value hits',
};

const clampP = (p: number) => Math.min(1 - 1e-6, Math.max(1e-6, p));
const logit = (p: number) => Math.log(clampP(p) / (1 - clampP(p)));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const joinNames = (names: string[]) => (names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Selection strength (see the file comment). */
export function candidateStrength(c: LineupCandidate, player?: SnapshotPlayer): number {
  if (typeof c.strength === 'number' && Number.isFinite(c.strength)) return c.strength;
  const low = player?.rating?.xTripleLow;
  const shift = typeof low === 'number' && Number.isFinite(low) ? Math.max(0, logit(c.xTriple) - logit(low)) : 0;
  const missedRecent = Math.max(c.missedThisSeason, player?.windows?.recent?.missed ?? 0);
  const penalty =
    PENALTY.missedThisSeason * c.missedThisSeason +
    PENALTY.missedEarlier * (missedRecent - c.missedThisSeason) +
    PENALTY.lowStar * c.lowStarsRecent;
  return clamp01(sigmoid(logit(c.xTripleTop) - shift) - penalty);
}

export interface RankedCandidate {
  candidate: LineupCandidate;
  strength: number;
  selected: boolean;
  reason: string;
}

export interface RankedLineup {
  mode: ConcreteMode;
  /** Explanation, markdown-safe (names escaped). */
  why: string;
  playing: RankedCandidate[];
  bench: RankedCandidate[];
  /** True when re-ranked here (mode differs from the snapshot's). */
  reranked: boolean;
}

/** Our rounds before the target round that the data knows (distinct rounds of our stored wars). */
function knownRounds(view: SnapshotView, round: number): number {
  const wars = view.current?.wars;
  if (!Array.isArray(wars) || !wars.length) return Math.max(0, Math.min(CWL_ROUNDS, round - 1));
  return new Set(wars.filter((w) => w.round < round).map((w) => w.round)).size;
}

/** Re-rank the snapshot's candidates for `mode` (same rules as planner/lineup.ts). */
export function rerankLineup(rec: LineupRecommendation, mode: ConcreteMode, view: SnapshotView): RankedLineup {
  const size = Math.max(1, rec.size || 15);
  const roundsPlayed = knownRounds(view, rec.round);
  const reservesApply = roundsPlayed >= RESERVE_AFTER_ROUNDS;
  const talkTo = new Map<string, string[]>();
  for (const f of view.flags) {
    const label = f.severity === 'high' ? TALK_TO[f.kind] : undefined;
    if (!label) continue;
    const list = talkTo.get(f.playerTag) ?? [];
    if (!list.includes(label)) list.push(label);
    talkTo.set(f.playerTag, list);
  }

  const everyone = rec.candidates.map((candidate) => {
    const player = playerByTag(view, candidate.tag);
    const stars = candidate.starsThisSeason ?? player?.starsThisSeason;
    return {
      candidate,
      player,
      stars,
      strength: candidateStrength(candidate, player),
      active: !reservesApply || candidate.warsThisSeason > 0 || candidate.inCurrentLineup === true,
    };
  });
  // Players who left the clan can't be fielded: they sit out of the selection and the fair-share maths.
  const gone = everyone.filter((x) => isFormerMember(x.player));
  const base = everyone.filter((x) => !isFormerMember(x.player));
  const activeCount = base.filter((x) => x.active).length || base.length;
  const fairToDate = activeCount ? (roundsPlayed * size) / activeCount : 0;
  const fairPerSeason = activeCount ? (CWL_ROUNDS * size) / activeCount : 0;
  const items = base.map((x) => {
    const deficit = x.active ? fairToDate - x.candidate.warsThisSeason : 0;
    const short = (x.stars ?? 0) < FULL_MEDAL_STARS;
    const priority: 0 | 1 | 2 = x.active && short && deficit >= 1 ? 1 : x.active && short && deficit > 1e-9 ? 2 : 0;
    return { ...x, deficit, priority, pickedFor: undefined as undefined | 'behind' | 'medals' | 'rotation' | 'strength' };
  });
  type Item = (typeof items)[number];
  const byStrength = (a: Item, b: Item) =>
    b.strength - a.strength || b.candidate.xTripleTop - a.candidate.xTripleTop || (a.candidate.tag < b.candidate.tag ? -1 : 1);
  const strengthRank = new Map([...items].sort(byStrength).map((x, i) => [x.candidate.tag, i]));

  let picked: Item[];
  if (mode === 'strongest') {
    picked = [...items].sort(byStrength).slice(0, size);
    for (const x of picked) x.pickedFor = 'strength';
  } else if (mode === 'rotation') {
    picked = [...items].sort((a, b) => a.candidate.warsThisSeason - b.candidate.warsThisSeason || byStrength(a, b)).slice(0, size);
    for (const x of picked) x.pickedFor = x.candidate.warsThisSeason < fairToDate ? 'rotation' : 'strength';
  } else {
    const priority = items
      .filter((x) => x.priority > 0)
      .sort((a, b) => a.priority - b.priority || b.deficit - a.deficit || (a.stars ?? 0) - (b.stars ?? 0) || byStrength(a, b))
      .slice(0, size);
    for (const x of priority) x.pickedFor = x.priority === 1 ? 'behind' : 'medals';
    const rest = items.filter((x) => !priority.includes(x)).sort(byStrength).slice(0, size - priority.length);
    for (const x of rest) x.pickedFor = 'strength';
    picked = [...priority, ...rest];
  }
  const selected = new Set(picked);

  const reason = (x: Item): string => {
    const c = x.candidate;
    const wars = `${c.warsThisSeason} of ${roundsPlayed} wars`;
    const starsText = x.stars !== undefined ? `, ${x.stars}★` : '';
    const parts: string[] = [];
    if (selected.has(x)) {
      if (x.pickedFor === 'behind') parts.push(`Behind on rotation: ${wars}${starsText}`);
      else if (x.pickedFor === 'medals') parts.push(`Short of full medals: ${x.stars ?? 0}★ of ${FULL_MEDAL_STARS} after ${wars}`);
      else if (x.pickedFor === 'rotation') parts.push(`Rotation: ${wars} so far`);
      else if ((strengthRank.get(c.tag) ?? 99) < 3) parts.push(`Top-3 hitter: ${ratingText(c, x.strength)}`);
      else parts.push(`Strong pick: ${ratingText(c, x.strength)}`);
    } else if (!x.active) {
      parts.push('Reserve: no war this season');
    } else if (mode !== 'strongest' && roundsPlayed > 0 && c.warsThisSeason > fairToDate) {
      const medals = x.stars !== undefined && x.stars >= FULL_MEDAL_STARS ? `, ${x.stars}★ (full medals)` : '';
      parts.push(`Sits this round: already ${wars}${medals}`);
    } else {
      parts.push(benchText(c, x.strength));
    }
    if (c.confidence === 'low') parts.push(`little CWL history (${plural(x.player?.rating?.n ?? 0, 'attack')})`);
    if (c.missedThisSeason > 0) parts.push(`missed ${plural(c.missedThisSeason, 'attack')} this season`);
    if (c.lowStarsRecent >= LOW_STAR_MENTION) parts.push(`${plural(c.lowStarsRecent, 'low-star hit')} in last 3 seasons`);
    const labels = talkTo.get(c.tag);
    if (labels?.length) parts.push(`talk to: ${labels.join(', ')}`);
    return parts.join('; ');
  };

  const eligible = items.length;
  const min = view.eligibleMinTH;
  const neverAttacked = (x: Item) => !((x.player?.rating?.n ?? 0) > 0);
  const withHits = items.filter((x) => !neverAttacked(x)).length;
  const eligibleText = `${eligible} eligible (TH${min}+${withHits < eligible ? `, ${withHits} of them with CWL hits` : ''})`;
  const parts: string[] = [];
  if (eligible <= size) parts.push(`Only ${eligible} eligible players (TH${min}+) for ${size} spots — everyone plays.`);
  else if (mode === 'strongest') {
    parts.push(`Fielding the strongest ${size} of ${eligibleText} by ${STRENGTH_TEXT}.`);
  } else if (mode === 'rotation') {
    parts.push(`Rotation: the ${size} players with the fewest wars this season play (${roundsPlayed} played so far); ties go to the stronger hitter.`);
  } else {
    const share = `fair share ${fairPerSeason.toFixed(1)} wars per season, ${fairToDate.toFixed(1)} by now`;
    const behind = picked.filter((x) => x.pickedFor === 'behind').length;
    const medals = picked.filter((x) => x.pickedFor === 'medals').length;
    const groups = [
      behind ? `${plural(behind, 'player')} a war behind` : '',
      medals ? `${plural(medals, 'player')} below fair share and short of ${FULL_MEDAL_STARS}★ (full medals)` : '',
    ].filter(Boolean);
    const n = behind + medals;
    parts.push(
      n >= size
        ? `Balanced: ${joinNames(groups)} fill every spot (${share}).`
        : n > 0
          ? `Balanced: ${joinNames(groups)} get priority (${share}); the other ${size - n} spots go by strength.`
          : `Balanced: nobody is behind on wars and short of full medals (${share}), so all ${size} spots go by strength.`,
    );
  }
  const reserves = items.filter((x) => !x.active).length;
  if (reserves > 0 && mode === 'balanced') {
    parts.push(`${plural(reserves, 'eligible player')} with no war this season ${reserves === 1 ? 'counts' : 'count'} as reserves (no rotation priority).`);
  } else if (mode === 'rotation' && roundsPlayed > 0) {
    // Rotation counts everyone (reserves included): say who that puts first, and how many have never hit in CWL.
    const noWar = items.filter((x) => x.candidate.warsThisSeason === 0);
    const fresh = noWar.filter(neverAttacked).length;
    if (noWar.length) {
      parts.push(
        `Rotation counts everyone: ${plural(noWar.length, 'player')} with no war yet ${noWar.length === 1 ? 'gets' : 'get'} the first spots` +
          `${fresh ? ` (${fresh} ${fresh === 1 ? 'has' : 'have'} never attacked in CWL)` : ''}.`,
      );
    }
  }
  if (gone.length) parts.push(`${joinNames(gone.map((x) => md(x.candidate.name)))} left the clan and can't be picked.`);
  if (everyone.some((x) => x.candidate.inCurrentLineup !== undefined)) {
    const swapIn = picked.filter((x) => x.candidate.inCurrentLineup === false).map((x) => md(x.candidate.name));
    const swapOut = [...items.filter((x) => !selected.has(x)), ...gone].filter((x) => x.candidate.inCurrentLineup === true).map((x) => md(x.candidate.name));
    const swaps = [swapIn.length ? `in ${joinNames(swapIn)}` : '', swapOut.length ? `out ${joinNames(swapOut)}` : ''].filter(Boolean).join('; ');
    parts.push(swaps ? `Vs the lineup set now: ${swaps}.` : 'The lineup set now already matches.');
  }

  const toRanked = (x: Item): RankedCandidate => ({ candidate: x.candidate, strength: x.strength, selected: selected.has(x), reason: reason(x) });
  const leftClan = (x: (typeof gone)[number]): RankedCandidate => ({ candidate: x.candidate, strength: x.strength, selected: false, reason: "Left the clan, can't be fielded" });
  return {
    mode,
    why: parts.join(' '),
    playing: picked.map(toRanked),
    bench: [...items.filter((x) => !selected.has(x)).sort(byStrength).map(toRanked), ...gone.map(leftClan)],
    reranked: true,
  };
}

/** How the cautious rating is described (the strongest mode's sentence). */
const STRENGTH_TEXT = 'cautious rating: the low end of each rating’s ~80% range, minus misses and low-star hits';

/**
 * "rating 84% (cautious 76%)": the headline rating (same number as /cwl leaderboard and /cwl player) and the cautious
 * rating the selection ranks by — which is why a wider-range 80% can rank below a steady 79%.
 */
function ratingText(c: LineupCandidate, strength: number): string {
  return `rating ${pct(c.xTriple)} (cautious ${pct(strength)})`;
}

/** "Bench: rating 65% (cautious 53%), below the cut". */
function benchText(c: LineupCandidate, strength: number): string {
  return `Bench: ${ratingText(c, strength)}, below the cut`;
}

/**
 * The pipeline's reason for a candidate, worded like a re-rank's: its strength reasons ("Top-3 hitter: 84% vs top
 * bases", "Bench: strength 53%, below the cut") are re-built from the candidate's numbers; everything else is kept.
 * Markdown-escaped.
 */
export function displayReason(c: LineupCandidate, strength: number): string {
  const [head = '', ...rest] = String(c.reason ?? '').split('; ');
  const tail = rest.length ? `; ${rest.join('; ')}` : '';
  const pick = /^(Top-3 hitter|Strong pick):/.exec(head);
  const shown = pick ? `${pick[1]}: ${ratingText(c, strength)}${tail}` : /^Bench:/.test(head) ? `${benchText(c, strength)}${tail}` : String(c.reason ?? '');
  return escapeMarkdown(shown);
}

/** The pipeline's explanation, markdown-escaped (core already words it in plain language). */
function displayWhy(why: string): string {
  return escapeMarkdown(String(why ?? ''));
}

/** The snapshot's own recommendation, as-is (texts escaped, strength reasons worded like a re-rank's). */
function asIs(rec: LineupRecommendation, view: SnapshotView): RankedLineup {
  const ranked = rec.candidates.map((c) => {
    const strength = candidateStrength(c, playerByTag(view, c.tag));
    return { candidate: c, strength, selected: c.selected, reason: displayReason(c, strength) };
  });
  return { mode: rec.mode, why: displayWhy(rec.why), playing: ranked.filter((r) => r.selected), bench: ranked.filter((r) => !r.selected), reranked: false };
}

export function buildLineupMessage(view: SnapshotView, rec: LineupRecommendation, requested: LineupMode, footerText: string): MessagePayload {
  const ranked = requested === 'auto' || requested === rec.mode ? asIs(rec, view) : rerankLineup(rec, requested, view);
  const status = roundStatus(view);
  const lines: string[] = [];
  if (status.liveRound !== undefined && rec.round <= status.liveRound && rec.roundStatus !== 'preparation') {
    lines.push(`*Round ${rec.round} is already on battle day, so its lineup is locked — use this for the next war you can still set.*`);
  } else if (ranked.reranked && rec.roundStatus === 'preparation') {
    lines.push(`Round ${rec.round} is in preparation — the lineup can change until battle day starts.`);
  }
  lines.push(ranked.why);
  // The pipeline's own pick may predate a departure: say so (a re-rank never picks former members).
  const goneButPicked = ranked.playing.filter((r) => isFormerMember(playerByTag(view, r.candidate.tag))).map((r) => md(r.candidate.name));
  if (goneButPicked.length) lines.push(`**${joinNames(goneButPicked)}** left the clan — field the strongest player on the bench instead.`);
  if (ranked.reranked) lines.push('', `*Re-ranked for ${ranked.mode}. The recommended mode right now is ${rec.mode} — \`/cwl lineup\` without a mode shows it and why.*`);

  const line = (r: RankedCandidate, i?: number) =>
    `${i !== undefined ? `${i + 1}.` : '•'} **${memberName(r.candidate.name, playerByTag(view, r.candidate.tag))}** — ${r.reason}`;
  const description = truncate(lines.join('\n'), Limits.embedDescription);
  const title = `Lineup — Round ${rec.round} (${ranked.mode})`;
  const fields: EmbedField[] = fitFields(
    [
      ...linesToFields(`Playing (${ranked.playing.length})`, ranked.playing.map((r, i) => line(r, i)), 2),
      ...linesToFields(`Bench (${ranked.bench.length})`, ranked.bench.map((r) => line(r)), 2),
    ],
    Limits.embedTotal - title.length - description.length - footerText.length - 20,
  );
  return {
    embeds: [
      {
        title,
        color: COLORS.brand,
        description,
        fields,
        footer: { text: footerText },
      },
    ],
  };
}

export async function runLineup(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const raw = ctx.getString('mode');
  const requested: LineupMode = raw && (LINEUP_MODES as readonly string[]).includes(raw) ? (raw as LineupMode) : 'auto';
  const rec = view.current?.lineup;
  if (!rec || !Array.isArray(rec.candidates) || !rec.candidates.length) {
    const why = view.current?.state === 'ended' ? 'the season is over' : view.current ? 'no round is left to set' : 'no CWL season is in progress';
    return noticeEmbed('Lineup', [`No lineup recommendation right now — ${why}.`, 'It appears once the next round can be planned.'], footer(view, ctx).text);
  }
  return buildLineupMessage(view, rec, requested, footer(view, ctx).text);
}

export const lineupHandler: CommandHandler = {
  fast: true,
  run: runLineup,
};
