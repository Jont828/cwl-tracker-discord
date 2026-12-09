/**
 * CPU budget: the Workers free plan allows 10 ms of CPU per request. Handlers must only format the
 * snapshot (plus one createModel + buildWarPlan for live plans), never rebuild the dataset.
 *
 * Measured here in Node on the real snapshot, JSON.parse included (the Worker parses the snapshot once per
 * isolate and caches it for 2 minutes, so most requests skip that part). The bounds are generous so CI noise
 * can't fail the build; the printed medians are the numbers to watch (target: < 20 ms each, incl. parse).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createModel } from '../../src/core/model';
import { normalizeGroup } from '../../src/core/normalize';
import { buildWarPlan } from '../../src/core/planner/plan';
import type { RawCwlWar } from '../../src/core/coc-api-types';
import type { Snapshot } from '../../src/core/analytics/types';
import { CWL_SUBCOMMANDS } from '../../src/worker/commands';
import type { InteractionOption } from '../../src/worker/discord';
import { clearLiveCache } from '../../src/worker/live';
import { fakeLiveApi, LIVE_ENV, opt, OUR_TAG, realData, runCommand } from './fixtures';

const RUNS = 7;
/** Generous ceiling per command (median), far above the expected few ms. */
const CEILING_MS = 80;
const report: string[] = [];

beforeEach(() => {
  clearLiveCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  console.info(`[cpu] snapshot ${(realData().text.length / 1024).toFixed(0)} KiB (${realData().source}); median of ${RUNS} runs after a warm-up:\n${report.join('\n')}`);
});

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

/** Detail files as text, parsed on every load (what res.json() costs in the Worker). */
function detailTexts(paths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of paths) {
    const value = realData().detail(p);
    if (value !== undefined) out.set(p, JSON.stringify(value));
  }
  return out;
}

async function timeCommand(sub: string, options: InteractionOption[], extra: Parameters<typeof runCommand>[2] = {}): Promise<{ median: number; cold: number }> {
  const { text } = realData();
  const files = detailTexts(['data/players/JPYJVQYG.json']);
  const times: number[] = [];
  for (let i = 0; i <= RUNS; i++) {
    clearLiveCache();
    const t0 = performance.now();
    const snapshot = JSON.parse(text) as Snapshot;
    const result = await runCommand(sub, options, {
      snapshot,
      loadSiteJson: async (_env, p) => {
        const t = files.get(p);
        return t === undefined ? undefined : (JSON.parse(t) as unknown);
      },
      ...extra,
    });
    times.push(performance.now() - t0);
    expect(result.raw, `${sub} failed`).toBeDefined();
  }
  return { cold: times[0]!, median: median(times.slice(1)) };
}

describe('CPU budget (Node, real snapshot)', () => {
  it('every subcommand, JSON.parse of the snapshot included', async () => {
    for (const sub of CWL_SUBCOMMANDS) {
      const options = sub === 'player' ? [opt('player', '#JPYJVQYG')] : [];
      const t = await timeCommand(sub, options);
      report.push(`  /cwl ${sub.padEnd(11)} ${t.median.toFixed(2).padStart(6)} ms (first run ${t.cold.toFixed(1)} ms)`);
      expect(t.median, sub).toBeLessThan(CEILING_MS);
    }
  });

  it('live plan: official API payloads → normalize → createModel → buildWarPlan', async () => {
    const t = await timeCommand('plan', [], { env: LIVE_ENV, routes: fakeLiveApi().routes });
    report.push(`  /cwl plan (live)   ${t.median.toFixed(2).padStart(6)} ms (first run ${t.cold.toFixed(1)} ms)`);
    expect(t.median).toBeLessThan(CEILING_MS);

    // The planning core alone, on the battle-day war.
    const live = fakeLiveApi();
    const season = normalizeGroup(
      { state: 'inWar', season: '2026-12', clans: [], rounds: [{ warTags: ['#2PP'] }] },
      { source: 'official', fetchedAt: '2026-12-08T22:57:00.000Z', warsByTag: { '#2PP': live.round6 as RawCwlWar } },
    );
    const war = season.wars[0]!;
    const params = realData().snapshot.model;
    const times: number[] = [];
    let rows = 0;
    for (let i = 0; i <= RUNS; i++) {
      const t0 = performance.now();
      const plan = buildWarPlan(war, OUR_TAG, createModel(params), { generatedAt: '2026-12-08T22:57:00.000Z' });
      times.push(performance.now() - t0);
      rows = plan.rows.length;
    }
    report.push(`  createModel + buildWarPlan ${median(times.slice(1)).toFixed(2)} ms (${rows} rows, model ${params.kind})`);
    expect(rows).toBeGreaterThan(0);
    expect(median(times.slice(1))).toBeLessThan(CEILING_MS);
  });
});
