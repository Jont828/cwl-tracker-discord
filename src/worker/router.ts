/**
 * /cwl routing: a registry of subcommand handlers and autocomplete providers, the per-interaction
 * context handed to them, and the inline-vs-deferred reply flow.
 *
 * Writing a handler (see handlers/index.ts):
 *   export const leaderboardHandler: CommandHandler = {
 *     async run(ctx) {
 *       const snapshot = await ctx.getSnapshot();
 *       if (!snapshot) throw new UserError('Stats are unavailable right now, try again in a few minutes.');
 *       return { embeds: [...] };            // limits, flags and mentions are handled by the router
 *     },
 *   };
 * - `fast: true` replies inline (type 4). A fast handler that takes longer than ~2 s (cold snapshot, live
 *   API, a detail file) is deferred automatically, so the /cwl data handlers are all fast: most requests
 *   are answered inline from the cached snapshot. ctx.loadSiteJson() fetches extra dashboard files.
 * - Otherwise the router replies "thinking…" (type 5, ephemeral when the user passed private:True) and
 *   edits the reply with the handler's result via ctx.waitUntil.
 * - Throw {@link UserError} for problems the user can fix; any other error is logged and the user gets a
 *   friendly message. An inline UserError reply is private (only the caller sees "No player matches …"); a
 *   deferred reply keeps the visibility it was created with.
 * - A deferred reply is delivered within {@link DELIVERY_DEADLINE_MS} of the response, retries included (Workers
 *   stops waitUntil work ~30 s after the response); past it the failure is logged instead.
 * - With ALLOWED_GUILD_IDS set, interactions from other servers get a private refusal / no suggestions.
 */
import type { Snapshot } from '../core/analytics/types';
import type { FetchLike } from '../core/sources/http';
import type { Season } from '../core/types';
import { CWL_COMMAND, PRIVATE_OPTION } from './commands';
import {
  autocompleteResponse,
  deferredResponse,
  DiscordApiError,
  editOriginal,
  getBooleanOption,
  getFocusedOption,
  getIntegerOption,
  getNumberOption,
  getStringOption,
  interactionUser,
  messageResponse,
  resolveCommand,
  type AutocompleteChoice,
  type DiscordUser,
  type Interaction,
  type InteractionOption,
  type InteractionResponse,
  type MessagePayload,
} from './discord';
import { guildAllowed, siteUrlOf, type Env, type ExecutionContext } from './env';
import { COLORS } from './format';
import { getLiveSeason } from './live';
import { loadSiteJson, SITE_JSON_TIMEOUT_MS } from './site-data';
import { AUTOCOMPLETE_SNAPSHOT_TIMEOUT_MS, loadSnapshot } from './snapshot-loader';
import { errorMessage, once, TimeoutError, withTimeout } from './util';

/** A fast handler slower than this is converted to a deferred reply. */
export const FAST_HANDLER_BUDGET_MS = 2_000;
/**
 * A deferred handler slower than this gets a "took too long" reply. Workers keep a request alive for ~30 s after its
 * response (waitUntil), and a fast handler starts up to {@link FAST_HANDLER_BUDGET_MS} before the response, so this
 * leaves ~10 s to deliver the reply within {@link DELIVERY_DEADLINE_MS}.
 */
export const DEFERRED_HANDLER_BUDGET_MS = 18_000;
/** A deferred reply is delivered (or given up on, and logged) within this long after the type-5 response. */
export const DELIVERY_DEADLINE_MS = 28_000;
/** Autocomplete must be answered within Discord's 3 s window. */
export const AUTOCOMPLETE_BUDGET_MS = 2_700;

