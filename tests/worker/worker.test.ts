import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '../../src/core/sources/http';
import { createWorker, MAX_BODY_BYTES } from '../../src/worker/app';
import { CWL_SUBCOMMANDS } from '../../src/worker/commands';
import type { Embed, MessagePayload } from '../../src/worker/discord';
import { DATA_CREDITS_LONG } from '../../src/worker/format';
import { createDefaultRegistry } from '../../src/worker/handlers';
import worker from '../../src/worker/index';
import { clearLiveCache } from '../../src/worker/live';
import { CommandRegistry, DELIVERY_DEADLINE_MS, GUILD_NOT_ALLOWED_MESSAGE, handleCommand, UserError, type CommandHandler } from '../../src/worker/router';
import { clearSnapshotCache } from '../../src/worker/snapshot-loader';
import {
  APP_ID,
  autocompleteInteraction,
  commandInteraction,
  countingStream,
  fakeCtx,
  fakeSnapshot,
  jsonResponse,
  makeEnv,
  makeKeys,
  mockFetch,
  noSleep,
  nowSeconds,
  signedRequest,
  SITE,
  SNAPSHOT_URL,
  streamedRequest,
  WEBHOOK_PREFIX,
  type TestKeys,
} from './helpers';

let keys: TestKeys;

beforeAll(async () => {
  keys = await makeKeys();
});

beforeEach(() => {
  clearSnapshotCache();
  clearLiveCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const okPatch = () => jsonResponse({ id: 'msg' });

/** Worker wired to a fetch mock; the registry defaults to the production handlers. */
function setup(opts: { registry?: CommandRegistry; routes?: Parameters<typeof mockFetch>[0]; fastTimeoutMs?: number; handlerTimeoutMs?: number } = {}) {
  const mock = mockFetch({ [WEBHOOK_PREFIX]: okPatch, ...opts.routes });
  const app = createWorker({
    registry: opts.registry,
    fetchImpl: mock.fetch,
    sleep: noSleep,
    fastTimeoutMs: opts.fastTimeoutMs,
    handlerTimeoutMs: opts.handlerTimeoutMs,
  });
  return { app, mock, env: makeEnv(keys) };
}

async function readJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  expect(res.headers.get('content-type')).toContain('application/json');
  return (await res.json()) as T;
}

function patchCalls(mock: ReturnType<typeof mockFetch>) {
  return mock.calls.filter((c) => c.method === 'PATCH');
}

describe('HTTP routing', () => {
  it('GET / is a health check (default export)', async () => {
    const res = await worker.fetch(new Request('https://bot.example/'), makeEnv(keys), fakeCtx());
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('cwl-tracker-bot: ok');
  });

  it('answers HEAD, 404s unknown paths and 405s other methods', async () => {
    const { app, env } = setup();
    expect((await app.fetch(new Request('https://bot.example/interactions', { method: 'HEAD' }), env, fakeCtx())).status).toBe(200);
    expect((await app.fetch(new Request('https://bot.example/nope'), env, fakeCtx())).status).toBe(404);
    const put = await app.fetch(new Request('https://bot.example/', { method: 'PUT' }), env, fakeCtx());
    expect(put.status).toBe(405);
    expect(put.headers.get('allow')).toBe('GET, HEAD, POST');
  });

  it('returns 500 (and logs) when DISCORD_PUBLIC_KEY is missing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app } = setup();
    const res = await app.fetch(await signedRequest(keys, { type: 1 }), { ...makeEnv(keys), DISCORD_PUBLIC_KEY: '' }, fakeCtx());
    expect(res.status).toBe(500);
    expect(error).toHaveBeenCalled();
  });

  it('never lets an exception escape fetch()', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app } = setup();
    const env = makeEnv(keys);
    Object.defineProperty(env, 'DISCORD_PUBLIC_KEY', {
      get() {
        throw new Error('boom');
      },
    });
    const res = await app.fetch(await signedRequest(keys, { type: 1 }), env, fakeCtx());
    expect(res.status).toBe(500);
    expect(error).toHaveBeenCalledWith('[cwl] unhandled error:', expect.any(Error));
  });
});

