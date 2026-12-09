/**
 * /cwl flags [scope] [player] — who to talk to first, who to watch, notes and shoutouts. A flag is a prompt for a
 * conversation, not a verdict: the reply says so.
 *
 * Sections by severity: "Talk to first" (high), "Watch" (medium), "Notes" (low, info and any other severity — e.g.
 * late_top_hitter, "top hitter usually goes late", which the pipeline sends as 'low'), "Shoutouts" (kind shoutout
 * only: a warning is never praise, whatever its severity). One line per player (their flags joined) so a repeat
 * offender reads as one entry; with `player:` every flag is listed with its evidence. Scope "season" = flags dated
 * this season (including the rolling-window ones evaluated now); "recent" = every flag in the rolling window (the
 * last 3 seasons).
 */
import type { Flag } from '../../core/analytics/types';
import { FLAG_SCOPES, type FlagScope } from '../commands';
import { Limits, type EmbedField, type MessagePayload } from '../discord';
import { COLORS, escapeMarkdown, fitLines, playerUrl } from '../format';
import type { CommandContext, CommandHandler } from '../router';
import { dedupeFlags, findPlayer, fitFields, footer, linesToFields, md, requireSnapshot, urlField, type SnapshotView } from './common';

export interface FlagSection {
  key: 'talk' | 'watch' | 'notes' | 'shoutouts';
  title: string;
  /** How the summary counts the section's players: "**3** to talk to first". */
  summary: string;
  match: (f: Flag) => boolean;
}

/** Said with every list of flags (not with shoutouts alone). */
export const FLAG_PROMPT_LINE = 'A flag is a prompt for a conversation, not a verdict.';

const isWarning = (f: Flag) => f.kind !== 'shoutout';

export const FLAG_SECTIONS: readonly FlagSection[] = [
  { key: 'talk', title: 'Talk to first', summary: 'to talk to first', match: (f) => isWarning(f) && f.severity === 'high' },
  { key: 'watch', title: 'Watch', summary: 'to watch', match: (f) => isWarning(f) && f.severity === 'medium' },
  { key: 'notes', title: 'Notes', summary: 'with notes', match: (f) => isWarning(f) && f.severity !== 'high' && f.severity !== 'medium' },
  { key: 'shoutouts', title: 'Shoutouts', summary: 'shoutouts', match: (f) => f.kind === 'shoutout' },
];

/** Flags in scope (season = dated this season; recent = the whole rolling window in the snapshot). */
export function flagsInScope(view: SnapshotView, scope: FlagScope): Flag[] {
  const flags = view.flags.filter((f) => f && typeof f.title === 'string');
  if (scope === 'recent' || !view.currentSeasonId) return flags;
  return flags.filter((f) => f.season === view.currentSeasonId);
}

/** One line per player within a section: "**Name** — title; title". */
export function groupedLines(flags: readonly Flag[]): string[] {
  const byPlayer = new Map<string, Flag[]>();
  for (const f of flags) {
    const list = byPlayer.get(f.playerTag);
    if (list) list.push(f);
    else byPlayer.set(f.playerTag, [f]);
  }
  return [...byPlayer.values()].map((list) => {
    const titles = list.slice(0, 3).map((f) => escapeMarkdown(f.title));
    const more = list.length > 3 ? ` (+${list.length - 3} more)` : '';
    return `**${md(list[0]!.playerName)}** — ${titles.join('; ')}${more}`;
  });
}

function scopeText(view: SnapshotView, scope: FlagScope): string {
  const n = view.snapshot.config?.thresholds?.windowSeasons ?? 3;
  return scope === 'season' ? `this season${view.currentSeasonId ? ` (${view.currentSeasonId})` : ''}` : `the last ${n} seasons`;
}

/** Embed color: red with someone to talk to first, amber with anything else to act on, green otherwise. */
function flagsColor(flags: readonly Flag[]): number {
  const warnings = flags.filter(isWarning);
  return warnings.some((f) => f.severity === 'high') ? COLORS.bad : warnings.length ? COLORS.warn : COLORS.good;
}

