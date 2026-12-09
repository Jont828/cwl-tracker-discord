/** Minimal fetch-JSON helper with timeout + retries, usable in Node, Workers, and browsers. */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class HttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface GetJsonOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
  fetchImpl?: FetchLike;
  /** Return undefined instead of throwing on 404. */
  allow404?: boolean;
}

/** Longest wait honoured from a Retry-After header (a proxy answering "600" must not stall the collector for 30 min). */
export const MAX_RETRY_AFTER_MS = 30_000;
/** Most characters of the API's error reason/message appended to an HttpError message. */
const MAX_REASON_CHARS = 200;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The API's own explanation from an error body, e.g. the official API's
 * `{"reason":"accessDenied.invalidIp","message":"Invalid authorization: API key does not allow access from IP …"}`
 * → "accessDenied.invalidIp: Invalid authorization: …" (truncated). Undefined when the body is not such JSON.
 * Only the response body is read — never the request headers (they carry the Bearer token).
 */
export function errorReason(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const { reason, message } = parsed as { reason?: unknown; message?: unknown };
  const parts = [reason, message].filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
  if (!parts.length) return undefined;
  const text = parts.join(': ').replace(/\s+/g, ' ');
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
}

/**
 * Wait before retrying a 429/5xx: the Retry-After header (seconds or an HTTP date) capped at MAX_RETRY_AFTER_MS,
 * else exponential backoff (750 ms · 2^attempt).
 */
export function retryDelayMs(retryAfter: string | null, attempt: number, now = Date.now()): number {
  const backoff = 750 * 2 ** attempt;
  if (!retryAfter) return backoff;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(retryAfter);
  if (Number.isFinite(at) && at > now) return Math.min(at - now, MAX_RETRY_AFTER_MS);
  return backoff;
}

export async function getJson<T>(url: string, opts: GetJsonOptions = {}): Promise<T | undefined> {
  const { headers = {}, timeoutMs = 30_000, retries = 2, fetchImpl = fetch, allow404 = false } = opts;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        headers: { accept: 'application/json', ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 404 && allow404) return undefined;
      if (res.ok) return (await res.json()) as T;
      const body = await res.text().catch(() => '');
      const reason = errorReason(body);
      const err = new HttpError(`GET ${url} -> HTTP ${res.status}${reason ? ` (${reason})` : ''}`, res.status, url, body.slice(0, 500));
      // Retry only transient failures; never sleep after the last attempt.
      if (res.status === 429 || res.status >= 500) {
        lastErr = err;
        if (attempt < retries) await sleep(retryDelayMs(res.headers.get('retry-after'), attempt));
        continue;
      }
      throw err;
    } catch (e) {
      if (e instanceof HttpError && !(e.status === 429 || e.status >= 500)) throw e;
      lastErr = e;
      if (attempt < retries) await sleep(750 * 2 ** attempt);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
