import { beforeAll, describe, expect, it } from 'vitest';
import {
  BODY_TOO_LARGE,
  bytesToHex,
  DEFAULT_MAX_BODY_BYTES,
  hexToBytes,
  importPublicKey,
  MAX_TIMESTAMP_SKEW_SECONDS,
  readBodyLimited,
  verifyDiscordRequest,
  verifySignature,
} from '../../src/worker/verify';
import { countingStream, makeKeys, nowSeconds, sign, signedRequest, streamedRequest, type TestKeys } from './helpers';

let keys: TestKeys;
let otherKeys: TestKeys;

beforeAll(async () => {
  keys = await makeKeys();
  otherKeys = await makeKeys();
});

describe('hex helpers', () => {
  it('round-trips bytes', () => {
    const bytes = new Uint8Array([0, 1, 15, 16, 127, 128, 255]);
    expect(bytesToHex(bytes)).toBe('00010f107f80ff');
    expect([...(hexToBytes('00010F107f80ff') ?? [])]).toEqual([...bytes]);
  });

  it('rejects malformed hex and wrong lengths', () => {
    expect(hexToBytes('abc')).toBeUndefined();
    expect(hexToBytes('zz')).toBeUndefined();
    expect(hexToBytes('aabb', 3)).toBeUndefined();
    expect(hexToBytes('aabbcc', 3)).toBeDefined();
  });
});

describe('importPublicKey', () => {
  it('imports and caches a valid raw Ed25519 key', async () => {
    const a = await importPublicKey(keys.publicKeyHex);
    const b = await importPublicKey(keys.publicKeyHex.toUpperCase());
    expect(a).toBeDefined();
    expect(b).toBe(a);
  });

  it('returns undefined for keys that are not 32 bytes of hex', async () => {
    expect(await importPublicKey('not-a-key')).toBeUndefined();
    expect(await importPublicKey('ab'.repeat(31))).toBeUndefined();
  });
});

describe('verifySignature', () => {
  const body = '{"type":1}';

  it('accepts a correct signature', async () => {
    const ts = String(nowSeconds());
    const result = await verifySignature(keys.publicKeyHex, await sign(keys, ts, body), ts, body);
    expect(result).toEqual({ ok: true, body });
  });

  it('rejects a tampered body, another key, and a malformed signature', async () => {
    const ts = String(nowSeconds());
    const signature = await sign(keys, ts, body);
    expect((await verifySignature(keys.publicKeyHex, signature, ts, '{"type":2}')).ok).toBe(false);
    expect((await verifySignature(otherKeys.publicKeyHex, signature, ts, body)).ok).toBe(false);
    expect(await verifySignature(keys.publicKeyHex, 'abcd', ts, body)).toEqual({ ok: false, reason: 'malformed signature' });
    expect(await verifySignature(keys.publicKeyHex, signature.replace(/^./, 'g'), ts, body)).toEqual({ ok: false, reason: 'malformed signature' });
  });

  it('rejects a signature made for a different timestamp', async () => {
    const ts = nowSeconds();
    const signature = await sign(keys, String(ts), body);
    expect((await verifySignature(keys.publicKeyHex, signature, String(ts - 1), body)).ok).toBe(false);
  });

  it('enforces the 5-minute timestamp window in both directions', async () => {
    const now = 1_765_000_000_000;
    const at = (offsetSeconds: number) => String(now / 1000 + offsetSeconds);
    const check = async (offset: number) => {
      const ts = at(offset);
      return verifySignature(keys.publicKeyHex, await sign(keys, ts, body), ts, body, { now });
    };
    expect(MAX_TIMESTAMP_SKEW_SECONDS).toBe(300);
    expect((await check(-300)).ok).toBe(true);
    expect(await check(-301)).toEqual({ ok: false, reason: 'stale timestamp' });
    expect(await check(301)).toEqual({ ok: false, reason: 'stale timestamp' });
  });

  it('rejects missing or non-numeric timestamps', async () => {
    expect(await verifySignature(keys.publicKeyHex, 'ab', null, body)).toEqual({ ok: false, reason: 'missing signature headers' });
    expect(await verifySignature(keys.publicKeyHex, 'ab', '12abc', body)).toEqual({ ok: false, reason: 'malformed timestamp' });
  });

  it('reports a misconfigured public key', async () => {
    const ts = String(nowSeconds());
    expect(await verifySignature('xyz', await sign(keys, ts, body), ts, body)).toEqual({ ok: false, reason: 'invalid public key' });
  });
});

