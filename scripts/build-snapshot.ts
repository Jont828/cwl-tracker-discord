/**
 * Build the analytics bundle from stored data (+ data/live.json and data/meta.json when present).
 *
 *   npm run snapshot                       # writes src/web/public/data/ (Vite copies it into dist/web/data/)
 *   npm run snapshot -- --out /tmp/site    # custom output dir (data/ is created inside it)
 *   npm run snapshot -- --allow-empty      # build even when no stored season is found (an empty dashboard)
 *
 * Env: SNAPSHOT_NOW=<ISO time> pins the clock (generatedAt, plans, round inference) for reproducible builds.
 *
 * Files: data/snapshot.json, data/manifest.json, data/seasons/<id>.json, data/players/<tag w/o #>.json.
 *
 * Exits 1 without writing anything when no stored season is found (data/seasons missing or empty): deploying that
 * would blank the dashboard and the bot.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from '../src/core/config';
import { buildSnapshot } from '../src/core/snapshot';
import type { Season } from '../src/core/types';
import { isEntryPoint } from './lib/entry';
import { loadAllSeasons, loadLive, loadMeta, ROOT, SEASONS_DIR } from './lib/store';

/** snapshot.json budget: the bot parses it inside the Worker's CPU limit. */
const SNAPSHOT_BUDGET_BYTES = 400 * 1024;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const fileSafe = (id: string) => id.replace(/[^0-9A-Za-z_-]/g, '_');
const kib = (bytes: number) => `${(bytes / 1024).toFixed(0)} KiB`;

/** Throws when no season was loaded (unless `allowEmpty`): a missing/empty data dir must not become an empty site. */
export function assertHistory(seasons: Season[], seasonsDir: string, allowEmpty = false): void {
  if (seasons.length || allowEmpty) return;
  throw new Error(
    `no stored seasons in ${seasonsDir}: run \`npm run collect\` first, or pass --allow-empty to build an empty snapshot`,
  );
}

async function main() {
  const outRoot = path.resolve(arg('--out') ?? path.join(ROOT, 'src', 'web', 'public'));
  const outDir = path.join(outRoot, 'data');
  const t0 = performance.now();
  const seasons = await loadAllSeasons();
  assertHistory(seasons, SEASONS_DIR, process.argv.includes('--allow-empty'));
  const live = await loadLive();
  const meta = await loadMeta();
  const now = process.env.SNAPSHOT_NOW ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(now))) throw new Error(`SNAPSHOT_NOW is not an ISO timestamp: ${now}`);
  const { snapshot, seasonDetails, playerDetails, manifest } = buildSnapshot({
    seasons,
    live,
    clanTag: CONFIG.clanTag,
    clanName: CONFIG.clanName,
    eligibleMinTH: CONFIG.eligibleMinTH,
    siteUrl: CONFIG.siteUrl,
    now,
    meta,
  });
  const t1 = performance.now();

  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, 'seasons'), { recursive: true });
  await mkdir(path.join(outDir, 'players'), { recursive: true });
  let totalBytes = 0;
  const write = async (rel: string, data: unknown) => {
    const text = JSON.stringify(data);
    totalBytes += Buffer.byteLength(text);
    await writeFile(path.join(outDir, rel), text);
    return Buffer.byteLength(text);
  };
  const size = await write('snapshot.json', snapshot);
  await write('manifest.json', manifest);
  for (const d of seasonDetails) await write(`seasons/${fileSafe(d.season.id)}.json`, d);
  for (const d of playerDetails) await write(`players/${fileSafe(d.summary.tag.replace(/^#/, ''))}.json`, d);

  const cur = snapshot.current;
  const rounds = cur
    ? [
        cur.liveRound !== undefined ? `round ${cur.liveRound} battle day` : '',
        cur.prepRound !== undefined ? `round ${cur.prepRound} preparation` : '',
        cur.lineup ? `lineup for round ${cur.lineup.round} (${cur.lineup.mode})` : '',
        `live data ${cur.liveDataAvailable ? 'merged' : 'not available'}`,
      ]
        .filter(Boolean)
        .join(', ')
    : 'no current season';
  console.log(
    `[snapshot] ${seasons.length} seasons, ${snapshot.players.length} players, ${snapshot.flags.length} flags` +
      `${live ? ', live data merged' : ''} — built in ${Math.round(t1 - t0)} ms; snapshot.json ${kib(size)}, ` +
      `${seasonDetails.length + playerDetails.length + 2} files ${kib(totalBytes)} → ${outDir}`,
  );
  if (cur) console.log(`[snapshot] current ${cur.season} (${cur.state}): ${rounds}`);
  if (meta) {
    const inClan = snapshot.players.filter((p) => p.inClan === true).length;
    const left = snapshot.players.filter((p) => p.inCurrentRoster && p.inClan === false).map((p) => p.name);
    console.log(
      `[snapshot] meta (fetched ${meta.fetchedAt}): ${meta.members ? `${meta.members.length} clan members, ${inClan} with CWL history` : 'no member list'}` +
        `${left.length ? `; left the clan but on the roster: ${left.join(', ')}` : ''}; ${meta.warPointer ? `war pointer vs ${meta.warPointer.opponent.tag}` : 'no war pointer'}`,
    );
  } else {
    console.log('[snapshot] meta: data/meta.json not found (run npm run collect) — no member list / war pointer');
  }
  const opponents = cur?.remainingOpponents ?? [];
  if (cur && opponents.length) {
    console.log(`[snapshot] still to play: ${opponents.map((o) => `${o.round !== undefined ? `R${o.round} ` : ''}${o.name}`).join(', ')}`);
  }
  if (cur?.bonus) {
    const b = cur.bonus;
    const picks = b.candidates.filter((c) => c.recommended).map((c) => c.name);
    console.log(
      `[snapshot] bonus${b.final ? '' : ' so far'}: ${b.count} (${b.base} base + ${b.wins} wins${b.medalsEach ? `, ${b.medalsEach} medals each` : ''}) → ${picks.join(', ') || 'nobody yet'}`,
    );
  }
  if (size > SNAPSHOT_BUDGET_BYTES) {
    console.warn(`[snapshot] WARNING: snapshot.json is ${kib(size)}, over the ${kib(SNAPSHOT_BUDGET_BYTES)} budget`);
  }
}

if (isEntryPoint(import.meta.url)) {
  main().catch((e) => {
    console.error('[snapshot] failed:', e);
    process.exit(1);
  });
}
