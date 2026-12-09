/**
 * Rolling-origin backtest of the matchup models on the stored CWL history (data/seasons/*.json).
 *
 *   npx tsx scripts/backtest.ts                    # season-level folds over the last 12 seasons
 *   npx tsx scripts/backtest.ts --in-season        # round-by-round folds (slower: one fit per round)
 *   npx tsx scripts/backtest.ts --folds 6 --models irt,m0b
 *   npx tsx scripts/backtest.ts --check            # exit 1 if the IRT model drifts > 0.003 from the research numbers
 *
 * Season-level fold S: fit on every attack of seasons < S ("now" = S), predict every attack of season S.
 * In-season fold (S, r): fit on seasons < S plus rounds < r of S, predict round r of S.
 *
 * Models: irt = ordinal IRT model (src/core/model/irt.ts, the product default); baseline = the simple
 * fallback model (baseline.ts); m0b = recency-weighted league rate by TH difference (half-life 2 seasons,
 * Dirichlet-smoothed) — the strongest naive benchmark from the research.
 *
 * Metrics (lower is better): ll3 = log loss of P(3★); brier3 = Brier score of P(3★); ll4 = log loss of the
 * whole 0–3★ distribution; calib = mean predicted P(3★) - observed 3★ rate.
 * Subsets: ours = our clan's attacks; unseenDef = defender never seen before the fold (the live-planning
 * case: new enemies); unseenAtt = attacker never seen attacking before the fold.
 */
import { buildDataset } from '../src/core/analytics/dataset';
import type { AttackRecord, StarDist } from '../src/core/analytics/types';
import { CONFIG } from '../src/core/config';
import { createBaselineModel, fitBaselineModel } from '../src/core/model/baseline';
import { createIrtModel, fitIrtModel } from '../src/core/model/irt';
import { loadAllSeasons } from './lib/store';

type ModelName = 'irt' | 'baseline' | 'm0b';
type Predictor = (a: AttackRecord) => StarDist;
interface Metrics {
  n: number;
  ll3: number;
  brier3: number;
  ll4: number;
  calib: number;
}

/**
 * Research results on the same data (folds 2026-02 … 2026-12-01, data as of 2026-12-08). Once more data
 * is stored (later rounds/seasons) the default folds move and small differences are expected.
 */
const REFERENCE: Record<string, Record<string, Partial<Record<ModelName, Omit<Metrics, 'calib'>>>>> = {
  season: {
    all: { irt: { n: 9679, ll3: 0.5192, brier3: 0.1689, ll4: 0.6246 }, m0b: { n: 9679, ll3: 0.5423, brier3: 0.1784, ll4: 0.6479 } },
    ours: { irt: { n: 1221, ll3: 0.4989, brier3: 0.1622, ll4: 0.6006 }, m0b: { n: 1221, ll3: 0.5512, brier3: 0.1822, ll4: 0.6527 } },
    unseenDef: { irt: { n: 8486, ll3: 0.5162, brier3: 0.1677, ll4: 0.6236 }, m0b: { n: 8486, ll3: 0.5399, brier3: 0.1774, ll4: 0.6474 } },
    oursUnseenDef: { irt: { n: 1218, ll3: 0.4988, brier3: 0.1622, ll4: 0.6008 }, m0b: { n: 1218, ll3: 0.5517, brier3: 0.1824, ll4: 0.6535 } },
    unseenAtt: { irt: { n: 8476, ll3: 0.5228, brier3: 0.1702, ll4: 0.6295 }, m0b: { n: 8476, ll3: 0.5415, brier3: 0.1782, ll4: 0.6486 } },
  },
  inSeason: {
    all: { irt: { n: 9679, ll3: 0.5007, brier3: 0.1623, ll4: 0.6067 }, m0b: { n: 9679, ll3: 0.5355, brier3: 0.1756, ll4: 0.641 } },
    ours: { irt: { n: 1221, ll3: 0.4925, brier3: 0.1595, ll4: 0.5953 }, m0b: { n: 1221, ll3: 0.5455, brier3: 0.1796, ll4: 0.6469 } },
    r1: { irt: { n: 1424, ll3: 0.5314, brier3: 0.1747, ll4: 0.6492 }, m0b: { n: 1424, ll3: 0.5526, brier3: 0.1831, ll4: 0.6714 } },
    r2to7: { irt: { n: 8255, ll3: 0.4954, brier3: 0.1601, ll4: 0.5994 }, m0b: { n: 8255, ll3: 0.5326, brier3: 0.1743, ll4: 0.6358 } },
    defUnseen: { irt: { n: 1378, ll3: 0.5182, brier3: 0.1693, ll4: 0.6386 }, m0b: { n: 1378, ll3: 0.5418, brier3: 0.1783, ll4: 0.6606 } },
  },
};
const CHECK_TOLERANCE = 0.003;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

