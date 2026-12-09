/**
 * Minimal Discord toolkit for an HTTP-interactions bot: payload types, constants, response builders,
 * embed helpers with SAFE TRUNCATION to Discord's limits, option readers and webhook REST helpers.
 *
 * Every message we send goes through {@link prepareMessage}, so handlers can build payloads freely:
 * oversized text is cut (keeping ``` code blocks closed), extra fields/embeds are dropped, empty
 * messages get a placeholder, and mentions are disabled (player names can never ping anyone).
 */
import type { FetchLike } from '../core/sources/http';
import { errorMessage, sleep as defaultSleep } from './util';

export const DISCORD_API_BASE = 'https://discord.com/api/v10';

// ───────────────────────────── Constants ─────────────────────────────

export const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5,
} as const;

export const InteractionResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
  MODAL: 9,
} as const;

export const MessageFlags = {
  SUPPRESS_EMBEDS: 1 << 2,
  EPHEMERAL: 1 << 6,
} as const;

export const ApplicationCommandType = { CHAT_INPUT: 1, USER: 2, MESSAGE: 3 } as const;

export const ApplicationCommandOptionType = {
  SUB_COMMAND: 1,
  SUB_COMMAND_GROUP: 2,
  STRING: 3,
  INTEGER: 4,
  BOOLEAN: 5,
  USER: 6,
  CHANNEL: 7,
  ROLE: 8,
  MENTIONABLE: 9,
  NUMBER: 10,
  ATTACHMENT: 11,
} as const;

/** Where an app can be installed (`integration_types`). */
export const ApplicationIntegrationType = { GUILD_INSTALL: 0, USER_INSTALL: 1 } as const;

/** Where a command can be used (`contexts`). */
export const InteractionContextType = { GUILD: 0, BOT_DM: 1, PRIVATE_CHANNEL: 2 } as const;

/** Discord message/embed limits (characters). */
export const Limits = {
  content: 2000,
  embeds: 10,
  embedTitle: 256,
  embedDescription: 4096,
  embedFields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footerText: 2048,
  authorName: 256,
  /** Sum of title, description, field names/values, footer text and author name across ALL embeds of a message. */
  embedTotal: 6000,
  choices: 25,
  choiceName: 100,
  choiceValue: 100,
} as const;

// ───────────────────────────── Interaction payloads ─────────────────────────────

export interface DiscordUser {
  id: string;
  username: string;
  global_name?: string | null;
  discriminator?: string;
}

/** An option as received in an interaction (subcommands nest their options). */
export interface InteractionOption {
  name: string;
  type: number;
  value?: string | number | boolean;
  options?: InteractionOption[];
  /** Set on the option the user is typing in an autocomplete interaction. */
  focused?: boolean;
}

export interface ApplicationCommandData {
  id: string;
  name: string;
  type: number;
  options?: InteractionOption[];
  guild_id?: string;
}

/** The fields of an incoming interaction this bot reads. */
export interface Interaction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  version: number;
  data?: ApplicationCommandData;
  guild_id?: string;
  channel_id?: string;
  member?: { user?: DiscordUser; nick?: string | null; roles?: string[]; permissions?: string };
  user?: DiscordUser;
  locale?: string;
  guild_locale?: string;
  app_permissions?: string;
}

// ───────────────────────────── Messages & embeds ─────────────────────────────

export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface Embed {
  title?: string;
  description?: string;
  url?: string;
  /** ISO-8601. */
  timestamp?: string;
  color?: number;
  footer?: { text: string; icon_url?: string };
  author?: { name: string; url?: string; icon_url?: string };
  image?: { url: string };
  thumbnail?: { url: string };
  fields?: EmbedField[];
}

export interface AllowedMentions {
  parse?: Array<'roles' | 'users' | 'everyone'>;
  users?: string[];
  roles?: string[];
  replied_user?: boolean;
}

/** Body of an interaction reply, followup or edit. */
export interface MessagePayload {
  content?: string;
  embeds?: Embed[];
  flags?: number;
  allowed_mentions?: AllowedMentions;
}