describe('signature checks', () => {
  it('PING → PONG on / and /interactions', async () => {
    const { app, env } = setup();
    for (const path of ['/', '/interactions']) {
      const res = await app.fetch(await signedRequest(keys, { type: 1, id: '1', application_id: APP_ID, token: 't', version: 1 }, { path }), env, fakeCtx());
      expect(res.status).toBe(200);
      expect(await readJson(res)).toEqual({ type: 1 });
    }
  });

  it('rejects a bad signature with 401', async () => {
    const other = await makeKeys();
    const { app, env } = setup();
    const forged = await signedRequest(other, { type: 1 });
    expect((await app.fetch(forged, env, fakeCtx())).status).toBe(401);
    const garbage = await signedRequest(keys, { type: 1 }, { signature: 'ab'.repeat(64) });
    expect((await app.fetch(garbage, env, fakeCtx())).status).toBe(401);
  });

  it('rejects missing signature headers with 401', async () => {
    const { app, env } = setup();
    const res = await app.fetch(new Request('https://bot.example/', { method: 'POST', body: '{"type":1}' }), env, fakeCtx());
    expect(res.status).toBe(401);
  });

  it('rejects a correctly signed but stale request with 401', async () => {
    const { app, env } = setup();
    const res = await app.fetch(await signedRequest(keys, { type: 1 }, { timestamp: nowSeconds() - 6 * 60 }), env, fakeCtx());
    expect(res.status).toBe(401);
  });

  it('answers 400 to a validly signed body that is not JSON', async () => {
    const { app, env } = setup();
    const res = await app.fetch(await signedRequest(keys, 'not json'), env, fakeCtx());
    expect(res.status).toBe(400);
  });

  it('a streamed body without Content-Length: junk headers → 401 unread, a huge body → 413 after the cap', async () => {
    const { app, env } = setup();
    const CHUNK = 64 * 1024;
    const junk = countingStream(16 * 1024 * 1024, CHUNK);
    const res = await app.fetch(streamedRequest(junk.stream, { 'x-signature-ed25519': 'x', 'x-signature-timestamp': 'y' }), env, fakeCtx());
    expect(res.status).toBe(401);
    expect(junk.pulled()).toBeLessThanOrEqual(CHUNK);
    const huge = countingStream(20 * 1024 * 1024, CHUNK);
    const headers = { 'x-signature-ed25519': 'ab'.repeat(64), 'x-signature-timestamp': String(nowSeconds()) };
    const big = await app.fetch(streamedRequest(huge.stream, headers), env, fakeCtx());
    expect(big.status).toBe(413);
    expect(huge.pulled()).toBeLessThanOrEqual(MAX_BODY_BYTES + 2 * CHUNK);
  });
});

describe('ALLOWED_GUILD_IDS', () => {
  const snapshot = fakeSnapshot([{ tag: '#JPYJVQYG', name: 'Lord Thanatos', xTriple: 0.85 }]);
  const routes = { [SNAPSHOT_URL]: () => jsonResponse(snapshot) };

  it('answers only in the listed servers (PING still works)', async () => {
    const { app, mock } = setup({ routes });
    const env = makeEnv(keys, { ALLOWED_GUILD_IDS: '1, 77' });
    const ok = await readJson<{ type: number; data: MessagePayload }>(await app.fetch(await signedRequest(keys, commandInteraction('leaderboard')), env, fakeCtx()));
    expect(ok.data.embeds?.[0]?.title).toContain('Leaderboard');
    const elsewhere = { ...commandInteraction('leaderboard'), guild_id: '999' };
    const refused = await readJson<{ type: number; data: MessagePayload }>(await app.fetch(await signedRequest(keys, elsewhere), env, fakeCtx()));
    expect(refused).toEqual({ type: 4, data: { content: GUILD_NOT_ALLOWED_MESSAGE, flags: 64, allowed_mentions: { parse: [] } } });
    const noGuild = { ...commandInteraction('help'), guild_id: undefined };
    expect((await readJson<{ data: MessagePayload }>(await app.fetch(await signedRequest(keys, noGuild), env, fakeCtx()))).data.content).toBe(GUILD_NOT_ALLOWED_MESSAGE);
    const typed = { ...autocompleteInteraction('player', 'player', 'lord'), guild_id: '999' };
    expect(await readJson(await app.fetch(await signedRequest(keys, typed), env, fakeCtx()))).toEqual({ type: 8, data: { choices: [] } });
    const ping = await app.fetch(await signedRequest(keys, { type: 1 }), env, fakeCtx());
    expect(await readJson(ping)).toEqual({ type: 1 });
    // The refusals never loaded anything.
    expect(mock.calls.filter((c) => c.url === SNAPSHOT_URL)).toHaveLength(1);
  });

  it('unset or blank: every server', async () => {
    const { app } = setup({ routes });
    const elsewhere = { ...commandInteraction('leaderboard'), guild_id: '999' };
    for (const env of [makeEnv(keys), makeEnv(keys, { ALLOWED_GUILD_IDS: ' , ' })]) {
      const body = await readJson<{ data: MessagePayload }>(await app.fetch(await signedRequest(keys, elsewhere), env, fakeCtx()));
      expect(body.data.embeds?.[0]?.title).toContain('Leaderboard');
    }
  });
});

