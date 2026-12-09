/**
 * The /cwl slash command definition (registered by scripts/register-commands.ts) and install-link helpers.
 *
 * Discord rules this file must respect (enforced by tests/worker/commands.test.ts): names are 1-32 lowercase
 * characters, descriptions 1-100 characters, at most 25 options/choices, required options before optional ones.
 */
import { CONFIG } from '../core/config';
import {
  ApplicationCommandOptionType as Opt,
  ApplicationCommandType,
  ApplicationIntegrationType,
  InteractionContextType,
  truncate,
} from './discord';

export interface CommandChoice {
  name: string;
  value: string | number;
}

export interface CommandOptionDefinition {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: CommandChoice[];
  autocomplete?: boolean;
  min_value?: number;
  max_value?: number;
  min_length?: number;
  max_length?: number;
  options?: CommandOptionDefinition[];
}

export interface ApplicationCommandDefinition {
  name: string;
  description: string;
  type: number;
  options?: CommandOptionDefinition[];
  integration_types?: number[];
  contexts?: number[];
  default_member_permissions?: string | null;
  nsfw?: boolean;
}

/** Every /cwl subcommand. handlers/index.ts must register a handler for each (enforced by its types). */
export const CWL_SUBCOMMANDS = [
  'leaderboard',
  'player',
  'flags',
  'war',
  'plan',
  'lineup',
  'standings',
  'review',
  'strategy',
  'bonus',
  'help',
] as const;
export type CwlSubcommand = (typeof CWL_SUBCOMMANDS)[number];

export const LEADERBOARD_SCOPES = ['season', 'recent', 'all'] as const;
export type LeaderboardScope = (typeof LEADERBOARD_SCOPES)[number];
export const DEFAULT_LEADERBOARD_SCOPE: LeaderboardScope = 'recent';

export const LEADERBOARD_SORTS = ['rating', 'triples', 'stars', 'over_expected'] as const;
export type LeaderboardSort = (typeof LEADERBOARD_SORTS)[number];
export const DEFAULT_LEADERBOARD_SORT: LeaderboardSort = 'rating';

export const FLAG_SCOPES = ['season', 'recent'] as const;
export type FlagScope = (typeof FLAG_SCOPES)[number];

export const LINEUP_MODES = ['auto', 'strongest', 'rotation', 'balanced'] as const;
export type LineupMode = (typeof LINEUP_MODES)[number];

/** Boolean option on every data command: reply only to the caller (ephemeral). */
export const PRIVATE_OPTION = 'private';

const privateOption: CommandOptionDefinition = {
  type: Opt.BOOLEAN,
  name: PRIVATE_OPTION,
  description: 'Only you can see the reply (default: False)',
};

function roundOption(description: string): CommandOptionDefinition {
  return { type: Opt.INTEGER, name: 'round', description, min_value: 1, max_value: 7 };
}

function playerOption(required: boolean, description: string): CommandOptionDefinition {
  return { type: Opt.STRING, name: 'player', description, required, autocomplete: true, max_length: 100 };
}

function seasonOption(description: string): CommandOptionDefinition {
  return { type: Opt.STRING, name: 'season', description, autocomplete: true, max_length: 32 };
}

function subcommand(name: CwlSubcommand, description: string, options: CommandOptionDefinition[] = []): CommandOptionDefinition {
  return { type: Opt.SUB_COMMAND, name, description, ...(options.length ? { options } : {}) };
}