// ───────────────────────────── naive benchmark (M0b) ─────────────────────────────

/** Recency-weighted empirical P(stars | TH-difference bucket), Dirichlet-smoothed toward the overall rate. */
function fitM0b(train: AttackRecord[], ref: number, halfLife = 2, strength = 4): Predictor {
  const bucket = (a: AttackRecord) => Math.max(-2, Math.min(2, a.attackerTH - a.defenderTH));
  const overall = [0, 0, 0, 0];
  const byBucket = new Map<number, number[]>();
  for (const a of train) {
    const w = Math.pow(0.5, (ref - a.seasonIndex) / halfLife);
    overall[a.stars]! += w;
    const v = byBucket.get(bucket(a)) ?? [0, 0, 0, 0];
    v[a.stars]! += w;
    byBucket.set(bucket(a), v);
  }
  const norm = (v: number[]) => {
    const s = v.reduce((x, y) => x + y, 0);
    return v.map((x) => x / s);
  };
  const pAll = norm(overall.map((x) => x + 1e-3));
  return (a) => {
    const counts = byBucket.get(bucket(a));
    const s = counts ? counts.reduce((x, y) => x + y, 0) : 0;
    return pAll.map((p, k) => ((counts ? counts[k]! : 0) + strength * p) / (s + strength)) as StarDist;
  };
}

// ───────────────────────────── metrics ─────────────────────────────

const clampP = (p: number) => Math.min(1 - 1e-12, Math.max(1e-12, p));

function metrics(rows: { p: StarDist; y: number }[]): Metrics {
  let ll3 = 0;
  let br = 0;
  let ll4 = 0;
  let mp = 0;
  let my = 0;
  for (const { p, y } of rows) {
    const y3 = y === 3 ? 1 : 0;
    const p3 = clampP(p[3]);
    ll3 -= y3 ? Math.log(p3) : Math.log(1 - p3);
    br += (p3 - y3) ** 2;
    ll4 -= Math.log(clampP(p[y]!));
    mp += p3;
    my += y3;
  }
  const n = rows.length;
  return n ? { n, ll3: ll3 / n, brier3: br / n, ll4: ll4 / n, calib: (mp - my) / n } : { n: 0, ll3: NaN, brier3: NaN, ll4: NaN, calib: NaN };
}

// ───────────────────────────── main ─────────────────────────────

