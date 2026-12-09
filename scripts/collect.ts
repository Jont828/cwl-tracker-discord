/**
 * Data collector.
 *
 *   npm run collect                 # incremental: new/unfinished seasons from ClashKing + clan meta + live official API if COC_API_TOKEN set
 *   npm run collect -- --full       # re-fetch every season from ClashKing
 *   npm run collect -- --no-live    # skip the official API even when COC_API_TOKEN is set (ClashKing only)
 *   npm run collect -- --no-meta    # skip the clan meta (member list + current-war pointer)
 *   npm run collect -- --import-dir /path/to/raw   # offline: import ClashKing group_<season>.json files (no meta, no live:
 *                                                  # data/meta.json and data/live.json are left as they are)
 *
 * Env:
 *   COC_API_TOKEN       official API token (optional; enables live in-progress wars)
 *   COC_API_BASE_URL    default https://cocproxy.royaleapi.dev/v1 (RoyaleAPI proxy, needed on CI)
 *   CLASHKING_BASE_URL  default https://api.clashk.ing
 *   GITHUB_OUTPUT       set by GitHub Actions: the run's outcome is appended as step outputs
 *                       (clashking=ok|partial|unavailable|imported, live=yes|no, updated=<seasons rewritten>)
 *
 * Writes data/seasons/<id>.json (ended wars only, committed), data/index.json, data/live.json (current season incl.
 * in-progress wars; not committed) and data/meta.json (ClashKing: the clan's current members + its current-war pointer;
 * not committed). A season file is rewritten only when its content differs from the file as loaded.
 *
 * Every source is best-effort: when ClashKing can't be reached the stored history is kept as is, a warning is printed
 * and the run still fetches the meta and the official API, then exits 0 (one season failing to load doesn't stop the
 * others either). Only local errors (unreadable data files, failed writes) fail the run.
 *
 * Re-fetching: a season is fetched again until ClashKing lists it as ended AND every war in its stored schedule is
 * stored. ClashKing can mark a group ended before it has embedded the last round, so an ended season with wars missing
 * keeps being re-fetched until ENDED_SEASON_GRACE_MS after its last stored war ended. After that the gap is taken as
 * permanent (ClashKing never stored those wars, e.g. 2024-10) and only `--full` retries it.
 */
import { appendFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../src/core/config';
import type { RawLeagueGroup } from '../src/core/coc-api-types';
import { mergeSeasons, normalizeGroup, sameSeason, sortSeasonsChronologically } from '../src/core/normalize';
import { pointerRound, type ClanMeta } from '../src/core/snapshot';
import { ClashKingClient, type ClashKingSeasonSummary } from '../src/core/sources/clashking';
import { OfficialApiClient, ROYALEAPI_PROXY_BASE_URL } from '../src/core/sources/official';
import { isPlaceholderWarTag } from '../src/core/tags';
import type { Season, SeasonIndex, Tag } from '../src/core/types';
import { isEntryPoint } from './lib/entry';
import { buildIndex, loadAllSeasons, saveIndex, saveLive, saveMeta, saveSeason } from './lib/store';

export interface Args {
  full: boolean;
  importDir?: string;
  noLive: boolean;
  noMeta: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { full: false, noLive: false, noMeta: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--full') args.full = true;
    else if (a === '--no-live') args.noLive = true;
    else if (a === '--no-meta') args.noMeta = true;
    else if (a === '--import-dir') {
      const dir = argv[++i];
      if (!dir || dir.startsWith('--')) throw new Error('--import-dir needs a directory');
      args.importDir = dir;
    }
  }
  return args;
}

/** Content fingerprint ignoring fetch timestamps, so unchanged seasons are not rewritten. */
function fingerprint(s: Season): string {
  return JSON.stringify({ ...s, fetchedAt: undefined });
}

/** Keep only ended wars in the committed history; live (preparation/inWar) wars go to data/live.json. */
function endedOnly(s: Season): Season {
  return { ...s, wars: s.wars.filter((w) => w.state === 'warEnded') };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmtTime = (iso: string | undefined) => (iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : '?');
const DAY_MS = 86_400_000;
const roundsLabel = (rounds: number[]) => `round${rounds.length === 1 ? '' : 's'} ${rounds.join(', ')}`;

type Log = (...m: unknown[]) => void;

/**
 * An error's message plus its cause, which is where Node's fetch puts the reason:
 * "fetch failed (connect ECONNREFUSED 127.0.0.1:443)" instead of a bare "fetch failed".
 */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = e.cause as (Error & { code?: string }) | string | undefined;
  const why = cause instanceof Error ? cause.message || cause.code || cause.name : cause ? String(cause) : '';
  return why && !e.message.includes(why) ? `${e.message} (${why})` : e.message;
}

/**
 * The seasons a collect run works on: the stored history plus whatever this run fetched.
 *
 * What gets written is decided against the files as loaded, not against intermediate states of the run: a season
 * that changes and changes back within one run (ClashKing's group is a frozen start-of-season copy, so its clans can
 * disagree with the official API's current ones, which are merged after it) is not rewritten and keeps its old
 * fetchedAt. An unchanged dataset therefore produces byte-identical files and nothing to commit.
 */
export class SeasonSet {
  private readonly byId = new Map<string, Season>();
  private readonly loaded = new Map<string, { season: Season; fp: string }>();
  private readonly touched = new Set<string>();

  constructor(stored: Season[] = []) {
    for (const s of stored) {
      this.byId.set(s.id, s);
      this.loaded.set(s.id, { season: s, fp: fingerprint(s) });
    }
  }

  get size(): number {
    return this.byId.size;
  }

  get(id: string): Season | undefined {
    return this.byId.get(id);
  }

  values(): Season[] {
    return [...this.byId.values()];
  }

  /** Merge a fetched record into the set (ended wars only); returns the record now held for that season. */
  upsert(incoming: Season): Season {
    const existing = this.byId.get(incoming.id) ?? this.values().find((s) => sameSeason(s, incoming));
    const next = endedOnly(existing ? mergeSeasons(existing, incoming) : incoming);
    if (existing && fingerprint(endedOnly(existing)) === fingerprint(next)) return existing;
    if (existing && existing.id !== next.id) this.byId.delete(existing.id);
    this.byId.set(next.id, next);
    this.touched.add(next.id);
    return next;
  }

  /**
   * End of the run: the seasons whose content differs from the files as loaded (the ones to write). A season that
   * ended up as it was loaded gets its loaded record back, so its fetchedAt (and the index) stay unchanged.
   */
  settle(): Season[] {
    const out: Season[] = [];
    for (const id of this.touched) {
      const s = this.byId.get(id);
      if (!s) continue;
      const loaded = this.loaded.get(id);
      if (loaded && loaded.fp === fingerprint(s)) this.byId.set(id, loaded.season);
      else out.push(s);
    }
    this.touched.clear();
    return out;
  }
}

/**
 * How long an ended season whose schedule still has wars that aren't stored keeps being re-fetched, counted from the
 * end of its last stored war. ClashKing usually stores a war 30–75 minutes after it ends; this leaves days of margin
 * before a gap is taken as permanent.
 */
export const ENDED_SEASON_GRACE_MS = 3 * DAY_MS;

/**
 * Wars the season's schedule says exist but that aren't stored: scheduled tags without a stored war, unscheduled
 * ("#0") slots, and whole rounds missing from a schedule shorter than a round robin of its clans (n clans play n - 1
 * rounds of n / 2 wars, n rounds when n is odd).
 */
export function missingWars(season: Pick<Season, 'clans' | 'rounds' | 'wars'>): { count: number; rounds: number[] } {
  const stored = new Set(season.wars.map((w) => w.warTag));
  const rounds = new Set<number>();
  let count = 0;
  season.rounds.forEach((r, i) => {
    for (const tag of r.warTags) {
      if (isPlaceholderWarTag(tag) || !stored.has(tag)) {
        count++;
        rounds.add(i + 1);
      }
    }
  });
  const clans = season.clans.length;
  const expectedRounds = clans < 2 ? 0 : clans % 2 ? clans : clans - 1;
  for (let r = season.rounds.length + 1; r <= expectedRounds; r++) {
    count += Math.floor(clans / 2);
    rounds.add(r);
  }
  return { count, rounds: [...rounds].sort((a, b) => a - b) };
}

/** When the season's last stored war ended; without any stored war, about when a CWL starting on the id's date ends. */
function lastWarEndMs(season: Pick<Season, 'id' | 'wars'>): number {
  let last = Number.NEGATIVE_INFINITY;
  for (const w of season.wars) {
    const t = Date.parse(w.endTime ?? w.startTime ?? w.preparationStartTime ?? '');
    if (Number.isFinite(t) && t > last) last = t;
  }
  if (Number.isFinite(last)) return last;
  // Ids are "2025-04" or "2026-12-01"; a CWL runs for about 10 days from sign-up.
  const start = Date.parse(season.id);
  return Number.isFinite(start) ? start + 10 * DAY_MS : Number.NaN;
}

export type StoredSeasonStatus =
  /** Fetch it (again). */
  | { kind: 'fetch'; reason: string }
  /** Ended, and every war in its schedule is stored. */
  | { kind: 'complete' }
  /** Ended with wars missing, past the grace period: ClashKing never stored them. Not re-fetched (except --full). */
  | { kind: 'gap'; missing: number; rounds: number[] };

/**
 * Whether a season ClashKing lists needs fetching again (see ENDED_SEASON_GRACE_MS).
 * @param have the stored record, if any
 * @param item ClashKing's season-list entry
 */
export function storedSeasonStatus(
  have: Season | undefined,
  item: Pick<ClashKingSeasonSummary, 'state'>,
  nowMs: number,
): StoredSeasonStatus {
  if (!have) return { kind: 'fetch', reason: 'not stored yet' };
  if (item.state !== 'ended') return { kind: 'fetch', reason: `ClashKing lists it as ${item.state}` };
  if (have.state !== 'ended') return { kind: 'fetch', reason: `stored while ${have.state}` };
  const missing = missingWars(have);
  if (!missing.count) return { kind: 'complete' };
  const until = lastWarEndMs(have) + ENDED_SEASON_GRACE_MS;
  if (Number.isNaN(until) || nowMs <= until) {
    const when = Number.isNaN(until) ? '' : ` until ${fmtTime(new Date(until).toISOString())}`;
    return { kind: 'fetch', reason: `ended, ${missing.count} wars not stored yet (${roundsLabel(missing.rounds)}); re-fetching${when}` };
  }
  return { kind: 'gap', missing: missing.count, rounds: missing.rounds };
}

/** The ClashKing calls the history step needs (a ClashKingClient, or a stub in tests). */
export type HistorySource = Pick<ClashKingClient, 'listSeasons' | 'getSeason'>;

/** ok; partial = some seasons failed to load; unavailable = no season list (nothing fetched); imported = --import-dir. */
export type HistoryStatus = 'ok' | 'partial' | 'unavailable' | 'imported';

export interface HistoryResult {
  status: Exclude<HistoryStatus, 'imported'>;
  /** The failure behind 'unavailable' / 'partial'. */
  error?: string;
  /** Seasons fetched from ClashKing this run. */
  fetched: string[];
  /** Seasons whose fetch failed (kept as stored). */
  failed: string[];
  /** Ended seasons skipped with wars ClashKing never stored. */
  gaps: { id: string; missing: number; rounds: number[] }[];
}

/**
 * Fetch new and unfinished seasons from ClashKing into `set`. Never throws for ClashKing failures: no season list
 * means status 'unavailable' (the stored history is kept), a failed season is skipped ('partial').
 */
export async function collectHistory(
  ck: HistorySource,
  clanTag: Tag,
  set: SeasonSet,
  opts: { full?: boolean; now?: () => number; log?: Log; warn?: Log; pauseMs?: number } = {},
): Promise<HistoryResult> {
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? log;
  const now = opts.now ?? Date.now;
  const pauseMs = opts.pauseMs ?? 300;
  const result: HistoryResult = { status: 'ok', fetched: [], failed: [], gaps: [] };

  let list: ClashKingSeasonSummary[];
  try {
    list = await ck.listSeasons(clanTag);
  } catch (e) {
    result.status = 'unavailable';
    result.error = `season list: ${describeError(e)}`;
    warn(`ClashKing unavailable (${result.error}); keeping the ${set.size} stored seasons as they are`);
    return result;
  }
  log(`ClashKing lists ${list.length} seasons`);

  const nowMs = now();
  for (const item of list) {
    const status = storedSeasonStatus(set.get(item.season), item, nowMs);
    if (!opts.full && status.kind !== 'fetch') {
      if (status.kind === 'gap') result.gaps.push({ id: item.season, missing: status.missing, rounds: status.rounds });
      continue;
    }
    let season: Season | undefined;
    try {
      season = await ck.getSeason(clanTag, item.season);
    } catch (e) {
      result.failed.push(item.season);
      result.error ??= `${item.season}: ${describeError(e)}`;
      warn(`  ${item.season}: fetch failed, keeping the stored copy (${describeError(e)})`);
      continue;
    }
    if (!season) {
      log(`  ${item.season}: no group data`);
      continue;
    }
    const stored = set.upsert(season);
    result.fetched.push(item.season);
    const missing = stored.state === 'ended' ? missingWars(stored) : undefined;
    log(
      `  ${item.season}: ${season.state}, ${stored.wars.length} wars stored` +
        (missing?.count ? `, ${missing.count} not stored by ClashKing yet (${roundsLabel(missing.rounds)})` : ''),
    );
    if (pauseMs > 0) await sleep(pauseMs);
  }
  if (result.failed.length) result.status = 'partial';
  if (result.gaps.length) {
    log(
      `ended seasons with wars ClashKing never stored (not re-fetched; --full retries): ` +
        result.gaps.map((g) => `${g.id} (${g.missing})`).join(', '),
    );
  }
  return result;
}

/** The ClashKing calls fetchMeta needs (a ClashKingClient, or a stub in tests). */
export type MetaSource = Pick<ClashKingClient, 'getClanMembers' | 'getWarPointer'>;

/**
 * Clan meta from ClashKing: the current member list and the current-war pointer. Each part is best-effort — a
 * failure is logged and that part is left out — so this never throws.
 * @param seasons stored seasons, only used to describe the pointer in the log ("round 7 vs ...")
 */
export async function fetchMeta(
  ck: MetaSource,
  clanTag: Tag,
  opts: { now?: () => string; log?: Log; warn?: Log; seasons?: Season[] } = {},
): Promise<ClanMeta> {
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? log;
  const meta: ClanMeta = { fetchedAt: (opts.now ?? (() => new Date().toISOString()))() };
  try {
    const members = await ck.getClanMembers(clanTag);
    if (members) meta.members = members;
    log(members ? `meta: ${members.length} clan members` : 'meta: member list unavailable');
  } catch (e) {
    warn(`meta: member list fetch failed (continuing without it): ${describeError(e)}`);
  }
  try {
    const pointer = await ck.getWarPointer(clanTag);
    if (pointer) {
      meta.warPointer = pointer;
      const season = opts.seasons?.find((s) => pointerRound(s, clanTag, pointer));
      const where = season ? pointerRound(season, clanTag, pointer) : undefined;
      const opponent = opponentOf(pointer, clanTag);
      const name = season?.clans.find((c) => c.tag === opponent)?.name;
      log(
        `meta: current war ${where ? `= ${season!.id} round ${where.round}` : `(${pointer.type ?? 'war'}${pointer.warTag ? ` ${pointer.warTag}` : ''})`}` +
          ` vs ${name ? `${name} (${opponent})` : opponent}, preparation from ${fmtTime(pointer.preparationStartTime)}`,
      );
    } else {
      log('meta: not in a war right now');
    }
  } catch (e) {
    warn(`meta: current-war fetch failed (continuing without it): ${describeError(e)}`);
  }
  return meta;
}

/** The pointer's other clan (the opponent from our point of view). */
function opponentOf(pointer: NonNullable<ClanMeta['warPointer']>, clanTag: Tag): Tag {
  return pointer.opponent.tag === clanTag ? pointer.clan.tag : pointer.opponent.tag;
}

/** The official-API call the live step needs (an OfficialApiClient, or a stub in tests). */
export type LiveSource = Pick<OfficialApiClient, 'getCurrentSeason'>;

/** Where a run reads and writes (scripts/lib/store, or an in-memory stub in tests). */
export interface CollectStore {
  loadAllSeasons(): Promise<Season[]>;
  saveSeason(season: Season): Promise<void>;
  saveIndex(index: SeasonIndex): Promise<void>;
  saveLive(season: Season | undefined): Promise<void>;
  saveMeta(meta: ClanMeta): Promise<void>;
}

/** data/ in the repo. */
export const FILE_STORE: CollectStore = {
  loadAllSeasons,
  saveSeason,
  saveIndex,
  saveLive,
  saveMeta: (meta) => saveMeta(meta),
};

export interface CollectOptions {
  args: Args;
  clanTag: Tag;
  ck: HistorySource & MetaSource;
  /** Creates the official API client; set when COC_API_TOKEN is. Not called for --no-live or --import-dir. */
  official?: () => LiveSource;
  store?: CollectStore;
  /** Clock (ms since epoch). */
  now?: () => number;
  log?: Log;
  warn?: Log;
  /** Pause between ClashKing season fetches, ms (default 300). */
  pauseMs?: number;
}

export interface CollectResult {
  /** Seasons stored after the run. */
  seasons: number;
  /** Ids of the season files rewritten (content changed). */
  updated: string[];
  history: HistoryStatus;
  /** The ClashKing failure behind history 'unavailable' / 'partial'. */
  historyError?: string;
  /** The current season written to data/live.json; undefined = no live data (live.json holds null, or is left as is for --import-dir). */
  live?: Season;
  /** The meta written to data/meta.json (undefined for --no-meta / --import-dir, or when ClashKing is down). */
  meta?: ClanMeta;
}

/** One collect run: ClashKing history (or an offline import), clan meta, official-API live data, then the writes. */
export async function collect(opts: CollectOptions): Promise<CollectResult> {
  const { args, clanTag, ck } = opts;
  const store = opts.store ?? FILE_STORE;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const warn = opts.warn ?? log;
  const set = new SeasonSet(await store.loadAllSeasons());

  let history: HistoryStatus;
  let historyError: string | undefined;
  if (args.importDir) {
    const files = (await readdir(args.importDir)).filter((f) => /^group_.+\.json$/.test(f)).sort();
    const fetchedAt = new Date(now()).toISOString();
    for (const f of files) {
      const raw = JSON.parse(await readFile(path.join(args.importDir, f), 'utf8')) as RawLeagueGroup;
      set.upsert(normalizeGroup(raw, { source: 'clashking', fetchedAt }));
    }
    log(`imported ${files.length} files from ${args.importDir}`);
    history = 'imported';
  } else {
    const h = await collectHistory(ck, clanTag, set, { full: args.full, now, log, warn, pauseMs: opts.pauseMs });
    history = h.status;
    historyError = h.error;
  }

  // Clan meta from ClashKing (best-effort; not committed).
  let meta: ClanMeta | undefined;
  if (args.importDir || args.noMeta) {
    log(`meta: skipped (${args.importDir ? 'offline import' : '--no-meta'}); data/meta.json left as is`);
  } else {
    meta = await fetchMeta(ck, clanTag, {
      now: () => new Date(now()).toISOString(),
      log,
      warn,
      seasons: sortSeasonsChronologically(set.values()).reverse(),
    });
    if (history === 'unavailable' && !meta.members && !meta.warPointer) {
      // ClashKing is down: an older member list beats none (the pointer only labels rounds, which doesn't go stale).
      log('meta: ClashKing unavailable; data/meta.json left as is');
      meta = undefined;
    }
  }

  // Live data from the official API (optional; never for an offline import).
  let live: Season | undefined;
  if (args.importDir) {
    log('live: skipped (offline import); data/live.json left as is');
  } else if (!opts.official) {
    log('live: COC_API_TOKEN not set; skipping official API');
  } else if (args.noLive) {
    log('live: --no-live; skipping official API');
  } else {
    try {
      const current = await opts.official().getCurrentSeason(clanTag, 'all');
      if (current) {
        const merged = set.upsert(current);
        // live.json = full current season (ended + in-progress wars), keyed to the stored season id.
        const base = set.get(merged.id) ?? merged;
        live = mergeSeasons(base, { ...current, id: base.id });
        log(`live: season ${current.id} (${current.state}), ${current.wars.length} wars fetched`);
      } else {
        log('live: clan is not in CWL right now');
      }
    } catch (e) {
      warn(`live fetch failed (continuing with history only): ${describeError(e)}`);
    }
  }

  const updated = set.settle();
  for (const s of updated) await store.saveSeason(s);
  const all = set.values();
  // Deterministic updatedAt (latest season fetch) so an unchanged dataset produces an identical index.
  const updatedAt = all.reduce((m, s) => (s.fetchedAt > m ? s.fetchedAt : m), '');
  await store.saveIndex(buildIndex(clanTag, all, updatedAt));
  // live.json is rewritten every run (null without live data) so a stale battle day never outlives its run.
  if (!args.importDir) await store.saveLive(live);
  if (meta) await store.saveMeta(meta);
  log(
    `done: ${all.length} seasons stored, ${updated.length} updated${live ? ', live.json written' : ''}` +
      `${meta ? `, meta.json written (${meta.members ? `${meta.members.length} members` : 'no member list'}, ${meta.warPointer ? 'war pointer' : 'no war pointer'})` : ''}` +
      `${history === 'unavailable' ? ' — ClashKing unavailable, stored history kept' : ''}`,
  );
  return { seasons: all.length, updated: updated.map((s) => s.id), history, historyError, live, meta };
}

/**
 * The run's outcome as GitHub Actions step outputs (lines for $GITHUB_OUTPUT). update-data.yml reads `clashking`
 * and `live` to decide whether to rebuild and deploy the site.
 */
export function stepOutputs(result: Pick<CollectResult, 'history' | 'live' | 'updated'>): string {
  return `clashking=${result.history}\nlive=${result.live ? 'yes' : 'no'}\nupdated=${result.updated.length}\n`;
}

/** GitHub Actions workflow-command escaping for a message (`::warning ...::<message>`). */
function escapeCommandData(s: string): string {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const inActions = process.env.GITHUB_ACTIONS === 'true';
  const token = process.env.COC_API_TOKEN?.trim();
  const baseUrl = process.env.COC_API_BASE_URL?.trim() || ROYALEAPI_PROXY_BASE_URL;
  const result = await collect({
    args,
    clanTag: CONFIG.clanTag,
    ck: new ClashKingClient({ baseUrl: process.env.CLASHKING_BASE_URL?.trim() || undefined }),
    official: token ? () => new OfficialApiClient({ token, baseUrl }) : undefined,
    log: (...m) => console.log('[collect]', ...m),
    warn: (...m) => {
      console.warn('[collect]', ...m);
      // Also as an annotation, so it shows on the run's summary page.
      if (inActions) console.log(`::warning title=CWL data collection::${escapeCommandData(m.join(' ').trim())}`);
    },
    pauseMs: 300,
  });
  const output = process.env.GITHUB_OUTPUT;
  if (output) await appendFile(output, stepOutputs(result));
}

if (isEntryPoint(import.meta.url)) {
  main().catch((e) => {
    console.error('[collect] failed:', e);
    process.exit(1);
  });
}