/** Thrown by handlers for problems the user can act on; the message is shown as-is and not logged as an error. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

/** What every handler gets, for commands and autocomplete alike. */
export interface BaseContext {
  env: Env;
  interaction: Interaction;
  /** The /cwl subcommand, e.g. "leaderboard" ('' if none). */
  subcommand: string;
  /** Options passed to the subcommand. */
  options: InteractionOption[];
  getString(name: string): string | undefined;
  getInteger(name: string): number | undefined;
  getNumber(name: string): number | undefined;
  getBoolean(name: string): boolean | undefined;
  /** Analytics snapshot from the dashboard (cached ~2 min; memoized per interaction). undefined when unavailable. */
  getSnapshot(): Promise<Snapshot | undefined>;
  /** Our current season from the official API (cached ~60 s). undefined without COC_API_TOKEN, outside CWL, or on error. */
  getLiveSeason(): Promise<Season | undefined>;
  /**
   * A JSON file of the dashboard, by path relative to the site root (e.g. "data/players/JPYJVQYG.json").
   * Short timeout (default 2.5 s), cached ~2 min; undefined on any failure. Never rejects.
   */
  loadSiteJson(path: string, opts?: { timeoutMs?: number }): Promise<unknown>;
  now(): Date;
  /** Dashboard base URL, with a trailing slash. */
  siteUrl: string;
  /** The invoking Discord user. */
  user?: DiscordUser;
}

export interface CommandContext extends BaseContext {
  /** The reply is ephemeral: the user passed private:True, or the handler is private by default. */
  isPrivate: boolean;
}

export interface AutocompleteContext extends BaseContext {
  /** Name of the option being typed. */
  focused: string;
  /** Text typed so far. */
  query: string;
}

export interface CommandHandler {
  /** Reply inline (type 4). Default false: deferred reply (type 5) completed in the background. */
  fast?: boolean;
  /** Reply privately unless the user passes private:False. Default false. */
  ephemeral?: boolean;
  run(ctx: CommandContext): Promise<MessagePayload>;
}

export type AutocompleteHandler = (ctx: AutocompleteContext) => Promise<AutocompleteChoice[]> | AutocompleteChoice[];

/** Handlers for the /cwl subcommands and their autocomplete options. */
export class CommandRegistry {
  private readonly handlers = new Map<string, CommandHandler>();
  private readonly completers = new Map<string, AutocompleteHandler>();

  /** Register (or replace) the handler of a /cwl subcommand. */
  register(subcommand: string, handler: CommandHandler): this {
    this.handlers.set(subcommand, handler);
    return this;
  }

  /** Register (or replace) an autocomplete provider. `key` is "subcommand.option", e.g. "player.player". */
  autocomplete(key: string, handler: AutocompleteHandler): this {
    if (!/^[^.\s]+\.[^.\s]+$/.test(key)) throw new Error(`autocomplete key must look like "subcommand.option", got "${key}"`);
    this.completers.set(key, handler);
    return this;
  }

  get(subcommand: string): CommandHandler | undefined {
    return this.handlers.get(subcommand);
  }

  getAutocomplete(subcommand: string, option: string): AutocompleteHandler | undefined {
    return this.completers.get(`${subcommand}.${option}`);
  }

  get subcommands(): string[] {
    return [...this.handlers.keys()];
  }

  get autocompleteKeys(): string[] {
    return [...this.completers.keys()];
  }
}