async function main() {
  const inSeason = flag('--in-season');
  const nFolds = Number(arg('--folds') ?? 12);
  const models = (arg('--models') ?? 'irt,baseline,m0b').split(',').map((s) => s.trim()) as ModelName[];
  for (const m of models) if (!['irt', 'baseline', 'm0b'].includes(m)) throw new Error(`unknown model ${m}`);

  const seasons = await loadAllSeasons();
  const ds = buildDataset(seasons, CONFIG.clanTag);
  const attacks = ds.attacks.filter((a) => a.warState === 'warEnded');
  const withData = [...new Set(attacks.map((a) => a.seasonIndex))].sort((a, b) => a - b);
  const folds = withData.slice(-nFolds);
  const label = (i: number) => ds.seasons[i]?.id ?? String(i);
  console.log(
    `[backtest] ${attacks.length} attacks, ${ds.seasons.length} seasons; ${inSeason ? 'in-season (round-by-round)' : 'season-level'} folds ` +
      `${label(folds[0]!)} … ${label(folds.at(-1)!)} (${folds.length}); models: ${models.join(', ')}`,
  );

  // first appearance (any role / as attacker) for the "unseen" subsets
  const seasonKey = (a: AttackRecord) => a.seasonIndex;
  const roundKey = (a: AttackRecord) => a.seasonIndex * 10 + a.round;
  const timeKey = inSeason ? roundKey : seasonKey;
  const firstAny = new Map<string, number>();
  const firstAtt = new Map<string, number>();
  const upd = (m: Map<string, number>, k: string, t: number) => {
    const prev = m.get(k);
    if (prev === undefined || t < prev) m.set(k, t);
  };
  for (const a of attacks) {
    upd(firstAny, a.attackerTag, timeKey(a));
    upd(firstAny, a.defenderTag, timeKey(a));
    upd(firstAtt, a.attackerTag, timeKey(a));
  }
  const unseenDef = (a: AttackRecord) => !((firstAny.get(a.defenderTag) ?? Infinity) < timeKey(a));
  const subsets: Record<string, (a: AttackRecord) => boolean> = inSeason
    ? { all: () => true, ours: (a) => a.isOurs, r1: (a) => a.round === 1, r2to7: (a) => a.round >= 2, defUnseen: unseenDef }
    : {
        all: () => true,
        ours: (a) => a.isOurs,
        unseenDef,
        oursUnseenDef: (a) => a.isOurs && unseenDef(a),
        unseenAtt: (a) => !((firstAtt.get(a.attackerTag) ?? Infinity) < timeKey(a)),
      };

  const fit = (model: ModelName, train: AttackRecord[], S: number): Predictor => {
    if (model === 'irt') {
      const m = createIrtModel(fitIrtModel(train, ds.seasons, { refSeasonIndex: S }));
      return (a) => m.predict(a);
    }
    if (model === 'baseline') {
      const m = createBaselineModel(fitBaselineModel(train, { fittedAt: 'backtest' }));
      return (a) => m.predict(a);
    }
    return fitM0b(train, S);
  };

  const preds = new Map<ModelName, { a: AttackRecord; p: StarDist }[]>(models.map((m) => [m, []]));
  const fitMs = new Map<ModelName, number[]>(models.map((m) => [m, []]));
  const bySeason = new Map<number, AttackRecord[]>();
  for (const a of attacks) bySeason.set(a.seasonIndex, [...(bySeason.get(a.seasonIndex) ?? []), a]);
  for (const S of folds) {
    const before = attacks.filter((a) => a.seasonIndex < S);
    const test = bySeason.get(S) ?? [];
    const steps: { train: AttackRecord[]; test: AttackRecord[] }[] = inSeason
      ? [...new Set(test.map((a) => a.round))]
          .sort((x, y) => x - y)
          .map((r) => ({
            train: before.concat(test.filter((a) => a.round < r)),
            test: test.filter((a) => a.round === r),
          }))
      : [{ train: before, test }];
    for (const step of steps) {
      for (const model of models) {
        const t0 = performance.now();
        const predict = fit(model, step.train, S);
        fitMs.get(model)!.push(performance.now() - t0);
        for (const a of step.test) preds.get(model)!.push({ a, p: predict(a) });
      }
    }
    if (process.stdout.isTTY) process.stdout.write(`  fold ${label(S)} done\x1b[K\r`);
  }
  if (process.stdout.isTTY) process.stdout.write('\x1b[K');

  const ref = REFERENCE[inSeason ? 'inSeason' : 'season']!;
  const f4 = (x: number) => (Number.isFinite(x) ? x.toFixed(4) : '  -   ');
  const signed = (x: number, d = 4) => (x >= 0 ? '+' : '') + x.toFixed(d);
  let failed = false;
  console.log(`\n${'subset'.padEnd(14)} ${'model'.padEnd(9)} ${'n'.padStart(6)}   ll3     brier3  ll4     calib  | research ll3/brier3/ll4 (Δ)`);
  for (const [sub, keep] of Object.entries(subsets)) {
    for (const model of models) {
      const m = metrics(preds.get(model)!.filter(({ a }) => keep(a)).map(({ a, p }) => ({ p, y: a.stars })));
      const r = ref[sub]?.[model];
      let cmp = '';
      if (r) {
        const d = [m.ll3 - r.ll3, m.brier3 - r.brier3, m.ll4 - r.ll4];
        cmp = `| ${r.ll3.toFixed(4)}/${r.brier3.toFixed(4)}/${r.ll4.toFixed(4)} (${d.map((x) => signed(x)).join(' ')})${r.n !== m.n ? ` n=${r.n}` : ''}`;
        if (model === 'irt' && sub === 'all' && d.some((x) => Math.abs(x) > CHECK_TOLERANCE)) failed = true;
      }
      console.log(
        `${sub.padEnd(14)} ${model.padEnd(9)} ${String(m.n).padStart(6)}   ${f4(m.ll3)}  ${f4(m.brier3)}  ${f4(m.ll4)}  ${signed(m.calib, 3)} ${cmp}`,
      );
    }
  }
  console.log('\nmean fit time per fold:', models.map((m) => {
    const t = fitMs.get(m)!;
    return `${m} ${(t.reduce((s, x) => s + x, 0) / Math.max(1, t.length)).toFixed(0)} ms`;
  }).join(', '));
  if (flag('--check')) {
    if (failed) {
      console.error(`[backtest] CHECK FAILED: IRT metrics differ from the research numbers by more than ${CHECK_TOLERANCE}.`);
      process.exit(1);
    }
    console.log(`[backtest] check passed (IRT within ${CHECK_TOLERANCE} of the research numbers).`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
