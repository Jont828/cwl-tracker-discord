/** /cwl help — what the bot does, every subcommand with its options, live-data status, dashboard link and credits. */
import { CONFIG } from '../../core/config';
import { CWL_COMMAND, PRIVATE_OPTION } from '../commands';
import type { MessagePayload } from '../discord';
import { COLORS, DATA_CREDITS_LONG, escapeMarkdown, isHttpUrl } from '../format';
import type { CommandHandler } from '../router';

export interface HelpOptions {
  clanName?: string;
  /** COC_API_TOKEN is set on the Worker (live battle-day data). */
  liveData?: boolean;
}

/** The help message (pure: derived from the registered command definition, so it never drifts). */
export function buildHelpMessage(siteUrl: string, opts: HelpOptions | string = {}): MessagePayload {
  const { clanName = CONFIG.clanName, liveData } = typeof opts === 'string' ? { clanName: opts, liveData: undefined } : opts;
  const commands = (CWL_COMMAND.options ?? [])
    .filter((o) => o.name !== 'help')
    .map((o) => {
      const args = (o.options ?? []).filter((a) => a.name !== PRIVATE_OPTION).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`));
      return `**/cwl ${o.name}**${args.length ? ` ${args.join(' ')}` : ''} — ${o.description}`;
    });
  const dashboard = isHttpUrl(siteUrl) ? `**Dashboard:** ${siteUrl}` : undefined;
  const live =
    liveData === undefined
      ? []
      : liveData
        ? ['**Live data: on** — `/cwl war` and `/cwl plan` read the battle day straight from the Clash of Clans API.']
        : [
            '**Live data: off** — stored wars appear about an hour after they end, so the round on battle day only shows in ' +
              '`/cwl war` and `/cwl plan` once a bot admin adds a Clash of Clans API key (`COC_API_TOKEN`, see docs/SETUP.md step b).',
          ];
  const description = [
    `Clan War League tracker for **${escapeMarkdown(clanName)}**: who hits hardest (rated by difficulty, not just raw 3★%), ` +
      'who to talk to, target plans that save the hardest bases for the strongest hitters — sent early — ' +
      'and who earns the league bonus medals.',
    '',
    ...commands,
    '',
    ...live,
    `Add \`${PRIVATE_OPTION}: True\` to any command to see the reply only yourself (handy for \`/cwl flags\`).`,
    ...(dashboard ? [dashboard] : []),
  ].join('\n');
  return {
    embeds: [
      {
        title: 'CWL Tracker — commands',
        ...(isHttpUrl(siteUrl) ? { url: siteUrl } : {}),
        color: COLORS.brand,
        description,
        footer: { text: `${DATA_CREDITS_LONG} · Unofficial, not endorsed by Supercell` },
      },
    ],
  };
}

/** Static and instant: replies inline, privately. */
export const helpHandler: CommandHandler = {
  fast: true,
  ephemeral: true,
  run: async (ctx) => buildHelpMessage(ctx.siteUrl, { liveData: !!ctx.env.COC_API_TOKEN?.trim() }),
};