export interface AutocompleteChoice {
  name: string;
  value: string | number;
}

export type InteractionResponse =
  | { type: typeof InteractionResponseType.PONG }
  | { type: typeof InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE; data: MessagePayload }
  | { type: typeof InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE; data?: { flags: number } }
  | { type: typeof InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT; data: { choices: AutocompleteChoice[] } };

/** Disable every mention: nothing the bot prints (e.g. a player named "@everyone") can ping anyone. */
export const NO_MENTIONS: AllowedMentions = { parse: [] };

// ───────────────────────────── Safe truncation ─────────────────────────────

const ELLIPSIS = '…';
const FENCE = '```';
const ZERO_WIDTH_SPACE = '​';

/** Slice to at most `end` UTF-16 units without splitting a surrogate pair. */
function safeSlice(text: string, end: number): string {
  let e = Math.max(0, Math.min(end, text.length));
  if (e > 0 && e < text.length) {
    const code = text.charCodeAt(e - 1);
    if (code >= 0xd800 && code <= 0xdbff) e -= 1;
  }
  return text.slice(0, e);
}

function countFences(text: string): number {
  return text.split(FENCE).length - 1;
}

/**
 * Cut `text` to at most `max` characters, ending with "…" when shortened. Lengths are UTF-16 units,
 * which is never less than Discord's code-point count, so the result always fits.
 */
export function truncate(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  if (max <= ELLIPSIS.length) return safeSlice(text, max);
  return safeSlice(text, max - ELLIPSIS.length) + ELLIPSIS;
}

/**
 * Like {@link truncate}, but markdown-aware: when the cut lands inside a ``` code block, it ends on a
 * whole line and closes the block, so a long table still renders as a table.
 */
export function truncateMarkdown(text: string, max: number): string {
  if (text.length <= max) return text;
  const simple = truncate(text, max);
  if (countFences(simple) % 2 === 0) return simple;
  const close = `\n${ELLIPSIS}\n${FENCE}`;
  if (max < close.length + FENCE.length + 1) return truncate(text.replaceAll('`', ''), max);
  let head = safeSlice(text, max - close.length);
  const lastFence = head.lastIndexOf(FENCE);
  const lastNewline = head.lastIndexOf('\n');
  if (lastNewline > lastFence + FENCE.length) head = head.slice(0, lastNewline);
  return countFences(head) % 2 === 1 ? head + close : truncate(head, max);
}

function nonEmpty(text: string | undefined): string {
  return text && text.trim() ? text : ZERO_WIDTH_SPACE;
}

/** Apply Discord's per-field embed limits (title, description, 25 fields, field name/value, footer, author). */
export function clampEmbed(embed: Embed): Embed {
  const out: Embed = { ...embed };
  if (embed.title !== undefined) out.title = truncate(embed.title, Limits.embedTitle);
  if (embed.description !== undefined) out.description = truncateMarkdown(embed.description, Limits.embedDescription);
  if (embed.footer) out.footer = { ...embed.footer, text: truncate(embed.footer.text, Limits.footerText) };
  if (embed.author) out.author = { ...embed.author, name: truncate(embed.author.name, Limits.authorName) };
  if (embed.fields) {
    out.fields = embed.fields.slice(0, Limits.embedFields).map((f) => ({
      ...f,
      name: truncate(nonEmpty(f.name), Limits.fieldName),
      value: truncateMarkdown(nonEmpty(f.value), Limits.fieldValue),
    }));
  }
  // Discord rejects empty strings in these slots: drop them instead.
  if (!out.title) delete out.title;
  if (!out.description) delete out.description;
  if (!out.footer?.text) delete out.footer;
  if (!out.author?.name) delete out.author;
  if (!out.fields?.length) delete out.fields;
  return out;
}

/** Characters of `embed` that count toward the 6000-per-message total. */
export function embedLength(embed: Embed): number {
  let n = (embed.title?.length ?? 0) + (embed.description?.length ?? 0);
  n += (embed.footer?.text.length ?? 0) + (embed.author?.name.length ?? 0);
  for (const f of embed.fields ?? []) n += f.name.length + f.value.length;
  return n;
}

