/**
 * /cwl strategy — clan-wide targeting insights from past seasons (snapshot.strategy.recommendations) and the
 * roster's target-guidance tiers: Anchors (trusted on the hardest bases, i.e. the lowest 3★ odds for an average
 * attacker — send early), Flex, Support (lower-TH and bottom bases, listed weakest first: they take the lower-TH bases
 * first) and Unproven. Every percentage says what kind of base it is for.
 */
import { Limits, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, escapeMarkdown, fitLines, pct } from '../format';
import type { CommandContext, CommandHandler } from '../router';
import { footer, guidanceTiers, lowerTHLabel, md, requireSnapshot, tierMembers, type SnapshotView, type Tier, type TierEntry } from './common';

interface TierField {
  label: string;
  /** The tier's role, ending with what the odds are for ("3★ odds on a top-3 base:"). */
  how: (entries: TierEntry[], derived: boolean) => string;
  odds: (e: TierEntry, shared: boolean) => string;
}

/** Support odds: on a base one TH lower when known ("84%", or "84% on a TH17" when the THs differ), else same TH. */
function supportOdds(e: TierEntry, sharedLabel: boolean): string {
  if (e.pLowerTH === undefined) return pct(e.pSameTH);
  return sharedLabel ? pct(e.pLowerTH) : `${pct(e.pLowerTH)} on a TH${e.th - 1}`;
}

const TIER_FIELD: Record<Tier, TierField> = {
  anchor: {
    label: 'Anchors',
    how: (_, derived) =>
      `Trusted on the hardest bases (the lowest 3★ odds for an average attacker — 🔒 in /cwl plan): send them early. ${derived ? 'Rating (3★ odds vs a same-TH base):' : '3★ odds on a top-3 base:'}`,
    odds: (e) => pct(e.pTop3),
  },
  flex: {
    label: 'Flex',
    how: (_, derived) => `Solid on typical same-TH bases. ${derived ? 'Rating:' : '3★ odds on a mid-lineup base:'}`,
    odds: (e) => pct(e.pSameTH),
  },
  support: {
    label: 'Support',
    how: (entries) => {
      const known = entries.every((e) => e.pLowerTH !== undefined);
      const label = known ? lowerTHLabel(entries) : undefined;
      const odds = !known ? '3★ odds on a same-TH base' : label ? `3★ odds ${label}` : '3★ odds one TH lower';
      return `Best on easier bases — lower TH and the bottom of their lineup. Weakest first: they take the lower-TH bases first, so the stronger ones stay free for same-TH bases. ${odds}:`;
    },
    odds: (e, shared) => supportOdds(e, shared),
  },
  unproven: {
    label: 'Unproven',
    how: () => 'Too little CWL history to trust on a hard base yet. Estimated 3★ odds on a mid-lineup base:',
    odds: (e) => pct(e.pSameTH),
  },
};

export function buildStrategyMessage(view: SnapshotView, footerText: string): MessagePayload {
  const recs = Array.isArray(view.strategy.recommendations) ? view.strategy.recommendations : [];
  const guidance = guidanceTiers(view);
  const head: string[] = [];
  if (guidance.leagueAvg !== undefined) {
    head.push(`An average attacker 3★s an average same-TH base ${pct(guidance.leagueAvg)} of the time this season.`);
  }
  const recLines = recs.map((r) => `• ${escapeMarkdown(r)}`);

  const fields: EmbedField[] = [];
  for (const tier of ['anchor', 'flex', 'support', 'unproven'] as const) {
    const entries = tierMembers(guidance.entries, tier);
    if (!entries.length) continue;
    const { label, how, odds } = TIER_FIELD[tier];
    const shared = entries.every((e) => e.pLowerTH !== undefined) && lowerTHLabel(entries) !== undefined;
    const names = entries.map((e) => `${md(e.name)} ${odds(e, shared)}`).join(' · ');
    fields.push({ name: `${label} (${entries.length})`, value: fitLines([how(entries, guidance.derived), names], Limits.fieldValue) });
  }
  if (guidance.derived && fields.length) {
    fields.push({ name: 'About these tiers', value: 'Estimated from player ratings; detailed per-player guidance appears with the next data update.' });
  }

  // Recommendations get what's left of the description and of the 6000-character message total.
  const title = 'Targeting strategy';
  const headText = head.join('\n');
  const fieldsLength = fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
  const budget = Math.min(Limits.embedDescription, Limits.embedTotal - title.length - footerText.length - fieldsLength) - headText.length - 2;
  const description = recLines.length
    ? [headText, fitLines(recLines, budget)].filter(Boolean).join('\n\n')
    : [headText, 'No clan-wide insights in the data yet.'].filter(Boolean).join('\n');
  return {
    embeds: [
      {
        title,
        color: COLORS.info,
        description,
        fields,
        footer: { text: footerText },
      },
    ],
  };
}

export async function runStrategy(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  return buildStrategyMessage(view, footer(view, ctx).text);
}

export const strategyHandler: CommandHandler = {
  fast: true,
  run: runStrategy,
};
