import { describe, expect, it } from 'vitest';
import {
  autocompleteResponse,
  clampEmbed,
  clampMessage,
  deferredResponse,
  DiscordApiError,
  editOriginal,
  embedLength,
  EmbedBuilder,
  followUp,
  getBooleanOption,
  getFocusedOption,
  getIntegerOption,
  getNumberOption,
  getStringOption,
  Limits,
  prepareMessage,
  resolveCommand,
  truncate,
  truncateMarkdown,
  type Embed,
  type MessagePayload,
} from '../../src/worker/discord';
import { jsonResponse, mockFetch, noSleep } from './helpers';

/** Deterministic PRNG (mulberry32). */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKENS = ['a', 'Lord Thanatos ', ' ', '★', '😀', '漢字', '\n', '_*~', '#12 → #2 ', 'x'.repeat(40)];

/** Random text with balanced ``` blocks (no stray backticks), skewed short with occasional huge strings. */
function randomText(rand: () => number, maxLength: number): string {
  const target = Math.floor(rand() ** 3 * maxLength);
  let s = '';
  while (s.length < target) {
    if (rand() < 0.05) s += `\n\`\`\`\n${'row  1  ★★☆\n'.repeat(1 + Math.floor(rand() * 60))}\`\`\`\n`;
    else s += (TOKENS[Math.floor(rand() * TOKENS.length)] ?? 'a').repeat(1 + Math.floor(rand() * 20));
  }
  return s;
}