function hasVisibleContent(embed: Embed): boolean {
  return !!(embed.title || embed.description || embed.fields?.length || embed.author || embed.footer || embed.image || embed.thumbnail);
}

/** Shrink an (already clamped) embed so its counted text fits in `budget`, in reading order. Empty embeds → undefined. */
function fitEmbed(embed: Embed, budget: number): Embed | undefined {
  if (!hasVisibleContent(embed)) return undefined;
  if (embedLength(embed) <= budget) return embed;
  let left = budget;
  const take = (text: string | undefined, markdown: boolean): string | undefined => {
    if (!text || left <= 0) return undefined;
    const cut = markdown ? truncateMarkdown(text, left) : truncate(text, left);
    left -= cut.length;
    return cut || undefined;
  };
  const out: Embed = { ...embed };
  delete out.title;
  delete out.description;
  delete out.fields;
  delete out.footer;
  delete out.author;

  const title = take(embed.title, false);
  if (title) out.title = title;
  const author = embed.author ? take(embed.author.name, false) : undefined;
  if (author && embed.author) out.author = { ...embed.author, name: author };
  const description = take(embed.description, true);
  if (description) out.description = description;
  const fields: EmbedField[] = [];
  for (const f of embed.fields ?? []) {
    // A field needs its name plus a meaningful slice of its value; otherwise stop adding fields.
    if (left < f.name.length + Math.min(f.value.length, 16)) break;
    const value = truncateMarkdown(f.value, left - f.name.length);
    fields.push({ ...f, value });
    left -= f.name.length + value.length;
  }
  if (fields.length) out.fields = fields;
  const footer = embed.footer ? take(embed.footer.text, false) : undefined;
  if (footer && embed.footer) out.footer = { ...embed.footer, text: footer };
  return hasVisibleContent(out) ? out : undefined;
}

/**
 * Enforce every message limit: content 2000, at most 10 embeds, per-embed field limits and the
 * 6000-character total across embeds (later content is cut first). Pure; returns a new payload.
 */
export function clampMessage(payload: MessagePayload): MessagePayload {
  const out: MessagePayload = { ...payload };
  if (payload.content !== undefined) out.content = truncateMarkdown(payload.content, Limits.content);
  if (payload.embeds) {
    let budget: number = Limits.embedTotal;
    const embeds: Embed[] = [];
    for (const raw of payload.embeds.slice(0, Limits.embeds)) {
      const fitted = fitEmbed(clampEmbed(raw), budget);
      if (!fitted) continue;
      budget -= embedLength(fitted);
      embeds.push(fitted);
    }
    out.embeds = embeds;
  }
  return out;
}

/**
 * Final shape of every outgoing message: limits enforced, never empty, mentions disabled,
 * EPHEMERAL flag added when requested.
 */
export function prepareMessage(payload: MessagePayload, opts: { ephemeral?: boolean } = {}): MessagePayload {
  const out = clampMessage(payload);
  if (!out.content && !out.embeds?.length) out.content = 'Nothing to show.';
  const flags = (out.flags ?? 0) | (opts.ephemeral ? MessageFlags.EPHEMERAL : 0);
  if (flags) out.flags = flags;
  else delete out.flags;
  out.allowed_mentions = out.allowed_mentions ?? { parse: [] };
  return out;
}

/** Fluent embed builder; `build()` returns a clamped embed. */
export class EmbedBuilder {
  private readonly data: Embed;

  constructor(init: Embed = {}) {
    this.data = { ...init, fields: [...(init.fields ?? [])] };
  }

  setTitle(title: string, url?: string): this {
    this.data.title = truncate(title, Limits.embedTitle);
    if (url) this.data.url = url;
    return this;
  }

  setDescription(text: string): this {
    this.data.description = truncateMarkdown(text, Limits.embedDescription);
    return this;
  }

  setColor(color: number): this {
    this.data.color = color;
    return this;
  }

