/**
 * Discord interaction request verification: Ed25519 signature over `timestamp + rawBody`, plus a
 * timestamp freshness check against replays.
 * https://discord.com/developers/docs/interactions/overview#setting-up-an-endpoint-validating-security-request-headers
 *
 * Order matters for unauthenticated traffic: the headers (timestamp format and window, signature format, public
 * key) are checked BEFORE the body is touched, and the body is then read as a stream with a byte cap
 * ({@link DEFAULT_MAX_BODY_BYTES}), so neither a junk request nor a huge or never-ending body (no Content-Length)
 * can make the Worker buffer megabytes before it is rejected.
 */

/** Requests whose X-Signature-Timestamp is further than this from "now" are rejected. */
export const MAX_TIMESTAMP_SKEW_SECONDS = 5 * 60;

/**
 * Bodies larger than this are rejected without being read in full. Discord interaction payloads (command and
 * autocomplete) are a few KB; 128 KiB leaves ample headroom (e.g. a member with hundreds of roles).
 */
export const DEFAULT_MAX_BODY_BYTES = 128 * 1024;

export const SIGNATURE_HEADER = 'x-signature-ed25519';
export const TIMESTAMP_HEADER = 'x-signature-timestamp';

/** {@link VerifyResult} reason when the body is larger than the cap (answer 413). */
export const BODY_TOO_LARGE = 'body too large';
/** {@link VerifyResult} reason when the body stream failed while being read (answer 400). */
export const BODY_UNREADABLE = 'unreadable body';

export type VerifyResult = { ok: true; body: string } | { ok: false; reason: string };

export interface VerifyOptions {
  /** Current time in ms since epoch (default: Date.now()). */
  now?: number;
  /** Allowed clock distance in seconds (default {@link MAX_TIMESTAMP_SKEW_SECONDS}). */
  maxSkewSeconds?: number;
  /** {@link verifyDiscordRequest}: read at most this many body bytes (default {@link DEFAULT_MAX_BODY_BYTES}). */
  maxBodyBytes?: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Imported keys by hex. Only resolved CryptoKeys are cached (never promises shared across requests). */
const keyCache = new Map<string, CryptoKey>();

/** Decode hex into bytes. Returns undefined for malformed hex or a length other than `expectedBytes`. */
export function hexToBytes(hex: string, expectedBytes?: number): Uint8Array<ArrayBuffer> | undefined {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) return undefined;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) return undefined;
  return bytes;
}

/** Encode bytes as lowercase hex. */
export function bytesToHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (const b of view) out += b.toString(16).padStart(2, '0');
  return out;
}

/** Import a raw 32-byte Ed25519 public key given as hex (cached). Undefined if the key is malformed. */
export async function importPublicKey(publicKeyHex: string): Promise<CryptoKey | undefined> {
  const hex = publicKeyHex.trim().toLowerCase();
  const cached = keyCache.get(hex);
  if (cached) return cached;
  const raw = hexToBytes(hex, 32);
  if (!raw) return undefined;
  try {
    const key = await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
    keyCache.set(hex, key);
    return key;
  } catch {
    return undefined;
  }
}

type CheckedHeaders = { ok: true; key: CryptoKey; signature: Uint8Array<ArrayBuffer>; timestamp: string } | { ok: false; reason: string };

/** Everything that can be checked without the body: header presence and format, freshness, the public key. */
async function checkHeaders(
  publicKeyHex: string,
  signatureHex: string | null | undefined,
  timestamp: string | null | undefined,
  opts: VerifyOptions,
): Promise<CheckedHeaders> {
  if (!signatureHex || !timestamp) return { ok: false, reason: 'missing signature headers' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'malformed timestamp' };
  const nowSeconds = (opts.now ?? Date.now()) / 1000;
  const maxSkew = opts.maxSkewSeconds ?? MAX_TIMESTAMP_SKEW_SECONDS;
  if (Math.abs(nowSeconds - Number(timestamp)) > maxSkew) return { ok: false, reason: 'stale timestamp' };
  const signature = hexToBytes(signatureHex, 64);
  if (!signature) return { ok: false, reason: 'malformed signature' };
  const key = await importPublicKey(publicKeyHex);
  if (!key) return { ok: false, reason: 'invalid public key' };
  return { ok: true, key, signature, timestamp };
}

/** Ed25519 check of `timestamp + body` (raw bytes, exactly as received). */
async function signatureMatches(checked: Extract<CheckedHeaders, { ok: true }>, body: Uint8Array): Promise<boolean> {
  const ts = encoder.encode(checked.timestamp);
  const message = new Uint8Array(ts.length + body.length);
  message.set(ts, 0);
  message.set(body, ts.length);
  try {
    return await crypto.subtle.verify('Ed25519', checked.key, checked.signature, message);
  } catch {
    return false;
  }
}

/**
 * Verify a Discord signature for an already-read body.
 * @param publicKeyHex application public key (Developer Portal → General Information → Public Key)
 * @param signatureHex value of the X-Signature-Ed25519 header
 * @param timestamp value of the X-Signature-Timestamp header (Unix seconds)
 * @param body the raw request body, exactly as received
 */
export async function verifySignature(
  publicKeyHex: string,
  signatureHex: string | null | undefined,
  timestamp: string | null | undefined,
  body: string,
  opts: VerifyOptions = {},
): Promise<VerifyResult> {
  const checked = await checkHeaders(publicKeyHex, signatureHex, timestamp, opts);
  if (!checked.ok) return checked;
  return (await signatureMatches(checked, encoder.encode(body))) ? { ok: true, body } : { ok: false, reason: 'bad signature' };
}

type BodyRead = { ok: true; bytes: Uint8Array } | { ok: false; reason: typeof BODY_TOO_LARGE | typeof BODY_UNREADABLE };

/**
 * Read a request body as a stream, giving up (and cancelling the stream) as soon as more than `maxBytes` arrived:
 * a body without Content-Length can't make the Worker buffer more than `maxBytes` + one chunk.
 */
export async function readBodyLimited(request: Request, maxBytes: number = DEFAULT_MAX_BODY_BYTES): Promise<BodyRead> {
  const stream = request.body;
  if (!stream) return { ok: true, bytes: new Uint8Array(0) };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk: Uint8Array = typeof value === 'string' ? encoder.encode(value) : value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
      total += chunk.byteLength;
      if (total > maxBytes) {
        // Don't wait for the cancellation: the rest of the body is never pulled.
        reader.cancel().catch(() => {});
        return { ok: false, reason: BODY_TOO_LARGE };
      }
      chunks.push(chunk);
    }
  } catch {
    return { ok: false, reason: BODY_UNREADABLE };
  }
  if (chunks.length === 1) return { ok: true, bytes: chunks[0]! };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes };
}

/**
 * Verify a Discord request: the signature headers first (a malformed, stale or missing header is rejected without
 * reading the body), then the body — read with a byte cap ({@link VerifyOptions.maxBodyBytes}; reason
 * {@link BODY_TOO_LARGE} above it) — is checked against the signature as raw bytes and decoded as UTF-8.
 */
export async function verifyDiscordRequest(request: Request, publicKeyHex: string, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const checked = await checkHeaders(publicKeyHex, request.headers.get(SIGNATURE_HEADER), request.headers.get(TIMESTAMP_HEADER), opts);
  if (!checked.ok) return checked;
  const read = await readBodyLimited(request, opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  if (!read.ok) return read;
  if (!(await signatureMatches(checked, read.bytes))) return { ok: false, reason: 'bad signature' };
  return { ok: true, body: decoder.decode(read.bytes) };
}
