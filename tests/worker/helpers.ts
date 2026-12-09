/** Shared helpers for the Worker tests: Ed25519 keys, signed requests, a fake ExecutionContext, fetch mocks. */
import { vi } from 'vitest';
import type { Snapshot } from '../../src/core/analytics/types';
import type { FetchLike } from '../../src/core/sources/http';
import type { Interaction, InteractionOption } from '../../src/worker/discord';
import type { Env, ExecutionContext } from '../../src/worker/env';
import { bytesToHex } from '../../src/worker/verify';

export const APP_ID = '111122223333444455';
export const SITE = 'https://example.test/cwl/';
export const SNAPSHOT_URL = `${SITE}data/snapshot.json`;
export const WEBHOOK_PREFIX = `https://discord.com/api/v10/webhooks/${APP_ID}/`;

export interface TestKeys {
  privateKey: CryptoKey;
  publicKeyHex: string;
}

/** Fresh Ed25519 key pair; the public key is exported raw as hex, like the Developer Portal shows it. */
export async function makeKeys(): Promise<TestKeys> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
  return { privateKey: pair.privateKey, publicKeyHex: bytesToHex(raw) };
}

export async function sign(keys: TestKeys, timestamp: string, body: string): Promise<string> {
  const signature = await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(timestamp + body));
  return bytesToHex(signature);
}

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** A POST signed exactly like Discord signs interactions. */
export async function signedRequest(
  keys: TestKeys,
  body: unknown,
  opts: { timestamp?: number; path?: string; signature?: string } = {},
): Promise<Request> {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const timestamp = String(opts.timestamp ?? nowSeconds());
  const signature = opts.signature ?? (await sign(keys, timestamp, text));
  return new Request(`https://bot.example${opts.path ?? '/interactions'}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp },
    body: text,
  });
}

/**
 * A body stream of `total` bytes in `chunk`-sized pieces that counts what was pulled from it (how much a reader
 * actually consumed, plus at most one chunk a ReadableStream queues ahead).
 */
export function countingStream(total: number, chunk: number): { stream: ReadableStream<Uint8Array>; pulled(): number } {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) {
        controller.close();
        return;
      }
      const size = Math.min(chunk, total - pulled);
      pulled += size;
      controller.enqueue(new Uint8Array(size).fill(0x7b));
    },
  });
  return { stream, pulled: () => pulled };
}

/** A POST whose body is a stream (no Content-Length header), like a chunked upload. */
export function streamedRequest(body: ReadableStream<Uint8Array>, headers: Record<string, string>, path = '/interactions'): Request {
  return new Request(`https://bot.example${path}`, { method: 'POST', headers, body, duplex: 'half' } as RequestInit & { duplex: 'half' });
}

export function makeEnv(keys: TestKeys, extra: Partial<Env> = {}): Env {
  return { DISCORD_PUBLIC_KEY: keys.publicKeyHex, DISCORD_APPLICATION_ID: APP_ID, SITE_URL: SITE, ...extra };
}

export interface FakeContext extends ExecutionContext {
  pending: Promise<unknown>[];
  /** Await everything passed to waitUntil. */
  flush(): Promise<void>;
}

export function fakeCtx(): FakeContext {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    waitUntil: (p) => {
      pending.push(p);
    },
    passThroughOnException: () => {},
    flush: async () => {
      await Promise.all(pending);
    },
  };
}

let sequence = 0;

/** APPLICATION_COMMAND interaction for `/cwl <subcommand> ...options`. */
export function commandInteraction(subcommand: string, options: InteractionOption[] = [], commandName = 'cwl'): Interaction {
  sequence++;
  return {
    id: `90000${sequence}`,
    application_id: APP_ID,
    type: 2,
    token: `interaction-token-${sequence}`,
    version: 1,
    guild_id: '1',
    channel_id: '2',
    member: { user: { id: '3', username: 'lord.thanatos' } },
    data: { id: '42', name: commandName, type: 1, options: [{ name: subcommand, type: 1, options }] },
  };
}

/** APPLICATION_COMMAND_AUTOCOMPLETE interaction with `option` focused. */
export function autocompleteInteraction(subcommand: string, option: string, value: string, others: InteractionOption[] = []): Interaction {
  return { ...commandInteraction(subcommand, [...others, { name: option, type: 3, value, focused: true }]), type: 4 };
}

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;

/** fetch mock that routes by URL prefix (first match wins) and records every call. Unrouted → 404. */
export function mockFetch(routes: Record<string, Route> = {}) {
  const calls: RecordedCall[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    calls.push({ url, method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    for (const [prefix, route] of Object.entries(routes)) if (url.startsWith(prefix)) return route(url, init);
    return new Response('not found', { status: 404 });
  });
  return { fetch, calls };
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

export interface FakePlayer {
  tag: string;
  name: string;
  th?: number;
  inCurrentRoster?: boolean;
  xTriple?: number;
}

/** Minimal object that passes the loader's snapshot validation (only `players` is populated). */
export function fakeSnapshot(players: FakePlayer[]): Snapshot {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-08T12:00:00.000Z',
    players: players.map((p) => ({
      tag: p.tag,
      name: p.name,
      th: p.th ?? 19,
      inCurrentRoster: p.inCurrentRoster ?? true,
      rating: { xTriple: p.xTriple ?? 0.5 },
    })),
  } as unknown as Snapshot;
}

export const noSleep = async (): Promise<void> => {};
