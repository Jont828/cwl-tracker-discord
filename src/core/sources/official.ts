/**
 * Official Clash of Clans API client (https://developer.clashofclans.com).
 *
 * API keys are locked to IP addresses. For GitHub Actions / Cloudflare Workers (no fixed IP) use the
 * RoyaleAPI proxy: create a key allow-listing the proxy's IP (see docs/SETUP.md) and set
 * baseUrl = https://cocproxy.royaleapi.dev/v1 — requests and responses are otherwise identical.
 */
import type { RawCwlWar, RawLeagueGroup } from '../coc-api-types';
import { normalizeGroup } from '../normalize';
import { encodeTag, isPlaceholderWarTag, normalizeTag } from '../tags';
import type { Season, Tag } from '../types';
import { getJson, type FetchLike } from './http';

export const OFFICIAL_BASE_URL = 'https://api.clashofclans.com/v1';
export const ROYALEAPI_PROXY_BASE_URL = 'https://cocproxy.royaleapi.dev/v1';

export interface OfficialApiOptions {
  token: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  /** Max parallel requests when fetching many wars. */
  concurrency?: number;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

export class OfficialApiClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl?: FetchLike;
  private readonly timeoutMs: number;
  private readonly concurrency: number;

  constructor(opts: OfficialApiOptions) {
    if (!opts.token) throw new Error('OfficialApiClient: token is required');
    this.baseUrl = (opts.baseUrl ?? OFFICIAL_BASE_URL).replace(/\/+$/, '');
    this.headers = { authorization: `Bearer ${opts.token}` };
    this.fetchImpl = opts.fetchImpl;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.concurrency = opts.concurrency ?? 4;
  }

  private get<T>(path: string, allow404 = false): Promise<T | undefined> {
    return getJson<T>(`${this.baseUrl}${path}`, {
      headers: this.headers,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      allow404,
    });
  }

  /** Current CWL league group, or undefined when the clan is not in CWL (404). */
  getLeagueGroupRaw(clanTag: Tag): Promise<RawLeagueGroup | undefined> {
    return this.get<RawLeagueGroup>(`/clans/${encodeTag(clanTag)}/currentwar/leaguegroup`, true);
  }

  getCwlWarRaw(warTag: Tag): Promise<RawCwlWar | undefined> {
    return this.get<RawCwlWar>(`/clanwarleagues/wars/${encodeTag(warTag)}`, true);
  }

  /**
   * Current season with live wars.
   * @param scope 'all' fetches every scheduled war in the group (league-wide data, up to 28 calls);
   *              'ours' stops at our clan's war in each round (fewer calls, used by the bot).
   */
  async getCurrentSeason(clanTag: Tag, scope: 'all' | 'ours' = 'all'): Promise<Season | undefined> {
    const group = await this.getLeagueGroupRaw(clanTag);
    if (!group || !Array.isArray(group.rounds)) return undefined;
    const ours = normalizeTag(clanTag);
    const warsByTag: Record<string, RawCwlWar> = {};
    const roundTags = group.rounds.map((r) =>
      (r.warTags ?? []).map((t) => (typeof t === 'string' ? t : (t as { tag?: string })?.tag ?? '#0')).filter((t) => !isPlaceholderWarTag(t)),
    );
    if (scope === 'all') {
      const all = roundTags.flat();
      const results = await mapLimit(all, this.concurrency, (t) => this.getCwlWarRaw(t).catch(() => undefined));
      all.forEach((t, i) => {
        const w = results[i];
        if (w) warsByTag[normalizeTag(t)] = w;
      });
    } else {
      // Rounds in parallel, wars within a round sequentially until ours is found.
      await mapLimit(roundTags, this.concurrency, async (tags) => {
        for (const t of tags) {
          const w = await this.getCwlWarRaw(t).catch(() => undefined);
          if (!w) continue;
          if (normalizeTag(w.clan?.tag) === ours || normalizeTag(w.opponent?.tag) === ours) {
            warsByTag[normalizeTag(t)] = w;
            break;
          }
        }
      });
    }
    return normalizeGroup(group, { source: 'official', fetchedAt: new Date().toISOString(), warsByTag });
  }
}