  setUrl(url: string): this {
    this.data.url = url;
    return this;
  }

  setTimestamp(time: string | number | Date): this {
    const ms = time instanceof Date ? time.getTime() : typeof time === 'number' ? time : Date.parse(time);
    if (Number.isFinite(ms)) this.data.timestamp = new Date(ms).toISOString();
    return this;
  }

  setFooter(text: string, iconUrl?: string): this {
    this.data.footer = { text: truncate(text, Limits.footerText), ...(iconUrl ? { icon_url: iconUrl } : {}) };
    return this;
  }

  setAuthor(name: string, url?: string, iconUrl?: string): this {
    this.data.author = { name: truncate(name, Limits.authorName), ...(url ? { url } : {}), ...(iconUrl ? { icon_url: iconUrl } : {}) };
    return this;
  }

  setThumbnail(url: string): this {
    this.data.thumbnail = { url };
    return this;
  }

  /** Adds a field; fields beyond Discord's 25 are ignored. */
  addField(name: string, value: string, inline = false): this {
    const fields = (this.data.fields ??= []);
    if (fields.length < Limits.embedFields) fields.push({ name, value, inline });
    return this;
  }

  get fieldCount(): number {
    return this.data.fields?.length ?? 0;
  }

  build(): Embed {
    return clampEmbed(this.data);
  }
}

// ───────────────────────────── Options ─────────────────────────────

export interface ResolvedCommand {
  /** Top-level command name, e.g. "cwl". */
  name: string;
  group?: string;
  subcommand?: string;
  /** Options of the innermost (sub)command. */
  options: InteractionOption[];
}

/** Flatten `data.options` through an optional subcommand group and subcommand. */
export function resolveCommand(data: ApplicationCommandData | undefined): ResolvedCommand {
  let options = data?.options ?? [];
  let group: string | undefined;
  let subcommand: string | undefined;
  const groupOption = options.find((o) => o.type === ApplicationCommandOptionType.SUB_COMMAND_GROUP);
  if (groupOption) {
    group = groupOption.name;
    options = groupOption.options ?? [];
  }
  const subOption = options.find((o) => o.type === ApplicationCommandOptionType.SUB_COMMAND);
  if (subOption) {
    subcommand = subOption.name;
    options = subOption.options ?? [];
  }
  return { name: data?.name ?? '', group, subcommand, options };
}

export function findOption(options: readonly InteractionOption[], name: string): InteractionOption | undefined {
  return options.find((o) => o.name === name);
}

/** String value (numbers are stringified). */
export function getStringOption(options: readonly InteractionOption[], name: string): string | undefined {
  const v = findOption(options, name)?.value;
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
}

/** Integer value (autocomplete sends partially typed numbers as strings, so digit strings are accepted). */
export function getIntegerOption(options: readonly InteractionOption[], name: string): number | undefined {
  const v = findOption(options, name)?.value;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number.parseInt(v, 10);
  return undefined;
}

export function getNumberOption(options: readonly InteractionOption[], name: string): number | undefined {
  const v = findOption(options, name)?.value;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

export function getBooleanOption(options: readonly InteractionOption[], name: string): boolean | undefined {
  const v = findOption(options, name)?.value;
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
}

/** The option being typed in an autocomplete interaction. */
export function getFocusedOption(options: readonly InteractionOption[]): InteractionOption | undefined {
  return options.find((o) => o.focused);
}

/** The invoking user (guild member's user, or the DM user). */
export function interactionUser(interaction: Interaction): DiscordUser | undefined {
  return interaction.member?.user ?? interaction.user;
}

// ───────────────────────────── Interaction responses ─────────────────────────────

export function pongResponse(): InteractionResponse {
  return { type: InteractionResponseType.PONG };
}

/** Immediate reply (type 4). */
export function messageResponse(payload: MessagePayload, opts: { ephemeral?: boolean } = {}): InteractionResponse {
  return { type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: prepareMessage(payload, opts) };
}

/** "Bot is thinking…" (type 5); the real reply is sent later with {@link editOriginal}. */
export function deferredResponse(ephemeral = false): InteractionResponse {
  return ephemeral
    ? { type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: MessageFlags.EPHEMERAL } }
    : { type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE };
}