describe('verifyDiscordRequest', () => {
  it('reads the headers and the raw body', async () => {
    const result = await verifyDiscordRequest(await signedRequest(keys, { type: 1 }), keys.publicKeyHex);
    expect(result).toEqual({ ok: true, body: '{"type":1}' });
  });

  it('rejects requests without signature headers', async () => {
    const request = new Request('https://bot.example/', { method: 'POST', body: '{}' });
    expect(await verifyDiscordRequest(request, keys.publicKeyHex)).toEqual({ ok: false, reason: 'missing signature headers' });
  });
});

describe('verifyDiscordRequest: headers before the body, body read with a cap', () => {
  const CHUNK = 64 * 1024;

  it('rejects stale or malformed headers without pulling the body (no Content-Length)', async () => {
    for (const [signature, timestamp, reason] of [
      ['x', 'y', 'malformed timestamp'],
      ['ab'.repeat(64), '1', 'stale timestamp'],
      ['not-hex', String(nowSeconds()), 'malformed signature'],
    ] as const) {
      const body = countingStream(8 * 1024 * 1024, CHUNK);
      const request = streamedRequest(body.stream, { 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp });
      expect(request.headers.get('content-length')).toBeNull();
      expect(await verifyDiscordRequest(request, keys.publicKeyHex)).toEqual({ ok: false, reason });
      // A ReadableStream may pull one chunk ahead on its own; never more.
      expect(body.pulled(), reason).toBeLessThanOrEqual(CHUNK);
    }
  });

  it('stops reading a streamed body past the cap (well-formed headers, 10 MB)', async () => {
    const body = countingStream(10 * 1024 * 1024, CHUNK);
    const request = streamedRequest(body.stream, { 'x-signature-ed25519': 'ab'.repeat(64), 'x-signature-timestamp': String(nowSeconds()) });
    expect(await verifyDiscordRequest(request, keys.publicKeyHex)).toEqual({ ok: false, reason: BODY_TOO_LARGE });
    expect(body.pulled()).toBeLessThanOrEqual(DEFAULT_MAX_BODY_BYTES + 2 * CHUNK);
    // A custom cap applies too.
    const small = countingStream(64 * 1024, 1024);
    const req2 = streamedRequest(small.stream, { 'x-signature-ed25519': 'ab'.repeat(64), 'x-signature-timestamp': String(nowSeconds()) });
    expect(await verifyDiscordRequest(req2, keys.publicKeyHex, { maxBodyBytes: 4096 })).toEqual({ ok: false, reason: BODY_TOO_LARGE });
    expect(small.pulled()).toBeLessThanOrEqual(4096 + 2 * 1024);
  });

  it('verifies a signed streamed body against its raw bytes (multi-byte UTF-8 split across chunks)', async () => {
    const text = JSON.stringify({ type: 1, name: 'Asya Hunları ★ 漢字' });
    const ts = String(nowSeconds());
    const signature = await sign(keys, ts, text);
    const bytes = new TextEncoder().encode(text);
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(offset, offset + 7)); // splits multi-byte characters
        offset += 7;
      },
    });
    const request = streamedRequest(stream, { 'x-signature-ed25519': signature, 'x-signature-timestamp': ts });
    expect(await verifyDiscordRequest(request, keys.publicKeyHex)).toEqual({ ok: true, body: text });
  });

  it('readBodyLimited: an empty body is fine', async () => {
    const read = await readBodyLimited(new Request('https://bot.example/', { method: 'POST' }), 10);
    expect(read).toEqual({ ok: true, bytes: new Uint8Array(0) });
  });
});
