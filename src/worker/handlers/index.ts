/**
 * Handler registry for /cwl: one CommandHandler per subcommand (handlers/<subcommand>.ts) and the
 * autocomplete providers, keyed by "subcommand.option".
 *
 * Every data handler is `fast`: it formats the cached snapshot and answers inline; when it needs the network
 * for longer than ~2 s (cold snapshot, live API, a detail file) the router turns it into a deferred reply.
 */
import type { CwlSubcommand } from '../commands';
import { CommandRegistry, type AutocompleteHandler, type CommandHandler } from '../router';
import { playerAutocomplete, seasonAutocomplete } from './autocomplete';
import { bonusHandler } from './bonus';
import { flagsHandler } from './flags';
import { helpHandler } from './help';
import { leaderboardHandler } from './leaderboard';
import { lineupHandler } from './lineup';
import { planHandler } from './plan';
import { playerHandler } from './player';
import { reviewHandler } from './review';
import { standingsHandler } from './standings';
import { strategyHandler } from './strategy';
import { warHandler } from './war';

/** One handler per /cwl subcommand (the Record type makes a missing one a compile error). */
export const COMMAND_HANDLERS: Record<CwlSubcommand, CommandHandler> = {
  leaderboard: leaderboardHandler,
  player: playerHandler,
  flags: flagsHandler,
  war: warHandler,
  plan: planHandler,
  lineup: lineupHandler,
  standings: standingsHandler,
  review: reviewHandler,
  strategy: strategyHandler,
  bonus: bonusHandler,
  help: helpHandler,
};

/** Autocomplete providers by "subcommand.option". */
export const AUTOCOMPLETE_HANDLERS: Record<string, AutocompleteHandler> = {
  'player.player': playerAutocomplete,
  'flags.player': playerAutocomplete,
  'war.season': seasonAutocomplete,
  'review.season': seasonAutocomplete,
};

/** A registry with every default handler registered. */
export function createDefaultRegistry(): CommandRegistry {
  const registry = new CommandRegistry();
  for (const [subcommand, handler] of Object.entries(COMMAND_HANDLERS)) registry.register(subcommand, handler);
  for (const [key, handler] of Object.entries(AUTOCOMPLETE_HANDLERS)) registry.autocomplete(key, handler);
  return registry;
}