function randomPayload(rand: () => number): MessagePayload {
  const embeds: Embed[] = Array.from({ length: Math.floor(rand() * 13) }, () => ({
    ...(rand() < 0.8 ? { title: randomText(rand, 600) } : {}),
    ...(rand() < 0.8 ? { description: randomText(rand, 9000) } : {}),
    ...(rand() < 0.5 ? { footer: { text: randomText(rand, 4000) } } : {}),
    ...(rand() < 0.3 ? { author: { name: randomText(rand, 600) } } : {}),
    ...(rand() < 0.7
      ? { fields: Array.from({ length: Math.floor(rand() * 35) }, () => ({ name: randomText(rand, 500), value: randomText(rand, 2500), inline: rand() < 0.5 })) }
      : {}),
  }));
  return { ...(rand() < 0.6 ? { content: randomText(rand, 4000) } : {}), embeds };
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const fences = (s: string) => s.split('```').length - 1;

/** Assert every Discord limit on a clamped payload. */
function expectWithinLimits(p: MessagePayload): void {
  const texts: string[] = [];
  if (p.content !== undefined) {
    expect(p.content.length).toBeLessThanOrEqual(Limits.content);
    texts.push(p.content);
  }
  expect(p.embeds?.length ?? 0).toBeLessThanOrEqual(Limits.embeds);
  let total = 0;
  for (const e of p.embeds ?? []) {
    expect(e.title?.length ?? 0).toBeLessThanOrEqual(Limits.embedTitle);
    expect(e.description?.length ?? 0).toBeLessThanOrEqual(Limits.embedDescription);
    expect(e.footer?.text.length ?? 0).toBeLessThanOrEqual(Limits.footerText);
    expect(e.author?.name.length ?? 0).toBeLessThanOrEqual(Limits.authorName);
    expect(e.fields?.length ?? 0).toBeLessThanOrEqual(Limits.embedFields);
    for (const f of e.fields ?? []) {
      expect(f.name.length).toBeGreaterThan(0);
      expect(f.value.length).toBeGreaterThan(0);
      expect(f.name.length).toBeLessThanOrEqual(Limits.fieldName);
      expect(f.value.length).toBeLessThanOrEqual(Limits.fieldValue);
      expect(fences(f.value) % 2).toBe(0);
      texts.push(f.name, f.value);
    }
    if (e.description !== undefined) {
      expect(e.description.length).toBeGreaterThan(0);
      expect(fences(e.description) % 2).toBe(0);
    }
    texts.push(e.title ?? '', e.description ?? '', e.footer?.text ?? '', e.author?.name ?? '');
    total += embedLength(e);
  }
  expect(total).toBeLessThanOrEqual(Limits.embedTotal);
  for (const t of texts) expect(LONE_SURROGATE.test(t)).toBe(false);
}

describe('truncate / truncateMarkdown', () => {
  it('leaves short text alone and marks cuts with an ellipsis', () => {
    expect(truncate('hello', 5)).toBe('hello');
    expect(truncate('hello world', 6)).toBe('hello…');
    expect(truncate('hello', 0)).toBe('');
  });

  it('never splits a surrogate pair', () => {
    const cut = truncate('😀'.repeat(10), 6);
    expect(cut.length).toBeLessThanOrEqual(6);
    expect(LONE_SURROGATE.test(cut)).toBe(false);
  });

  it('closes a code block cut in the middle, on a line boundary', () => {
    const table = `Top hitters\n\`\`\`\n${Array.from({ length: 200 }, (_, i) => `#${i + 1}  Player ${i}  93%`).join('\n')}\n\`\`\``;
    const cut = truncateMarkdown(table, 1024);
    expect(cut.length).toBeLessThanOrEqual(1024);
    expect(cut.endsWith('\n…\n```')).toBe(true);
    expect(fences(cut)).toBe(2);
    for (const line of cut.split('\n').slice(2, -2)) expect(line).toMatch(/^#\d+ {2}Player \d+ {2}93%$/);
  });
});

describe('clampEmbed / clampMessage', () => {
  it('enforces per-field limits and replaces empty field text', () => {
    const embed = clampEmbed({
      title: 't'.repeat(300),
      description: 'd'.repeat(5000),
      footer: { text: 'f'.repeat(3000) },
      author: { name: 'a'.repeat(300) },
      fields: Array.from({ length: 30 }, (_, i) => ({ name: i === 0 ? '' : 'n'.repeat(300), value: i === 1 ? '   ' : 'v'.repeat(2000) })),
    });
    expect(embed.title).toHaveLength(256);
    expect(embed.description).toHaveLength(4096);
    expect(embed.footer?.text).toHaveLength(2048);
    expect(embed.author?.name).toHaveLength(256);
    expect(embed.fields).toHaveLength(25);
    expect(embed.fields?.[0]?.name).toBe('​');
    expect(embed.fields?.[1]?.value).toBe('​');
  });

  it('keeps the 6000-character total across embeds, cutting later content first', () => {
    const big: Embed = { title: 'Leaderboard', description: 'x'.repeat(4096), fields: [{ name: 'More', value: 'y'.repeat(1024) }] };
    const out = clampMessage({ embeds: Array.from({ length: 12 }, () => big) });
    expectWithinLimits(out);
    expect(out.embeds?.[0]).toEqual(big);
    expect(out.embeds?.reduce((s, e) => s + embedLength(e), 0)).toBeLessThanOrEqual(6000);
    expect(out.embeds?.length).toBeLessThanOrEqual(2);
  });

  it('never exceeds any limit (seeded fuzz)', () => {
    const rand = prng(20261208);
    for (let i = 0; i < 150; i++) expectWithinLimits(clampMessage(randomPayload(rand)));
  });

  it('prepareMessage disables mentions, adds the ephemeral flag and never sends an empty message', () => {
    expect(prepareMessage({}, { ephemeral: true })).toEqual({ content: 'Nothing to show.', flags: 64, allowed_mentions: { parse: [] } });
    expect(prepareMessage({ content: '@everyone hi', flags: 4 })).toEqual({ content: '@everyone hi', flags: 4, allowed_mentions: { parse: [] } });
    expect(prepareMessage({ embeds: [{ title: '' }] }).content).toBe('Nothing to show.');
  });

  it('EmbedBuilder truncates as it goes and ignores fields beyond 25', () => {
    const b = new EmbedBuilder().setTitle('T'.repeat(500), 'https://example.test/').setColor(1).setFooter('credits').setTimestamp(0);
    for (let i = 0; i < 30; i++) b.addField(`f${i}`, 'v'.repeat(2000), true);
    const embed = b.build();
    expect(b.fieldCount).toBe(25);
    expect(embed.title).toHaveLength(256);
    expect(embed.url).toBe('https://example.test/');
    expect(embed.timestamp).toBe('1970-01-01T00:00:00.000Z');
    expect(embed.fields?.every((f) => f.value.length === 1024 && f.inline)).toBe(true);
  });
});

describe('options', () => {
  it('flattens subcommand groups and subcommands', () => {
    const resolved = resolveCommand({
      id: '1',
      name: 'cwl',
      type: 1,
      options: [{ name: 'admin', type: 2, options: [{ name: 'sync', type: 1, options: [{ name: 'round', type: 4, value: 6 }] }] }],
    });
    expect(resolved).toEqual({ name: 'cwl', group: 'admin', subcommand: 'sync', options: [{ name: 'round', type: 4, value: 6 }] });
    expect(resolveCommand(undefined)).toEqual({ name: '', group: undefined, subcommand: undefined, options: [] });
  });

  it('reads typed values, tolerating autocomplete strings', () => {
    const options = [
      { name: 'player', type: 3, value: 'Lord Thanatos' },
      { name: 'round', type: 4, value: 6 },
      { name: 'typed', type: 4, value: '7', focused: true },
      { name: 'ratio', type: 10, value: 0.5 },
      { name: 'private', type: 5, value: true },
    ];
    expect(getStringOption(options, 'player')).toBe('Lord Thanatos');
    expect(getStringOption(options, 'round')).toBe('6');
    expect(getIntegerOption(options, 'round')).toBe(6);
    expect(getIntegerOption(options, 'typed')).toBe(7);
    expect(getIntegerOption(options, 'player')).toBeUndefined();
    expect(getNumberOption(options, 'ratio')).toBe(0.5);
    expect(getBooleanOption(options, 'private')).toBe(true);
    expect(getBooleanOption(options, 'missing')).toBeUndefined();
    expect(getFocusedOption(options)?.name).toBe('typed');
  });
});

describe('interaction responses', () => {
  it('deferred responses carry the ephemeral flag only when private', () => {
    expect(deferredResponse()).toEqual({ type: 5 });
    expect(deferredResponse(true)).toEqual({ type: 5, data: { flags: 64 } });
  });

  it('autocomplete: at most 25 choices, names/values cut to 100, empty names dropped', () => {
    const choices = [{ name: '', value: 'x' }, ...Array.from({ length: 40 }, (_, i) => ({ name: `${i} ${'n'.repeat(150)}`, value: 'v'.repeat(150) }))];
    const res = autocompleteResponse(choices);
    expect(res.type).toBe(8);
    const data = (res as { data: { choices: { name: string; value: string }[] } }).data;
    expect(data.choices).toHaveLength(25);
    expect(data.choices.every((c) => c.name.length <= 100 && c.value.length <= 100)).toBe(true);
    expect(data.choices[0]?.name.startsWith('0 ')).toBe(true);
  });

  it('autocomplete: values Discord would reject (null, objects, NaN, empty) are dropped, valid ones kept', () => {
    const choices = [
      { name: 'null', value: null },
      { name: 'object', value: {} },
      { name: 'nan', value: Number.NaN },
      { name: 'inf', value: Number.POSITIVE_INFINITY },
      { name: 'empty', value: '' },
      { name: 'tag', value: '#JPYJVQYG' },
      { name: 'round', value: 6 },
    ] as unknown as Parameters<typeof autocompleteResponse>[0];
    const data = (autocompleteResponse(choices) as { data: { choices: { name: string; value: unknown }[] } }).data;
    expect(data.choices).toEqual([
      { name: 'tag', value: '#JPYJVQYG' },
      { name: 'round', value: 6 },
    ]);
  });
});

describe('webhook REST helpers', () => {
  const url = 'https://discord.com/api/v10/webhooks/123/tok/messages/@original';

  it('editOriginal PATCHes @original without the ephemeral flag', async () => {
    const mock = mockFetch({ [url]: () => jsonResponse({ id: 'm1' }) });
    const result = await editOriginal('123', 'tok', { content: 'hi', flags: 64 | 4 }, { fetchImpl: mock.fetch });
    expect(result).toEqual({ id: 'm1' });
    expect(mock.calls).toEqual([{ url, method: 'PATCH', headers: { 'content-type': 'application/json' }, body: { content: 'hi', flags: 4, allowed_mentions: { parse: [] } } }]);
  });

  it('retries 404 (reply not created yet), 429 and 5xx, then succeeds', async () => {
    const statuses = [404, 429, 502, 200];
    const delays: number[] = [];
    const mock = mockFetch({
      [url]: () => {
        const status = statuses.shift() ?? 200;
        return status === 200 ? jsonResponse({ id: 'm' }) : jsonResponse({ retry_after: 0.25 }, status);
      },
    });
    await editOriginal('123', 'tok', { content: 'x' }, { fetchImpl: mock.fetch, sleep: async (ms) => void delays.push(ms) });
    expect(mock.calls).toHaveLength(4);
    expect(delays).toEqual([250, 250, 1000]);
  });

  it('throws DiscordApiError after the retries, without leaking the token', async () => {
    const mock = mockFetch({ [url]: () => new Response('gone', { status: 404 }) });
    const err = await editOriginal('123', 'tok', { content: 'x' }, { fetchImpl: mock.fetch, sleep: noSleep, retries: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DiscordApiError);
    expect((err as DiscordApiError).status).toBe(404);
    expect((err as Error).message).not.toContain('tok');
    expect(mock.calls).toHaveLength(3);
  });

  it('the per-attempt timeout also bounds the body read: an accepted edit whose body never ends still succeeds', async () => {
    const neverEnds = () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'content-type': 'application/json' } });
    const mock = mockFetch({ [url]: neverEnds });
    const started = Date.now();
    await expect(editOriginal('123', 'tok', { content: 'x' }, { fetchImpl: mock.fetch, sleep: noSleep, timeoutMs: 50 })).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(mock.calls).toHaveLength(1);
  });

  it('a deadline cuts attempts short and stops retrying in time', async () => {
    const hang = mockFetch({ [url]: () => new Promise<Response>(() => {}) });
    const started = Date.now();
    const err = await editOriginal('123', 'tok', { content: 'x' }, { fetchImpl: hang.fetch, sleep: noSleep, deadline: Date.now() + 1_400 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DiscordApiError);
    expect((err as Error).message).toMatch(/out of time|timed out/);
    expect(Date.now() - started).toBeLessThan(1_400);
    expect(hang.calls).toHaveLength(1);
  });

  it('does not retry a rejected payload (400)', async () => {
    const mock = mockFetch({ [url]: () => jsonResponse({ code: 50035 }, 400) });
    await expect(editOriginal('123', 'tok', { content: 'x' }, { fetchImpl: mock.fetch, sleep: noSleep })).rejects.toMatchObject({ status: 400 });
    expect(mock.calls).toHaveLength(1);
  });

  it('followUp POSTs a new (optionally ephemeral) message', async () => {
    const mock = mockFetch({ 'https://discord.com/api/v10/webhooks/123/tok?wait=true': () => jsonResponse({ id: 'f1' }) });
    await followUp('123', 'tok', { content: 'more' }, { fetchImpl: mock.fetch, ephemeral: true });
    expect(mock.calls[0]?.method).toBe('POST');
    expect(mock.calls[0]?.body).toEqual({ content: 'more', flags: 64, allowed_mentions: { parse: [] } });
  });
});