/** /cwl — Clan War League stats, plans and flags (guild install, usable in servers only). */
export const CWL_COMMAND: ApplicationCommandDefinition = {
  name: 'cwl',
  type: ApplicationCommandType.CHAT_INPUT,
  description: truncate(`Clan War League stats, war plans and flags for ${CONFIG.clanName}`, 100),
  integration_types: [ApplicationIntegrationType.GUILD_INSTALL],
  contexts: [InteractionContextType.GUILD],
  options: [
    subcommand('leaderboard', 'Strongest attackers: difficulty-adjusted rating, 3★ rate, stars vs expected', [
      {
        type: Opt.STRING,
        name: 'scope',
        description: 'Which attacks count (default: last 3 seasons)',
        choices: [
          { name: 'This season', value: 'season' },
          { name: 'Recent (last 3 seasons)', value: 'recent' },
          { name: 'All time', value: 'all' },
        ],
      },
      {
        type: Opt.STRING,
        name: 'sort',
        description: 'How to rank players (default: rating)',
        choices: [
          { name: 'Rating (difficulty-adjusted)', value: 'rating' },
          { name: '3★ rate', value: 'triples' },
          { name: 'Average stars', value: 'stars' },
          { name: 'Stars over expected', value: 'over_expected' },
        ],
      },
      privateOption,
    ]),
    subcommand('player', "One player's rating, form, streaks and season-by-season history", [
      playerOption(true, 'Player name or tag'),
      privateOption,
    ]),
    subcommand('flags', 'Who to talk to first, who to watch, shoutouts: missed attacks, 0-1★ hits, overreach', [
      {
        type: Opt.STRING,
        name: 'scope',
        description: 'Time window (default: this season)',
        choices: [
          { name: 'This season', value: 'season' },
          { name: 'Recent (last 3 seasons)', value: 'recent' },
        ],
      },
      playerOption(false, 'Only flags for this player'),
      privateOption,
    ]),
    subcommand('war', 'Score, clock and every hit of a war (live on battle day when live data is on)', [
      roundOption('CWL round 1-7 (default: the war on battle day)'),
      seasonOption('Past season, e.g. 2026-11-02 (default: the current season)'),
      privateOption,
    ]),
    subcommand('plan', 'Who hits which base, in order: hardest bases to the strongest hitters, early', [
      roundOption('Round to plan (default: the live battle-day war, else the war in preparation)'),
      privateOption,
    ]),
    subcommand('lineup', 'Recommended lineup for the next war, who sits and why', [
      {
        type: Opt.STRING,
        name: 'mode',
        description: 'Selection strategy (default: auto)',
        choices: [
          { name: 'Auto (strongest when promotion is on the line)', value: 'auto' },
          { name: 'Strongest', value: 'strongest' },
          { name: 'Rotation (share the wars)', value: 'rotation' },
          { name: 'Balanced', value: 'balanced' },
        ],
      },
      privateOption,
    ]),
    subcommand('standings', 'League group standings and promotion/demotion outlook', [privateOption]),
    subcommand('review', 'Hindsight review of a war: wasted hits, overreach, what the best plan had instead', [
      roundOption('Round to review (default: the latest finished war)'),
      seasonOption('Past season, e.g. 2026-11-02 (default: the current season)'),
      privateOption,
    ]),
    subcommand('strategy', 'Clan-wide targeting insights + who to trust on the hardest bases', [privateOption]),
    subcommand('bonus', 'Who gets the league bonus medals: difficulty-adjusted score, misses disqualify', [privateOption]),
    subcommand('help', 'What the bot can do + link to the dashboard'),
  ],
};

/** Every command the app registers. */
export const COMMANDS: ApplicationCommandDefinition[] = [CWL_COMMAND];

/**
 * Bot-user permissions an older install link requested (Send Messages + Embed Links + Read Message History).
 * {@link installUrl} no longer asks for a bot user at all; kept for reference and compatibility.
 * @deprecated every reply goes through the interaction webhook, which needs no bot user or channel permission.
 */
export const Permissions = {
  SEND_MESSAGES: 1 << 11,
  EMBED_LINKS: 1 << 14,
  READ_MESSAGE_HISTORY: 1 << 16,
} as const;

/** @deprecated see {@link Permissions}; {@link installUrl} requests no bot permissions. */
export const INSTALL_PERMISSIONS = String(Permissions.SEND_MESSAGES | Permissions.EMBED_LINKS | Permissions.READ_MESSAGE_HISTORY);

/**
 * OAuth2 link that adds the app's slash commands to a server (guild install). Only the `applications.commands`
 * scope: the bot answers through interaction webhooks (inline replies and edits of the deferred reply), which need
 * neither a bot user in the server nor channel permissions — so a leaked token can't post or read as a bot member.
 */
export function installUrl(applicationId: string): string {
  const query = [`client_id=${encodeURIComponent(applicationId)}`, 'scope=applications.commands', 'integration_type=0'].join('&');
  return `https://discord.com/oauth2/authorize?${query}`;
}
