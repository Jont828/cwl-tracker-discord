/**
 * Worker bindings + the few Cloudflare runtime types we use.
 *
 * We deliberately do NOT depend on @cloudflare/workers-types: it redefines Request/Response/fetch and
 * conflicts with the DOM lib the rest of the project (website, core) compiles against.
 */
import { CONFIG } from '../core/config';
import { normalizeTag } from '../core/tags';
import type { Tag } from '../core/types';

/** Bindings: `vars` in wrangler.jsonc plus secrets set with `npx wrangler secret put <NAME>`. */
export interface Env {
  /** Discord application public key (hex) used to verify interaction signatures. Secret. */
  DISCORD_PUBLIC_KEY: string;
  /** Discord application id (fallback for webhook URLs; the interaction payload also carries it). Secret. */
  DISCORD_APPLICATION_ID: string;
  /**
   * Bot token. Only `npm run register` (scripts/register-commands.ts, reading .dev.vars) needs it; the Worker never
   * reads it, so don't store it as a Worker secret (a leaked Worker secret would then be a usable bot token).
   * Kept in the type for older deployments that still have it set (`npx wrangler secret delete DISCORD_BOT_TOKEN`).
   */
  DISCORD_BOT_TOKEN?: string;
  /** Official Clash of Clans API token (key allow-listed for the RoyaleAPI proxy IP). Enables live data. Secret. */
  COC_API_TOKEN?: string;
  /** Official API base URL. Default: https://cocproxy.royaleapi.dev/v1 (RoyaleAPI proxy). */
  COC_API_BASE_URL?: string;
  /** Dashboard URL (snapshot + links). Default: siteUrl from cwl.config.json. */
  SITE_URL?: string;
  /** Our clan tag. Default: clanTag from cwl.config.json. */
  CLAN_TAG?: string;
  /**
   * Fine-grained GitHub token (this repo only, permission "Actions: Read and write"). When set, the cron
   * trigger dispatches the data workflow (GitHub's own schedule is often late). Optional secret.
   */
  GH_DISPATCH_TOKEN?: string;
  /** "owner/repo" whose update-data.yml the cron trigger dispatches. Default {@link DEFAULT_GH_REPO}. */
  GH_REPO?: string;
  /**
   * Optional allow-list of Discord server (guild) ids, comma- or space-separated. When set, commands and autocomplete
   * from any other server (or outside a server) get a private refusal / no suggestions, so nobody else can use the bot
   * (and its COC_API_TOKEN quota) by adding it to their own server. Unset = every server the app is installed in.
   */
  ALLOWED_GUILD_IDS?: string;
}

/** Repository of the data pipeline (cron dispatch target). */
export const DEFAULT_GH_REPO = 'Jont828/cwl-tracker-discord';

/** The subset of the Workers `ExecutionContext` this project uses. */
export interface ExecutionContext {
  /** Keep the isolate alive until `promise` settles (max ~30 s after the response is sent). */
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

/** The subset of the Workers `ScheduledController` (cron trigger event) this project uses. */
export interface ScheduledController {
  /** Scheduled time in ms since epoch. */
  readonly scheduledTime: number;
  /** The cron expression that fired, e.g. "*\/30 * 1-12 * *". */
  readonly cron: string;
}

/** Dashboard base URL with a trailing slash (env override, else cwl.config.json). */
export function siteUrlOf(env: Pick<Env, 'SITE_URL'>): string {
  const raw = env.SITE_URL?.trim() || CONFIG.siteUrl;
  return raw.replace(/\/*$/, '/');
}

/** Our clan tag, normalized (env override, else cwl.config.json). */
export function clanTagOf(env: Pick<Env, 'CLAN_TAG'>): Tag {
  return normalizeTag(env.CLAN_TAG?.trim() || CONFIG.clanTag);
}

/** True when the official API token is configured (live battle-day data). */
export function liveConfigured(env: Pick<Env, 'COC_API_TOKEN'>): boolean {
  return !!env.COC_API_TOKEN?.trim();
}

/** The ALLOWED_GUILD_IDS allow-list, or undefined when it isn't set (every server allowed). */
export function allowedGuildIds(env: Pick<Env, 'ALLOWED_GUILD_IDS'>): Set<string> | undefined {
  const ids = (env.ALLOWED_GUILD_IDS ?? '').split(/[\s,]+/).filter(Boolean);
  return ids.length ? new Set(ids) : undefined;
}

/** True when an interaction from `guildId` may be answered (no allow-list, or the guild is on it). */
export function guildAllowed(env: Pick<Env, 'ALLOWED_GUILD_IDS'>, guildId: string | undefined): boolean {
  const allowed = allowedGuildIds(env);
  return !allowed || (!!guildId && allowed.has(guildId));
}
