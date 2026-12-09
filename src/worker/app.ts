/**
 * HTTP layer of the Worker: health check, Discord signature verification and interaction dispatch.
 * Kept separate from index.ts so the entry module exports nothing but the default handler.
 */
import {
  InteractionType,
  jsonResponse,
  messageResponse,
  pongResponse,
  type Interaction,
} from './discord';
import { siteUrlOf, type Env, type ExecutionContext, type ScheduledController } from './env';
import { createDefaultRegistry } from './handlers';
import { handleAutocomplete, handleCommand, type CommandRegistry, type RouterDeps } from './router';
import { dispatchDataUpdate } from './scheduled';
import { BODY_TOO_LARGE, BODY_UNREADABLE, DEFAULT_MAX_BODY_BYTES, verifyDiscordRequest } from './verify';

/** Paths that accept interactions (the Developer Portal's Interactions Endpoint URL may use either). */
export const INTERACTION_PATHS = ['/', '/interactions'] as const;
/**
 * Discord interaction payloads are a few KB; anything larger is not from Discord. Enforced on the declared
 * Content-Length and, for bodies without one, while the body is streamed (verify.ts), after the signature headers
 * have been checked.
 */
export const MAX_BODY_BYTES = DEFAULT_MAX_BODY_BYTES;

export interface WorkerOptions extends RouterDeps {
  /** Command handlers (default: handlers/index.ts). */
  registry?: CommandRegistry;
}

/** The shape Workers expects as the default export. */
export interface WorkerHandler {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  /** Cron trigger: dispatches the data workflow when GH_DISPATCH_TOKEN is set (see scheduled.ts). */
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void>;
}

function text(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}

function normalizedPath(url: string): string {
  return new URL(url).pathname.replace(/\/+$/, '') || '/';
}

async function handleInteraction(request: Request, env: Env, ctx: ExecutionContext, registry: CommandRegistry, options: WorkerOptions): Promise<Response> {
  const publicKey = env.DISCORD_PUBLIC_KEY?.trim();
  if (!publicKey) {
    console.error('[cwl] DISCORD_PUBLIC_KEY is not set (npx wrangler secret put DISCORD_PUBLIC_KEY)');
    return text('Server not configured', 500);
  }
  // Fast path for a declared size; a streamed body without Content-Length is capped while it is read.
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return text('Payload too large', 413);

  const now = options.now ?? (() => new Date());
  const verified = await verifyDiscordRequest(request, publicKey, { now: now().getTime(), maxBodyBytes: MAX_BODY_BYTES });
  if (!verified.ok) {
    if (verified.reason === BODY_TOO_LARGE) return text('Payload too large', 413);
    if (verified.reason === BODY_UNREADABLE) return text('Bad request', 400);
    // Discord deliberately sends badly signed requests to test endpoints, so only log configuration problems.
    if (verified.reason === 'invalid public key') console.error('[cwl] DISCORD_PUBLIC_KEY is not a valid 64-character hex key');
    return text('Invalid request signature', 401);
  }

  let interaction: Interaction;
  try {
    interaction = JSON.parse(verified.body) as Interaction;
  } catch {
    return text('Malformed JSON body', 400);
  }
  if (!interaction || typeof interaction !== 'object') return text('Malformed interaction', 400);

  switch (interaction.type) {
    case InteractionType.PING:
      return jsonResponse(pongResponse());
    case InteractionType.APPLICATION_COMMAND:
      return jsonResponse(await handleCommand(interaction, env, ctx, registry, options));
    case InteractionType.APPLICATION_COMMAND_AUTOCOMPLETE:
      return jsonResponse(await handleAutocomplete(interaction, env, registry, options));
    default:
      return jsonResponse(messageResponse({ content: 'This interaction is not supported.' }, { ephemeral: true }));
  }
}

async function route(request: Request, env: Env, ctx: ExecutionContext, registry: CommandRegistry, options: WorkerOptions): Promise<Response> {
  const path = normalizedPath(request.url);
  if (!(INTERACTION_PATHS as readonly string[]).includes(path)) return text('Not found', 404);
  if (request.method === 'GET') return text(`cwl-tracker-bot: ok\nDashboard: ${siteUrlOf(env)}\n`);
  if (request.method === 'HEAD') return new Response(null, { status: 200 });
  if (request.method !== 'POST') return text('Method not allowed', 405, { allow: 'GET, HEAD, POST' });
  return handleInteraction(request, env, ctx, registry, options);
}

/**
 * Build the Worker's handlers. fetch: GET / is a health check; POST / or /interactions receives Discord
 * interactions. scheduled: the cron trigger. Exceptions never escape: anything unexpected is logged (and
 * answered with a 500 for fetch).
 */
export function createWorker(options: WorkerOptions = {}): WorkerHandler {
  const registry = options.registry ?? createDefaultRegistry();
  return {
    async fetch(request, env, ctx) {
      try {
        return await route(request, env, ctx, registry, options);
      } catch (err) {
        console.error('[cwl] unhandled error:', err);
        return text('Internal error', 500);
      }
    },
    async scheduled(_controller, env, _ctx) {
      try {
        await dispatchDataUpdate(env, options.fetchImpl);
      } catch (err) {
        console.error('[cwl] scheduled run failed:', err);
      }
    },
  };
}
