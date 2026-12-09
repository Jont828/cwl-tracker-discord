/**
 * Node-only persistence for normalized seasons (data/seasons/*.json + data/index.json), the live copy of the
 * current season (data/live.json) and the clan metadata (data/meta.json).
 * Kept out of src/core so the core stays runtime-agnostic (Workers/browser).
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sidesFor, sortSeasonsChronologically } from '../../src/core/normalize';
import type { ClanMeta } from '../../src/core/snapshot';
import type { Season, SeasonIndex, SeasonIndexEntry, Tag } from '../../src/core/types';

/**
 * The repo root. fileURLToPath (not URL.pathname) so a checkout path with spaces or other escaped characters
 * ("space%20dir") and Windows drive paths ("/C:/...") resolve to the real directory.
 */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const SEASONS_DIR = path.join(DATA_DIR, 'seasons');
export const INDEX_FILE = path.join(DATA_DIR, 'index.json');
/** In-progress wars from the official API. Not committed (see .gitignore); consumed by build-snapshot in CI. */
export const LIVE_FILE = path.join(DATA_DIR, 'live.json');
/**
 * Clan metadata from ClashKing: current members + current-war pointer (ClanMeta). Not committed (see .gitignore):
 * rewritten by every `npm run collect`, consumed by build-snapshot.
 */
export const META_FILE = path.join(DATA_DIR, 'meta.json');

export function seasonFileName(id: string): string {
  const safe = id.replace(/[^0-9A-Za-z_-]/g, '_');
  return `seasons/${safe}.json`;
}

async function writeJsonAtomic(file: string, data: unknown, pretty = false): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(data, null, pretty ? 2 : undefined) + '\n', 'utf8');
  await rename(tmp, file);
}

export async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export async function loadAllSeasons(): Promise<Season[]> {
  let files: string[] = [];
  try {
    files = (await readdir(SEASONS_DIR)).filter((f) => f.endsWith('.json'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const seasons: Season[] = [];
  for (const f of files) {
    const s = await readJson<Season>(path.join(SEASONS_DIR, f));
    if (s) seasons.push(s);
  }
  return sortSeasonsChronologically(seasons);
}

/** Stable serialization: only the content matters, so unchanged seasons produce identical files. */
export async function saveSeason(season: Season): Promise<void> {
  await writeJsonAtomic(path.join(DATA_DIR, seasonFileName(season.id)), season);
}

export function buildIndex(clanTag: Tag, seasons: Season[], updatedAt: string): SeasonIndex {
  const entries: SeasonIndexEntry[] = sortSeasonsChronologically(seasons)
    .reverse()
    .map((s) => ({
      id: s.id,
      startTime: s.startTime,
      state: s.state,
      league: s.league,
      warSize: s.warSize,
      warsStored: s.wars.length,
      ourWarsStored: s.wars.filter((w) => sidesFor(w, clanTag)).length,
      file: seasonFileName(s.id),
      fetchedAt: s.fetchedAt,
    }));
  return { clanTag, updatedAt, seasons: entries };
}

export async function saveIndex(index: SeasonIndex): Promise<void> {
  await writeJsonAtomic(INDEX_FILE, index, true);
}

export async function saveLive(season: Season | undefined): Promise<void> {
  await writeJsonAtomic(LIVE_FILE, season ?? null);
}

export async function loadLive(): Promise<Season | undefined> {
  return (await readJson<Season | null>(LIVE_FILE)) ?? undefined;
}

/** Write data/meta.json (or `file`). */
export async function saveMeta(meta: ClanMeta, file = META_FILE): Promise<void> {
  await writeJsonAtomic(file, meta, true);
}

/** data/meta.json (or `file`); undefined when missing or not a meta object (an unreadable file is not fatal). */
export async function loadMeta(file = META_FILE): Promise<ClanMeta | undefined> {
  let raw: unknown;
  try {
    raw = await readJson<unknown>(file);
  } catch (e) {
    console.warn(`[store] ignoring unreadable ${path.basename(file)}: ${(e as Error).message}`);
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const meta = raw as Partial<ClanMeta>;
  if (typeof meta.fetchedAt !== 'string') return undefined;
  const out: ClanMeta = { fetchedAt: meta.fetchedAt };
  if (Array.isArray(meta.members)) out.members = meta.members;
  if (meta.warPointer && typeof meta.warPointer === 'object') out.warPointer = meta.warPointer;
  return out;
}
