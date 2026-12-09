/**
 * Test helpers: load the real committed CWL history (data/seasons/*.json), FROZEN at TEST_DATA_CUTOFF.
 *
 * The collector keeps adding rounds and seasons to data/seasons/ (every 30 minutes in CI), so tests that pinned
 * "the current state" (e.g. 2026-12-01 after 5 rounds: rank 4, 233★) would break as soon as round 6 lands.
 * Freezing the history at a fixed instant keeps every real-data test deterministic:
 *   - seasons that started after the cutoff are dropped,
 *   - wars that ended after the cutoff are dropped,
 *   - a season that lost wars to the cutoff is reported as still in progress ('inWar').
 * Set CWL_TEST_DATA_CUTOFF=none to test against everything on disk (exploration only; pinned assertions may fail).
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDataset } from '../../src/core/analytics/dataset';
import type { Dataset } from '../../src/core/analytics/types';
import type { Season } from '../../src/core/types';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OUR_CLAN = '#JYVRY0L';

let cachedSeasons: Season[] | undefined;
let cachedDataset: Dataset | undefined;

/** Round 5 of the 2026-12-01 season had ended (01:10Z); round 6 was on battle day and round 7 in preparation. */
export const TEST_DATA_CUTOFF = '2026-12-08T22:00:00.000Z';

/** Drop everything that happened after `cutoff` (see the module comment). Pure; does not mutate its input. */
export function freezeSeasons(seasons: Season[], cutoff: string = TEST_DATA_CUTOFF): Season[] {
  const t = Date.parse(cutoff);
  if (!Number.isFinite(t)) return seasons;
  const after = (iso?: string) => !!iso && Date.parse(iso) > t;
  return seasons
    .filter((s) => !after(s.startTime))
    .map((s) => {
      const wars = s.wars.filter((w) => !after(w.endTime));
      if (wars.length === s.wars.length) return s;
      return { ...s, wars, state: 'inWar' as const };
    });
}

export function loadSeasons(): Season[] {
  if (!cachedSeasons) {
    const dir = path.join(REPO_ROOT, 'data', 'seasons');
    const all = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Season);
    const cutoff = process.env.CWL_TEST_DATA_CUTOFF;
    cachedSeasons = cutoff === 'none' ? all : freezeSeasons(all, cutoff || TEST_DATA_CUTOFF);
  }
  return cachedSeasons;
}

export function loadDataset(): Dataset {
  if (!cachedDataset) cachedDataset = buildDataset(loadSeasons(), OUR_CLAN);
  return cachedDataset;
}