/** Injection points (tests, alternative data sources). Everything has a production default. */
export interface RouterDeps {
  /** fetch used for the snapshot, the official API and Discord webhooks. Default: global fetch. */
  fetchImpl?: FetchLike;
  now?: () => Date;
  loadSnapshot?: (env: Env, opts: { timeoutMs?: number }) => Promise<Snapshot | undefined>;
  loadLiveSeason?: (env: Env) => Promise<Season | undefined>;
  /** Loader for dashboard detail files (data/players/*.json, data/seasons/*.json). Default: site-data.ts. */
  loadSiteJson?: (env: Env, path: string, opts: { timeoutMs?: number }) => Promise<unknown>;
  fastTimeoutMs?: number;
  handlerTimeoutMs?: number;
  autocompleteTimeoutMs?: number;
  /** Delivery window of a deferred reply after the response (default {@link DELIVERY_DEADLINE_MS}). */
  deliveryDeadlineMs?: number;
  /** Delay used between Discord REST retries (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

function createBaseContext(interaction: Interaction, env: Env, deps: RouterDeps, snapshotTimeoutMs?: number): BaseContext {
  const { subcommand = '', options } = resolveCommand(interaction.data);
  const snapshotLoader = deps.loadSnapshot ?? ((e: Env, o: { timeoutMs?: number }) => loadSnapshot(e, deps.fetchImpl, o));
  const liveLoader = deps.loadLiveSeason ?? ((e: Env) => getLiveSeason(e, { fetchImpl: deps.fetchImpl }));
  const siteLoader = deps.loadSiteJson ?? ((e: Env, path: string, o: { timeoutMs?: number }) => loadSiteJson(e, path, deps.fetchImpl, o));
  const loadSite = async (path: string, o: { timeoutMs?: number } = {}): Promise<unknown> => {
    const timeoutMs = o.timeoutMs ?? SITE_JSON_TIMEOUT_MS;
    try {
      return await withTimeout(Promise.resolve().then(() => siteLoader(env, path, { timeoutMs })), timeoutMs + 100);
    } catch (err) {
      console.warn(`[cwl] could not load ${path}: ${errorMessage(err)}`);
      return undefined;
    }
  };
  return {
    env,
    interaction,
    subcommand,
    options,
    getString: (name) => getStringOption(options, name),
    getInteger: (name) => getIntegerOption(options, name),
    getNumber: (name) => getNumberOption(options, name),
    getBoolean: (name) => getBooleanOption(options, name),
    getSnapshot: once(() => snapshotLoader(env, snapshotTimeoutMs === undefined ? {} : { timeoutMs: snapshotTimeoutMs })),
    getLiveSeason: once(() => liveLoader(env)),
    loadSiteJson: loadSite,
    now: deps.now ?? (() => new Date()),
    siteUrl: siteUrlOf(env),
    user: interactionUser(interaction),
  };
}

function errorEmbed(title: string, description: string): MessagePayload {
  return { embeds: [{ title, description, color: COLORS.bad }] };
}

/** Payloads made from a {@link UserError}: an inline reply with one is sent privately (only the caller sees it). */
const userErrorPayloads = new WeakSet<MessagePayload>();

/** Message for a failed handler; logs everything except user errors. */
function failurePayload(err: unknown, interaction: Interaction, label: string): MessagePayload {
  if (err instanceof UserError) {
    const payload: MessagePayload = { embeds: [{ description: err.message, color: COLORS.warn }] };
    userErrorPayloads.add(payload);
    return payload;
  }
  if (err instanceof TimeoutError) {
    console.error(`[cwl] ${label} timed out after ${err.ms} ms (interaction ${interaction.id})`);
    return errorEmbed('That took too long', `\`${label}\` didn't finish in time. Please try again in a minute.`);
  }
  console.error(`[cwl] ${label} failed (interaction ${interaction.id}):`, err);
  return errorEmbed(
    'Something went wrong',
    `Sorry, \`${label}\` failed. Please try again in a minute; if it keeps happening, tell the bot admins (ref \`${interaction.id}\`).`,
  );
}

/** Run a handler; never rejects (errors and timeouts become a friendly payload). */
async function runSafely(handler: CommandHandler, ctx: CommandContext, label: string, timeoutMs: number): Promise<MessagePayload> {
  try {
    return await withTimeout(Promise.resolve().then(() => handler.run(ctx)), timeoutMs);
  } catch (err) {
    return failurePayload(err, ctx.interaction, label);
  }
}

/** The value of `promise` if it settles within `ms`, else `{ done: false }` (the promise keeps running). */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  try {
    return { done: true, value: await withTimeout(promise, ms) };
  } catch (err) {
    if (err instanceof TimeoutError) return { done: false };
    throw err;
  }
}

/**
 * Complete a deferred reply. Never rejects; failures are logged. Every Discord call (retries and the 400 fallback
 * included) stops at `deadline` (ms since epoch), so the outcome — delivered or "could not deliver" logged — always
 * happens while Workers still runs the waitUntil work.
 */
async function deliver(work: Promise<MessagePayload>, interaction: Interaction, env: Env, deps: RouterDeps, label: string, deadline: number): Promise<void> {
  const applicationId = interaction.application_id || env.DISCORD_APPLICATION_ID;
  const rest = { fetchImpl: deps.fetchImpl, sleep: deps.sleep, deadline };
  try {
    const payload = await work;
    try {
      await editOriginal(applicationId, interaction.token, payload, rest);
    } catch (err) {
      if (!(err instanceof DiscordApiError && err.status === 400)) throw err;
      // Discord rejected the payload (e.g. a malformed embed URL): at least replace "thinking…".
      console.error(`[cwl] Discord rejected the ${label} reply (interaction ${interaction.id}): ${err.body}`);
      await editOriginal(applicationId, interaction.token, errorEmbed('Something went wrong', `Sorry, I couldn't display the \`${label}\` result.`), rest);
    }
  } catch (err) {
    console.error(`[cwl] could not deliver the ${label} reply (interaction ${interaction.id}):`, err);
  }
}