/** A choice value Discord accepts: a non-empty string, or a finite number (INTEGER/NUMBER options). */
function validChoiceValue(value: unknown): value is string | number {
  return (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * Autocomplete result (type 8): at most 25 choices, names/values cut to 100 characters, no empty names, and only
 * values Discord accepts (one invalid value — null, an object, NaN — would make Discord reject every suggestion).
 */
export function autocompleteResponse(choices: readonly AutocompleteChoice[]): InteractionResponse {
  const clean = choices
    .filter((c) => c && typeof c.name === 'string' && c.name.trim() && validChoiceValue(c.value))
    .slice(0, Limits.choices)
    .map((c) => ({
      name: truncate(c.name, Limits.choiceName),
      value: typeof c.value === 'string' ? truncate(c.value, Limits.choiceValue) : c.value,
    }));
  return { type: InteractionResponseType.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT, data: { choices: clean } };
}

/** JSON HTTP response. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

// ───────────────────────────── Webhook REST helpers ─────────────────────────────

export class DiscordApiError extends Error {
  constructor(
    message: string,
    /** HTTP status, 0 for network errors/timeouts. */
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = 'DiscordApiError';
  }
}

export interface RestOptions {
  /** Defaults to the global fetch (looked up at call time). */
  fetchImpl?: FetchLike;
  /** Retries for 429, 5xx, network errors (idempotent requests) and 404 on @original. Default 3. */
  retries?: number;
  /** Injectable delay (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Per-attempt timeout. Default 10 s. */
  timeoutMs?: number;
  /**
   * Absolute deadline (ms since epoch, `Date.now()` clock): no attempt or retry wait runs past it. Each attempt's
   * timeout is cut to the time left, and the request fails with a {@link DiscordApiError} (status 0) instead of
   * starting an attempt with less than {@link MIN_ATTEMPT_MS} left. Used for deferred replies, which must finish
   * within the ~30 s Workers keeps a request alive after its response.
   */
  deadline?: number;
}

/** An attempt (or a retry) is only started with at least this much time left before {@link RestOptions.deadline}. */
export const MIN_ATTEMPT_MS = 1_000;
/** Kept free before the deadline so the caller can still log the failure. */
const DEADLINE_MARGIN_MS = 250;

/** Interaction webhook URL: `${DISCORD_API_BASE}/webhooks/{application_id}/{token}{suffix}`. */
export function webhookUrl(applicationId: string, token: string, suffix = ''): string {
  return `${DISCORD_API_BASE}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}${suffix}`;
}

function retryDelayMs(res: Response, body: string, attempt: number): number {
  if (res.status === 429) {
    let seconds = Number(res.headers.get('retry-after'));
    if (!(seconds > 0)) {
      try {
        seconds = Number((JSON.parse(body) as { retry_after?: unknown }).retry_after);
      } catch {
        seconds = Number.NaN;
      }
    }
    if (seconds > 0) return Math.min(seconds * 1000, 5000);
  }
  return Math.min(250 * 2 ** attempt, 4000);
}

interface RequestSpec {
  method: 'PATCH' | 'POST';
  url: string;
  /** URL with the interaction token redacted, for error messages/logs. */
  label: string;
  body: unknown;
  idempotent: boolean;
  retryNotFound: boolean;
}

/** `promise`, or a rejection with the signal's reason as soon as it aborts (covers a fetch that ignores the signal). */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

type Attempt = { kind: 'ok'; value: unknown } | { kind: 'http'; res: Response; body: string } | { kind: 'error'; err: unknown };

