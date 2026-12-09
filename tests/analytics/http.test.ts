/**
 * src/core/sources/http.ts — getJson error reasons and retry timing (lives with the core tests).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorReason, getJson, HttpError, MAX_RETRY_AFTER_MS, retryDelayMs } from '../../src/core/sources/http';

const TOKEN = 'Bearer secret-token-123';

afterEach(() => {
  vi.useRealTimers();
});

describe('getJson error messages', () => {
  it("names the official API's reason (e.g. accessDenied.invalidIp) without leaking request headers", async () => {
    const body = JSON.stringify({ reason: 'accessDenied.invalidIp', message: 'Invalid authorization: API key does not allow access from IP 203.0.113.7' });
    const fetchImpl = vi.fn(async () => new Response(body, { status: 403, headers: { 'content-type': 'application/json' } }));
    const err = await getJson('https://api.example/v1/clans/%23JYVRY0L', { fetchImpl, headers: { authorization: TOKEN } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    const e = err as HttpError;
    expect(e.status).toBe(403);
    expect(e.message).toBe(
      'GET https://api.example/v1/clans/%23JYVRY0L -> HTTP 403 (accessDenied.invalidIp: Invalid authorization: API key does not allow access from IP 203.0.113.7)',
    );
    expect(e.message).not.toContain('secret-token');
    expect(e.body).toBe(body);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // 403 is not retried
  });

  it('a wrong or revoked token reads differently from a wrong IP', async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ reason: 'accessDenied', message: 'Invalid authorization' }), { status: 403 });
    await expect(getJson('https://api.example/x', { fetchImpl })).rejects.toThrow('-> HTTP 403 (accessDenied: Invalid authorization)');
  });

  it('keeps the bare status when the body is not the API error JSON; truncates long reasons', async () => {
    const html = async () => new Response('<html>Bad gateway</html>', { status: 404 });
    await expect(getJson('https://api.example/x', { fetchImpl: html })).rejects.toThrow(/-> HTTP 404$/);
    expect(errorReason('not json')).toBeUndefined();
    expect(errorReason('{"foo":1}')).toBeUndefined();
    expect(errorReason('"just a string"')).toBeUndefined();
    const long = errorReason(JSON.stringify({ reason: 'x', message: 'y'.repeat(500) }))!;
    expect(long.length).toBe(200);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('getJson retries', () => {
  it('does not sleep after the last attempt (429 with Retry-After: 2, two retries → 3 calls, done after 4 s)', async () => {
    vi.useFakeTimers();
    const calls: number[] = [];
    const start = Date.now();
    const fetchImpl = async () => {
      calls.push(Date.now() - start);
      return new Response('{"reason":"requestThrottled"}', { status: 429, headers: { 'retry-after': '2' } });
    };
    let settled: unknown;
    const p = getJson('https://api.example/x', { fetchImpl, retries: 2 }).catch((e: unknown) => (settled = e));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(calls).toEqual([0, 2_000, 4_000]);
    expect(settled).toBeInstanceOf(HttpError);
    expect((settled as HttpError).message).toContain('HTTP 429 (requestThrottled)');
    await p;
  });

  it('caps Retry-After (a proxy answering 600 must not stall the collector) and falls back to backoff', () => {
    expect(retryDelayMs('600', 0)).toBe(MAX_RETRY_AFTER_MS);
    expect(MAX_RETRY_AFTER_MS).toBe(30_000);
    expect(retryDelayMs('2', 0)).toBe(2_000);
    expect(retryDelayMs(null, 0)).toBe(750);
    expect(retryDelayMs(null, 2)).toBe(3_000);
    expect(retryDelayMs('garbage', 1)).toBe(1_500);
    expect(retryDelayMs('0', 1)).toBe(1_500);
    const now = Date.parse('2026-12-08T12:00:00.000Z');
    expect(retryDelayMs('Tue, 08 Dec 2026 12:00:10 GMT', 0, now)).toBe(10_000);
    expect(retryDelayMs('Tue, 08 Dec 2026 13:00:00 GMT', 0, now)).toBe(MAX_RETRY_AFTER_MS);
    expect(retryDelayMs('Tue, 08 Dec 2026 11:00:00 GMT', 0, now)).toBe(750); // in the past
  });

  it('a 5xx followed by success returns the JSON', async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchImpl = async () => (n++ === 0 ? new Response('oops', { status: 503 }) : new Response('{"ok":true}', { status: 200 }));
    const p = getJson<{ ok: boolean }>('https://api.example/x', { fetchImpl });
    await vi.advanceTimersByTimeAsync(750);
    await expect(p).resolves.toEqual({ ok: true });
  });
});