describe('deferred delivery deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a hanging Discord: the reply is given up on — and logged — within the ~30 s Workers allows after the response', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Accepts the PATCH but never answers; only the per-attempt abort ends it.
    const starts: number[] = [];
    const hanging: FetchLike = (_url, init) =>
      new Promise<Response>((_, reject) => {
        starts.push(Date.now());
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
      });
    const registry = new CommandRegistry().register('war', { run: async () => ({ content: 'done' }) });
    const ctx = fakeCtx();
    const respondedAt = Date.now();
    const response = await handleCommand(commandInteraction('war'), makeEnv(keys), ctx, registry, { fetchImpl: hanging });
    expect(response).toEqual({ type: 5 });
    let settledAt: number | undefined;
    void Promise.all(ctx.pending).then(() => (settledAt = Date.now()));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settledAt).toBeDefined();
    expect(settledAt! - respondedAt).toBeLessThanOrEqual(DELIVERY_DEADLINE_MS);
    expect(starts.length).toBeGreaterThanOrEqual(2);
    expect(starts.every((t) => t - respondedAt < DELIVERY_DEADLINE_MS - 1_000)).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('could not deliver the /cwl war reply'), expect.anything());
  });

  it('the 400 fallback edit respects the same deadline', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let call = 0;
    const fetchImpl: FetchLike = (_url, init) => {
      call++;
      if (call === 1) return Promise.resolve(jsonResponse({ code: 50035 }, 400));
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    };
    const registry = new CommandRegistry().register('war', { run: async () => ({ content: 'x' }) });
    const ctx = fakeCtx();
    const respondedAt = Date.now();
    await handleCommand(commandInteraction('war'), makeEnv(keys), ctx, registry, { fetchImpl, deliveryDeadlineMs: 12_000 });
    let settledAt: number | undefined;
    void Promise.all(ctx.pending).then(() => (settledAt = Date.now()));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settledAt! - respondedAt).toBeLessThanOrEqual(12_000);
  });
});