/** One request, aborted after `timeoutMs` — the response body read included (a timer, so fake clocks drive it in tests). */
async function attemptOnce(doFetch: FetchLike, spec: RequestSpec, timeoutMs: number): Promise<Attempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const error = new Error(`timed out after ${timeoutMs} ms`);
    error.name = 'TimeoutError';
    controller.abort(error);
  }, timeoutMs);
  const { signal } = controller;
  try {
    const res = await abortable(
      doFetch(spec.url, { method: spec.method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec.body), signal }),
      signal,
    );
    // The request went through: a body that can't be read (or times out) doesn't make it a failure.
    if (res.ok) return { kind: 'ok', value: res.status === 204 ? undefined : await abortable(res.json(), signal).catch(() => undefined) };
    return { kind: 'http', res, body: await abortable(res.text(), signal).catch(() => '') };
  } catch (err) {
    return { kind: 'error', err };
  } finally {
    clearTimeout(timer);
  }
}

async function webhookRequest(spec: RequestSpec, opts: RestOptions): Promise<unknown> {
  const doFetch: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const wait = opts.sleep ?? defaultSleep;
  const retries = opts.retries ?? 3;
  const left = () => (opts.deadline === undefined ? Number.POSITIVE_INFINITY : opts.deadline - Date.now());
  const outOfTime = (last?: DiscordApiError) =>
    new DiscordApiError(`${spec.method} ${spec.label} gave up: out of time${last ? ` (last error: ${last.message})` : ''}`, last?.status ?? 0, last?.body ?? '');
  /** Wait before a retry, unless the retry could no longer start before the deadline. */
  const backoff = async (ms: number, last: DiscordApiError) => {
    if (left() - ms < MIN_ATTEMPT_MS) throw outOfTime(last);
    await wait(ms);
  };
  for (let attempt = 0; ; attempt++) {
    const remaining = left();
    if (remaining < MIN_ATTEMPT_MS) throw outOfTime();
    const result = await attemptOnce(doFetch, spec, Math.max(1, Math.min(opts.timeoutMs ?? 10_000, remaining - DEADLINE_MARGIN_MS)));
    if (result.kind === 'ok') return result.value;
    if (result.kind === 'error') {
      const error = new DiscordApiError(`${spec.method} ${spec.label} failed: ${errorMessage(result.err)}`, 0, '');
      if (!spec.idempotent || attempt >= retries) throw error;
      await backoff(Math.min(250 * 2 ** attempt, 4000), error);
      continue;
    }
    const { res, body } = result;
    const retryable = res.status === 429 || res.status >= 500 || (res.status === 404 && spec.retryNotFound);
    const error = new DiscordApiError(`${spec.method} ${spec.label} -> HTTP ${res.status}`, res.status, body.slice(0, 500));
    if (!retryable || attempt >= retries) throw error;
    await backoff(retryDelayMs(res, body, attempt), error);
  }
}

/**
 * Replace the original interaction reply (completes a deferred response). Ephemerality was fixed when
 * the reply was created, so the EPHEMERAL flag is stripped. Retries 404s briefly because the deferred
 * reply may not exist yet when a fast background task finishes. Throws {@link DiscordApiError}.
 */
export async function editOriginal(applicationId: string, token: string, payload: MessagePayload, opts: RestOptions = {}): Promise<unknown> {
  const body = prepareMessage(payload);
  const flags = (body.flags ?? 0) & ~MessageFlags.EPHEMERAL;
  if (flags) body.flags = flags;
  else delete body.flags;
  return webhookRequest(
    {
      method: 'PATCH',
      url: webhookUrl(applicationId, token, '/messages/@original'),
      label: `webhooks/${applicationId}/***/messages/@original`,
      body,
      idempotent: true,
      retryNotFound: true,
    },
    opts,
  );
}

/** Send an additional message for an interaction (valid for 15 minutes). Throws {@link DiscordApiError}. */
export async function followUp(
  applicationId: string,
  token: string,
  payload: MessagePayload,
  opts: RestOptions & { ephemeral?: boolean } = {},
): Promise<unknown> {
  return webhookRequest(
    {
      method: 'POST',
      url: webhookUrl(applicationId, token, '?wait=true'),
      label: `webhooks/${applicationId}/***`,
      body: prepareMessage(payload, { ephemeral: opts.ephemeral }),
      idempotent: false,
      retryNotFound: false,
    },
    opts,
  );
}