function unknownCommandMessage(label: string): MessagePayload {
  return { content: `I don't know \`${label}\`. Try \`/cwl help\` to see what I can do.` };
}

/** Private reply in a server that isn't on ALLOWED_GUILD_IDS. */
export const GUILD_NOT_ALLOWED_MESSAGE = "This bot only answers in its clan's Discord server.";

/**
 * Handle an APPLICATION_COMMAND interaction. Returns the immediate response (type 4 for fast handlers,
 * type 5 otherwise) and schedules the deferred work with `ctx.waitUntil`. Never rejects.
 */
export async function handleCommand(
  interaction: Interaction,
  env: Env,
  ctx: ExecutionContext,
  registry: CommandRegistry,
  deps: RouterDeps = {},
): Promise<InteractionResponse> {
  const { name, subcommand = '', options } = resolveCommand(interaction.data);
  const label = `/${[name, subcommand].filter(Boolean).join(' ')}`;
  if (!guildAllowed(env, interaction.guild_id)) return messageResponse({ content: GUILD_NOT_ALLOWED_MESSAGE }, { ephemeral: true });
  const handler = name === CWL_COMMAND.name ? registry.get(subcommand) : undefined;
  if (!handler) return messageResponse(unknownCommandMessage(label), { ephemeral: true });

  const isPrivate = getBooleanOption(options, PRIVATE_OPTION) ?? handler.ephemeral ?? false;
  const commandContext: CommandContext = { ...createBaseContext(interaction, env, deps), isPrivate };
  const work = runSafely(handler, commandContext, label, deps.handlerTimeoutMs ?? DEFERRED_HANDLER_BUDGET_MS);

  if (handler.fast) {
    const result = await settleWithin(work, deps.fastTimeoutMs ?? FAST_HANDLER_BUDGET_MS);
    // A problem the user can fix ("No player matches …") is only shown to them.
    if (result.done) return messageResponse(result.value, { ephemeral: isPrivate || userErrorPayloads.has(result.value) });
    // Too slow to answer inline: fall through to a deferred reply and finish in the background.
  }
  const deadline = Date.now() + (deps.deliveryDeadlineMs ?? DELIVERY_DEADLINE_MS);
  ctx.waitUntil(deliver(work, interaction, env, deps, label, deadline));
  return deferredResponse(isPrivate);
}

/**
 * Handle an APPLICATION_COMMAND_AUTOCOMPLETE interaction: up to 25 choices from the provider registered
 * for "subcommand.focusedOption", within ~2.7 s. Errors/timeouts yield no choices. Never rejects.
 */
export async function handleAutocomplete(interaction: Interaction, env: Env, registry: CommandRegistry, deps: RouterDeps = {}): Promise<InteractionResponse> {
  try {
    if (!guildAllowed(env, interaction.guild_id)) return autocompleteResponse([]);
    const { name, subcommand = '', options } = resolveCommand(interaction.data);
    const focused = getFocusedOption(options);
    const provider = name === CWL_COMMAND.name && focused ? registry.getAutocomplete(subcommand, focused.name) : undefined;
    if (!focused || !provider) return autocompleteResponse([]);
    const budget = deps.autocompleteTimeoutMs ?? AUTOCOMPLETE_BUDGET_MS;
    const snapshotTimeout = Math.max(1, Math.min(AUTOCOMPLETE_SNAPSHOT_TIMEOUT_MS, budget - 100));
    const autocompleteContext: AutocompleteContext = {
      ...createBaseContext(interaction, env, deps, snapshotTimeout),
      focused: focused.name,
      query: String(focused.value ?? ''),
    };
    const choices = await withTimeout(Promise.resolve().then(() => provider(autocompleteContext)), budget);
    return autocompleteResponse(Array.isArray(choices) ? choices : []);
  } catch (err) {
    console.warn(`[cwl] autocomplete failed (interaction ${interaction.id}): ${errorMessage(err)}`);
    return autocompleteResponse([]);
  }
}