describe('/cwl commands', () => {
  it('/cwl help → inline type 4 with an embed (private, dashboard link, credits)', async () => {
    const { app, env, mock } = setup();
    const ctx = fakeCtx();
    const res = await app.fetch(await signedRequest(keys, commandInteraction('help')), env, ctx);
    const body = await readJson<{ type: number; data: MessagePayload }>(res);
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
    expect(body.data.allowed_mentions).toEqual({ parse: [] });
    const embed = body.data.embeds?.[0] as Embed;
    expect(embed.url).toBe(SITE);
    expect(embed.description).toContain(SITE);
    for (const sub of CWL_SUBCOMMANDS.filter((s) => s !== 'help')) expect(embed.description).toContain(`/cwl ${sub}`);
    expect(embed.footer?.text).toContain(DATA_CREDITS_LONG);
    expect(ctx.pending).toHaveLength(0);
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('a data command answers inline (type 4) from the snapshot', async () => {
    const snapshot = fakeSnapshot([
      { tag: '#JPYJVQYG', name: 'Lord Thanatos', xTriple: 0.85 },
      { tag: '#L2J0J28L', name: 'Ciribaski', xTriple: 0.86 },
    ]);
    const { app, env, mock } = setup({ routes: { [SNAPSHOT_URL]: () => jsonResponse(snapshot) } });
    const ctx = fakeCtx();
    const res = await app.fetch(await signedRequest(keys, commandInteraction('leaderboard', [{ name: 'scope', type: 3, value: 'season' }])), env, ctx);
    const body = await readJson<{ type: number; data: MessagePayload }>(res);
    expect(body.type).toBe(4);
    expect(body.data.embeds?.[0]?.title).toBe('Leaderboard — This season');
    expect(body.data.embeds?.[0]?.description).toMatch(/1 Ciribaski/);
    expect(ctx.pending).toHaveLength(0);
    expect(patchCalls(mock)).toHaveLength(0);
  });

  it('a slow snapshot turns a data command into a deferred reply, then PATCHes @original', async () => {
    const snapshot = fakeSnapshot([{ tag: '#JPYJVQYG', name: 'Lord Thanatos', xTriple: 0.85 }]);
    const slow = () => new Promise<Response>((resolve) => setTimeout(() => resolve(jsonResponse(snapshot)), 40));
    const { app, env, mock } = setup({ routes: { [SNAPSHOT_URL]: slow }, fastTimeoutMs: 5 });
    const ctx = fakeCtx();
    const interaction = commandInteraction('leaderboard');
    const res = await app.fetch(await signedRequest(keys, interaction), env, ctx);
    expect(await readJson(res)).toEqual({ type: 5 });
    expect(ctx.pending).toHaveLength(1);
    await ctx.flush();
    const [patch] = patchCalls(mock);
    expect(patch?.url).toBe(`https://discord.com/api/v10/webhooks/${APP_ID}/${interaction.token}/messages/@original`);
    expect(patch?.headers['content-type']).toBe('application/json');
    const body = patch?.body as MessagePayload;
    expect(body.embeds?.[0]?.title).toBe('Leaderboard — Recent (last 3 seasons)');
    expect(body.embeds?.[0]?.url).toBe(SITE);
    expect(body.flags).toBeUndefined();
  });

  it('private:true → ephemeral deferral; the edit never carries the ephemeral flag', async () => {
    const snapshot = fakeSnapshot([{ tag: '#JPYJVQYG', name: 'Lord Thanatos' }]);
    const slow = () => new Promise<Response>((resolve) => setTimeout(() => resolve(jsonResponse(snapshot)), 40));
    const { app, env, mock } = setup({ routes: { [SNAPSHOT_URL]: slow }, fastTimeoutMs: 5 });
    const ctx = fakeCtx();
    const interaction = commandInteraction('standings', [{ name: 'private', type: 5, value: true }]);
    const res = await app.fetch(await signedRequest(keys, interaction), env, ctx);
    expect(await readJson(res)).toEqual({ type: 5, data: { flags: 64 } });
    await ctx.flush();
    expect(patchCalls(mock)).toHaveLength(1);
    expect((patchCalls(mock)[0]?.body as MessagePayload).flags).toBeUndefined();
  });

  it('private:true on an inline reply sets the ephemeral flag', async () => {
    const { app, env } = setup({ routes: { [SNAPSHOT_URL]: () => jsonResponse(fakeSnapshot([{ tag: '#JPYJVQYG', name: 'Lord Thanatos' }])) } });
    const res = await app.fetch(await signedRequest(keys, commandInteraction('flags', [{ name: 'private', type: 5, value: true }])), env, fakeCtx());
    const body = await readJson<{ type: number; data: MessagePayload }>(res);
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
  });

  it('the snapshot being down gives a friendly inline message', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { app, env } = setup({ routes: { [SNAPSHOT_URL]: () => new Response('down', { status: 503 }) } });
    const res = await app.fetch(await signedRequest(keys, commandInteraction('standings')), env, fakeCtx());
    const body = await readJson<{ type: number; data: MessagePayload }>(res);
    expect(body.type).toBe(4);
    expect(body.data.embeds?.[0]?.description).toContain('Stats are unavailable right now');
  });

  it('a slow handler is deferred and its result delivered by PATCH', async () => {
    const registry = new CommandRegistry().register('war', {
      run: () => new Promise<MessagePayload>((resolve) => setTimeout(() => resolve({ embeds: [{ title: 'Round 6' }] }), 30)),
    });
    const { app, env, mock } = setup({ registry });
    const ctx = fakeCtx();
    const res = await app.fetch(await signedRequest(keys, commandInteraction('war')), env, ctx);
    expect(await readJson(res)).toEqual({ type: 5 });
    expect(patchCalls(mock)).toHaveLength(0);
    await ctx.flush();
    expect((patchCalls(mock)[0]?.body as MessagePayload).embeds?.[0]?.title).toBe('Round 6');
  });

  it('a fast handler that runs long is deferred automatically', async () => {
    const handler: CommandHandler = {
      fast: true,
      run: () => new Promise((resolve) => setTimeout(() => resolve({ content: 'late but fine' }), 60)),
    };
    const { app, env, mock } = setup({ registry: new CommandRegistry().register('plan', handler), fastTimeoutMs: 10 });
    const ctx = fakeCtx();
    const res = await app.fetch(await signedRequest(keys, commandInteraction('plan')), env, ctx);
    expect(await readJson(res)).toEqual({ type: 5 });
    await ctx.flush();
    expect((patchCalls(mock)[0]?.body as MessagePayload).content).toBe('late but fine');
  });

  it('a failing deferred handler gets a friendly PATCH and a console.error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const registry = new CommandRegistry().register('review', {
      run: async () => {
        throw new Error('model exploded');
      },
    });
    const { app, env, mock } = setup({ registry });
    const ctx = fakeCtx();
    await app.fetch(await signedRequest(keys, commandInteraction('review')), env, ctx);
    await ctx.flush();
    const body = patchCalls(mock)[0]?.body as MessagePayload;
    expect(body.embeds?.[0]?.title).toBe('Something went wrong');
    expect(JSON.stringify(body)).not.toContain('model exploded');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('/cwl review failed'), expect.any(Error));
  });

  it('a UserError is shown as-is and not logged as an error', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const registry = new CommandRegistry().register('player', {
      run: async (ctx) => {
        throw new UserError(`No player matches "${ctx.getString('player')}".`);
      },
    });
    const { app, env, mock } = setup({ registry });
    const ctx = fakeCtx();
    await app.fetch(await signedRequest(keys, commandInteraction('player', [{ name: 'player', type: 3, value: 'nobody' }])), env, ctx);
    await ctx.flush();
    expect((patchCalls(mock)[0]?.body as MessagePayload).embeds?.[0]?.description).toBe('No player matches "nobody".');
    expect(error).not.toHaveBeenCalled();
  });

  it('a failing fast handler answers inline with a private error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const registry = new CommandRegistry().register('help', {
      fast: true,
      run: () => {
        throw new Error('sync throw');
      },
    });
    const { app, env } = setup({ registry });
    const res = await app.fetch(await signedRequest(keys, commandInteraction('help')), env, fakeCtx());
    const body = await readJson<{ type: number; data: MessagePayload }>(res);
    expect(body.type).toBe(4);
    expect(body.data.embeds?.[0]?.title).toBe('Something went wrong');
  });

  it('a hung handler times out with a "took too long" edit', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const registry = new CommandRegistry().register('strategy', { run: () => new Promise<MessagePayload>(() => {}) });
    const { app, env, mock } = setup({ registry, handlerTimeoutMs: 20 });
    const ctx = fakeCtx();
    await app.fetch(await signedRequest(keys, commandInteraction('strategy')), env, ctx);
    await ctx.flush();
    expect((patchCalls(mock)[0]?.body as MessagePayload).embeds?.[0]?.title).toBe('That took too long');
    expect(error).toHaveBeenCalled();
  });

  it('falls back to an error edit when Discord rejects the payload', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let attempt = 0;
    const registry = new CommandRegistry().register('war', { run: async () => ({ embeds: [{ title: 'x', url: 'not a url' }] }) });
    const { app, env, mock } = setup({
      registry,
      routes: { [WEBHOOK_PREFIX]: () => (attempt++ === 0 ? jsonResponse({ code: 50035, message: 'Invalid Form Body' }, 400) : okPatch()) },
    });
    const ctx = fakeCtx();
    await app.fetch(await signedRequest(keys, commandInteraction('war')), env, ctx);
    await ctx.flush();
    const patches = patchCalls(mock);
    expect(patches).toHaveLength(2);
    expect(JSON.stringify(patches[1]?.body)).toContain("couldn't display");
  });

  it('unknown subcommands and commands get a helpful private reply', async () => {
    const { app, env } = setup();
    const res = await app.fetch(await signedRequest(keys, commandInteraction('dance')), env, fakeCtx());
    const body = await readJson<{ type: number; data: MessagePayload }>(res);
    expect(body.type).toBe(4);
    expect(body.data.flags).toBe(64);
    expect(body.data.content).toContain('/cwl help');
    const other = await app.fetch(await signedRequest(keys, commandInteraction('help', [], 'oldcmd')), env, fakeCtx());
    expect((await readJson<{ data: MessagePayload }>(other)).data.content).toContain('/oldcmd');
  });

  it('every subcommand has a handler in the default registry', () => {
    const registry = createDefaultRegistry();
    expect(registry.subcommands.sort()).toEqual([...CWL_SUBCOMMANDS].sort());
  });
});