export function buildFlagsMessage(view: SnapshotView, scope: FlagScope, footerText: string, siteUrl: string): MessagePayload {
  const flags = dedupeFlags(flagsInScope(view, scope));
  const counts = FLAG_SECTIONS.map((s) => ({ s, flags: flags.filter(s.match) }));
  const players = (list: Flag[]) => new Set(list.map((f) => f.playerTag)).size;
  const summary = counts
    .filter((c) => c.flags.length)
    .map((c) => `**${players(c.flags)}** ${c.s.summary}`)
    .join(' · ');
  const lines = [
    summary ? `${scopeText(view, scope).replace(/^./, (c) => c.toUpperCase())}: ${summary}.` : `No flags for ${scopeText(view, scope)} — nothing to act on.`,
    ...(flags.some(isWarning) ? [FLAG_PROMPT_LINE] : []),
    'Use `player:` for the evidence behind a flag' + (scope === 'season' ? ', or `scope: Recent` for the last seasons.' : '.'),
  ];
  const all: EmbedField[] = [];
  for (const { s, flags: list } of counts) {
    if (list.length) all.push(...linesToFields(s.title, groupedLines(list), 2));
  }
  const title = `Flags — ${scope === 'season' ? 'this season' : 'recent seasons'}`;
  const description = lines.join('\n');
  return {
    embeds: [
      {
        title,
        ...urlField(siteUrl),
        color: flagsColor(flags),
        description,
        fields: fitFields(all, Limits.embedTotal - title.length - description.length - footerText.length - 20),
        footer: { text: footerText },
      },
    ],
  };
}

/** Every flag of one player with its evidence (detail sentence). */
export function buildPlayerFlagsMessage(view: SnapshotView, playerTag: string, scope: FlagScope, footerText: string, siteUrl: string): MessagePayload {
  const player = view.players.find((p) => p.tag === playerTag);
  const name = player?.name ?? playerTag;
  const flags = flagsInScope(view, scope).filter((f) => f.playerTag === playerTag);
  const fields: EmbedField[] = [];
  for (const s of FLAG_SECTIONS) {
    const list = flags.filter(s.match);
    if (!list.length) continue;
    const value = fitLines(
      list.map((f) => `**${escapeMarkdown(f.title)}** — ${escapeMarkdown(f.detail ?? '')}`.trim()),
      Limits.fieldValue,
    );
    fields.push({ name: `${s.title} (${list.length})`, value });
  }
  const description = flags.length
    ? `${flags.length} flag${flags.length === 1 ? '' : 's'} for ${scopeText(view, scope)}.${flags.some(isWarning) ? `\n${FLAG_PROMPT_LINE}` : ''}`
    : `No flags for ${md(name)} in ${scopeText(view, scope)}.${scope === 'season' ? ' Try `scope: Recent` for the last seasons.' : ''}`;
  const title = `Flags — ${name}`;
  return {
    embeds: [
      {
        title,
        ...urlField(playerUrl(siteUrl, playerTag)),
        color: flagsColor(flags),
        description,
        fields: fitFields(fields, Limits.embedTotal - title.length - description.length - footerText.length - 20),
        footer: { text: footerText },
      },
    ],
  };
}

export async function runFlags(ctx: CommandContext): Promise<MessagePayload> {
  const view = await requireSnapshot(ctx);
  const raw = ctx.getString('scope');
  const scope: FlagScope = raw && (FLAG_SCOPES as readonly string[]).includes(raw) ? (raw as FlagScope) : 'season';
  const playerInput = ctx.getString('player');
  if (playerInput) {
    const player = findPlayer(view, playerInput);
    return buildPlayerFlagsMessage(view, player.tag, scope, footer(view, ctx).text, ctx.siteUrl);
  }
  return buildFlagsMessage(view, scope, footer(view, ctx).text, ctx.siteUrl);
}

export const flagsHandler: CommandHandler = {
  fast: true,
  run: runFlags,
};