describe('autocomplete', () => {
  const players = [
    { tag: '#JPYJVQYG', name: 'Lord Thanatos', xTriple: 0.95 },
    { tag: '#2QYRLL0C', name: 'ThanatosKorgano', inCurrentRoster: false, xTriple: 0.6 },
    { tag: '#9VGPL8QJ', name: 'Captain Hook', xTriple: 0.7 },
    ...Array.from({ length: 40 }, (_, i) => ({ tag: `#P${String(i).padStart(3, '0')}`, name: `Alt ${i}`, xTriple: i / 100 })),
  ];

  it('answers type 8 with player choices from the snapshot', async () => {
    const { app, env, mock } = setup({ routes: { [SNAPSHOT_URL]: () => jsonResponse(fakeSnapshot(players)) } });
    const res = await app.fetch(await signedRequest(keys, autocompleteInteraction('player', 'player', 'THANA')), env, fakeCtx());
    const body = await readJson<{ type: number; data: { choices: { name: string; value: string }[] } }>(res);
    expect(body.type).toBe(8);
    expect(body.data.choices.map((c) => c.value)).toEqual(['#JPYJVQYG', '#2QYRLL0C']);
    expect(body.data.choices[0]?.name).toBe('Lord Thanatos · TH19 · #JPYJVQYG');
    expect(mock.calls.filter((c) => c.url === SNAPSHOT_URL)).toHaveLength(1);
  });

  it('caps choices at 25 and serves repeated keystrokes from the cache', async () => {
    const { app, env, mock } = setup({ routes: { [SNAPSHOT_URL]: () => jsonResponse(fakeSnapshot(players)) } });
    for (const typed of ['', 'a', 'al']) {
      const res = await app.fetch(await signedRequest(keys, autocompleteInteraction('flags', 'player', typed)), env, fakeCtx());
      const { data } = await readJson<{ data: { choices: unknown[] } }>(res);
      expect(data.choices).toHaveLength(25);
    }
    expect(mock.calls.filter((c) => c.url === SNAPSHOT_URL)).toHaveLength(1);
  });

  it('returns no choices when the snapshot is unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { app, env } = setup({ routes: { [SNAPSHOT_URL]: () => new Response('down', { status: 503 }) } });
    const res = await app.fetch(await signedRequest(keys, autocompleteInteraction('player', 'player', 'lord')), env, fakeCtx());
    expect(await readJson(res)).toEqual({ type: 8, data: { choices: [] } });
  });

  it('returns no choices for options without a provider', async () => {
    const { app, env, mock } = setup();
    const res = await app.fetch(await signedRequest(keys, autocompleteInteraction('war', 'round', '3')), env, fakeCtx());
    expect(await readJson(res)).toEqual({ type: 8, data: { choices: [] } });
    expect(mock.fetch).not.toHaveBeenCalled();
  });

  it('gives up on a slow provider within the budget', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = new CommandRegistry().autocomplete('player.player', () => new Promise(() => {}));
    const mock = mockFetch();
    const app = createWorker({ registry, fetchImpl: mock.fetch, autocompleteTimeoutMs: 30 });
    const started = Date.now();
    const res = await app.fetch(await signedRequest(keys, autocompleteInteraction('player', 'player', 'x')), makeEnv(keys), fakeCtx());
    expect(await readJson(res)).toEqual({ type: 8, data: { choices: [] } });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
