/**
 * Regenerates the reference-parity fixtures for tests/model/irt-parity.test.ts by running the research
 * reference implementation (rating-model.mjs, a dependency-free ES module that is NOT part of this repo)
 * on the stored history. Dev-only — never run in CI; the fixtures are committed.
 *
 *   npx tsx tests/model/fixtures/generate-reference-fixtures.ts /path/to/rating-model.mjs
 *
 * Writes:
 *   irt-reference-subset.json  a compact real-data subset (our wars in 2023-09, 2023-10 and 2026-07-01 …
 *                              2026-12-01) embedded with the reference's predictions/ratings for two option sets
 *   irt-reference-full.json    the reference's predictions/ratings on the full history (selected by season id
 *                              and round, with an input fingerprint so later data additions are ignored)
 * League tiers for the reference rows come from the reference's own name-based tier table (an independent
 * check of the port's id-based mapping). After writing, the TS port is fitted on the same inputs and the
 * maximum differences are printed.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AttackRecord, MatchupInput, PredictOptions, SeasonInfo } from '../../../src/core/analytics/types';
import { createIrtModel, fitIrtModel } from '../../../src/core/model/irt';
import { loadDataset, REPO_ROOT } from '../../helpers/data';
import {
  attackFingerprint,
  decodeAttacks,
  decodeSeasons,
  encodeAttacks,
  fitOptionsOf,
  type CompactSeason,
  type FullDataFixture,
  type ReferenceFit,
  type ReferenceMatchupCase,
  type ReferenceRatingCase,
  type SubsetFixture,
} from '../helpers';

const LT = '#JPYJVQYG'; // Lord Thanatos
const RATED = ['#JPYJVQYG', '#JC9J2YVR', '#L2J0J28L', '#GJ8P09QUP', '#29LUL9CJL', '#20GVJCYPV', '#JYR0QGVP', '#C99URUVJ'];
const OUT_DIR = path.join(REPO_ROOT, 'tests', 'model', 'fixtures');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ref = any;

function referenceTiers(R: Ref, seasons: SeasonInfo[]): (number | null)[] {
  const raw: (number | null)[] = seasons.map((s) => R.leagueTier(s.league?.name ?? null));
  return raw.map((t, i) => {
    if (t !== null) return t;
    let j = i - 1;
    while (j >= 0 && raw[j] === null) j--;
    if (j < 0) {
      j = i + 1;
      while (j < raw.length && raw[j] === null) j++;
    }
    return j >= 0 && j < raw.length ? raw[j]! : null;
  });
}

const matchupOf = (a: AttackRecord): MatchupInput => ({
  attackerTag: a.attackerTag,
  attackerTH: a.attackerTH,
  attackerRankPct: a.attackerRankPct,
  defenderTag: a.defenderTag,
  defenderTH: a.defenderTH,
  defenderRankPct: a.defenderRankPct,
  isCleanup: a.isCleanup,
  seasonIndex: a.seasonIndex,
});

/** ~30 matchups: real attacks spread over the data plus hypotheticals (unseen players, TH gaps, positions, seasons, options). */
function matchupCases(attacks: AttackRecord[], ref: number): Omit<ReferenceMatchupCase, 'dist'>[] {
  const out: Omit<ReferenceMatchupCase, 'dist'>[] = [];
  const step = Math.floor(attacks.length / 10);
  for (let k = 0; k < 10; k++) {
    const a = attacks[k * step + 3]!;
    out.push({ label: `attack s${a.seasonIndex} ${a.attackerTH}v${a.defenderTH} ${a.stars}*`, m: matchupOf(a) });
  }
  const special: [string, (a: AttackRecord) => boolean][] = [
    ['attack cleanup', (a) => a.isCleanup],
    ['attack hitting up a TH', (a) => a.defenderTH > a.attackerTH],
    ['attack hitting down 2 THs', (a) => a.attackerTH - a.defenderTH >= 2],
    ['attack on a bottom-3 base', (a) => a.defenderRankPct > 0.85 && a.seasonIndex === ref],
    ['attack in the first season', (a) => a.seasonIndex === attacks[0]!.seasonIndex],
  ];
  for (const [label, pred] of special) {
    const a = attacks.find(pred);
    if (a) out.push({ label, m: matchupOf(a) });
  }
  const enemy = attacks.find((a) => a.seasonIndex === ref && !a.isOurs && a.attackerTH === 19) ?? attacks.at(-1)!;
  const D = { defenderTag: enemy.attackerTag, defenderTH: enemy.attackerTH, defenderRankPct: enemy.attackerRankPct };
  const lt = { attackerTag: LT, attackerTH: 19, attackerRankPct: 0 };
  out.push(
    { label: 'LT vs unseen TH19 #3 (default season)', m: { ...lt, defenderTH: 19, defenderRankPct: 2 / 14 } },
    { label: 'LT vs known enemy', m: { ...lt, ...D } },
    { label: 'LT vs unseen TH18 #1', m: { ...lt, defenderTH: 18, defenderRankPct: 0 } },
    { label: 'LT vs unseen TH17', m: { ...lt, defenderTH: 17, defenderRankPct: 0.5 } },
    { label: 'unseen TH18 vs unseen TH19', m: { attackerTag: '#UNSEEN18', attackerTH: 18, attackerRankPct: 0.5, defenderTH: 19, defenderRankPct: 0.5 } },
    { label: 'unseen TH17 vs unseen TH19', m: { attackerTag: '#UNSEEN17', attackerTH: 17, attackerRankPct: 0.5, defenderTH: 19, defenderRankPct: 0.5 } },
    { label: 'unseen attacker vs known enemy', m: { attackerTag: '#UNSEEN19', attackerTH: 19, attackerRankPct: 0.5, ...D } },
    { label: 'no tags, TH19 mirror', m: { attackerTH: 19, attackerRankPct: 0.5, defenderTH: 19, defenderRankPct: 0.5 } },
    { label: 'LT vs unseen bottom base', m: { ...lt, defenderTH: 19, defenderRankPct: 1 } },
    { label: 'LT reaching from the bottom to #1', m: { ...lt, attackerRankPct: 1, defenderTH: 19, defenderRankPct: 0 } },
    { label: 'LT vs known enemy as cleanup', m: { ...lt, ...D, isCleanup: true } },
    { label: 'LT vs known enemy, average attacker', m: { ...lt, ...D }, opts: { attackerEffect: false } },
    { label: 'LT vs known enemy, average defender', m: { ...lt, ...D }, opts: { defenderEffect: false } },
    { label: 'LT vs known enemy, no player effects', m: { ...lt, ...D }, opts: { attackerEffect: false, defenderEffect: false } },
    { label: 'LT next season (forecast)', m: { ...lt, defenderTH: 19, defenderRankPct: 0.5, seasonIndex: ref + 1 } },
    { label: 'LT four seasons ahead', m: { ...lt, defenderTH: 19, defenderRankPct: 0.5, seasonIndex: ref + 4 } },
    { label: 'before the first season', m: { ...lt, defenderTH: 19, defenderRankPct: 0.5, seasonIndex: attacks[0]!.seasonIndex - 2 } },
    { label: 'LT vs known enemy two seasons ago', m: { ...lt, ...D, seasonIndex: ref - 2 } },
  );
  return out;
}

function runReference(
  R: Ref,
  attacks: AttackRecord[],
  seasons: SeasonInfo[],
  options: ReferenceFit['options'],
): ReferenceFit {
  const tiers = referenceTiers(R, seasons);
  const byIndex = new Map(seasons.map((s, i) => [s.index, tiers[i]!]));
  const rows = attacks.map((a) => ({
    seasonIdx: a.seasonIndex,
    attackerTag: a.attackerTag,
    attackerTH: a.attackerTH,
    attackerRankPct: a.attackerRankPct,
    defenderTag: a.defenderTag,
    defenderTH: a.defenderTH,
    defenderRankPct: a.defenderRankPct,
    isCleanup: a.isCleanup,
    stars: a.stars,
    leagueTier: byIndex.get(a.seasonIndex) ?? null,
  }));
  const refOpts: Record<string, unknown> = {};
  if (options.refSeasonIndex !== undefined) refOpts.refSeasonIdx = options.refSeasonIndex;
  if (options.halfLife !== undefined) refOpts.halfLife = options.halfLife === null ? Infinity : options.halfLife;
  if (options.features) refOpts.features = options.features;
  const params = R.fitModel(rows, refOpts);
  const ref: number = params.hyper.refSeasonIdx;
  const tierAt = (s: number) => {
    const t = byIndex.get(s);
    return typeof t === 'number' ? t : undefined; // undefined -> reference uses params.refLeagueTier (as the port does)
  };
  const matchups = matchupCases(attacks, ref).map((c) => {
    const s = c.m.seasonIndex ?? ref;
    const dist = R.predictStarDist(params, { ...c.m, seasonIdx: s, leagueTier: tierAt(s) }, c.opts ?? {}) as number[];
    return { ...c, dist: dist as [number, number, number, number] };
  });
  const enemy = attacks.find((a) => a.seasonIndex === ref && !a.isOurs) ?? attacks.at(-1)!;
  const ratingTargets: [string, number][] = [
    ...RATED.filter((t) => params.thetas[t]).map((t): [string, number] => [t, 19]),
    [LT, 18],
    [LT, 20],
    [enemy.attackerTag, enemy.attackerTH],
    ['#UNSEEN19', 19],
  ];
  const ratings: ReferenceRatingCase[] = ratingTargets.map(([tag, th]) => {
    const r = R.ratingFor(params, tag, th);
    return {
      tag,
      th,
      skill: r.skill,
      skillSd: r.skillSd,
      xTriple: r.median.p3,
      xTripleTop: r.topThird.p3,
      xTripleLow: r.median.lo80,
      xTripleHigh: r.median.hi80,
      n: r.n,
      nEff: r.nEff,
    };
  });
  return {
    options,
    summary: {
      cutpoints: params.cutpoints,
      gamma: params.gamma,
      refLeagueTier: params.refLeagueTier,
      iterations: params.fitInfo.iterations,
      nTheta: params.fitInfo.nTheta,
      nBeta: params.fitInfo.nBeta,
    },
    matchups,
    ratings,
  };
}

/** Max |port - reference| over a fit's matchups and ratings. */
function portDiff(attacks: AttackRecord[], seasons: SeasonInfo[], fit: ReferenceFit): number {
  const model = createIrtModel(fitIrtModel(attacks, seasons, fitOptionsOf(fit.options)));
  let md = 0;
  for (const c of fit.matchups) {
    const d = model.predict(c.m, c.opts as PredictOptions | undefined);
    for (let k = 0; k < 4; k++) md = Math.max(md, Math.abs(d[k]! - c.dist[k]!));
  }
  for (const r of fit.ratings) {
    const p = model.rating(r.tag, r.th);
    for (const k of ['skill', 'skillSd', 'xTriple', 'xTripleTop', 'xTripleLow', 'xTripleHigh', 'n', 'nEff'] as const) {
      md = Math.max(md, Math.abs(p[k] - r[k]));
    }
  }
  return md;
}

/** JSON with one line per primitive-only object/array (readable diffs, compact rows). */
function pretty(v: unknown, indent = ''): string {
  const flat = (x: unknown): boolean =>
    x === null || typeof x !== 'object' || (Array.isArray(x) ? x.every((y) => y === null || typeof y !== 'object') : false);
  if (Array.isArray(v)) {
    if (v.every((y) => y === null || typeof y !== 'object')) return JSON.stringify(v);
    return `[\n${v.map((x) => `${indent}  ${pretty(x, `${indent}  `)}`).join(',\n')}\n${indent}]`;
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    if (entries.every(([, x]) => flat(x) || (typeof x === 'object' && Object.values(x as object).every(flat)))) return JSON.stringify(v);
    return `{\n${entries.map(([k, x]) => `${indent}  ${JSON.stringify(k)}: ${pretty(x, `${indent}  `)}`).join(',\n')}\n${indent}}`;
  }
  return JSON.stringify(v);
}

async function main() {
  const refPath = process.argv[2];
  if (!refPath) throw new Error('usage: npx tsx tests/model/fixtures/generate-reference-fixtures.ts /path/to/rating-model.mjs');
  const R: Ref = await import(pathToFileURL(path.resolve(refPath)).href);
  const ds = loadDataset();
  const meta = {
    reference: 'rating-model.mjs (CWL rating-model research, Dec 2026), DEFAULT_OPTIONS unless noted',
    generatedFrom: `data/seasons as of ${ds.seasons.at(-1)!.id} (${ds.attacks.length} attacks)`,
    regenerate: 'npx tsx tests/model/fixtures/generate-reference-fixtures.ts /path/to/rating-model.mjs',
  };

  // ── subset fixture: our wars in seasons 0, 1 and the last six ──
  const last = ds.seasons.length - 1;
  const keepSeasons = new Set([0, 1, last - 5, last - 4, last - 3, last - 2, last - 1, last]);
  const ourWars = new Set(ds.wars.filter((w) => w.ourSide !== null).map((w) => w.warTag));
  const subsetRecords = ds.attacks.filter((a) => a.warState === 'warEnded' && keepSeasons.has(a.seasonIndex) && ourWars.has(a.warTag));
  const enc = encodeAttacks(subsetRecords);
  const compactSeasons: CompactSeason[] = ds.seasons.map((s) => [s.index, s.league?.id ?? null, s.league?.name ?? null]);
  const subAttacks = decodeAttacks(enc.tags, enc.attacks);
  const subSeasons = decodeSeasons(compactSeasons);
  const allFeatures = ['thdM2', 'thdM1', 'thdP1', 'thdP2', 'attPct', 'defPct', 'defPct2', 'defBottom', 'reachUp', 'reachDown', 'cleanup', 'league'];
  const subsetFits: Record<string, ReferenceFit> = {
    defaults: runReference(R, subAttacks, subSeasons, {}),
    variant: runReference(R, subAttacks, subSeasons, { refSeasonIndex: last + 2, halfLife: null, features: allFeatures }),
  };
  const subset: SubsetFixture = {
    _meta: {
      ...meta,
      selection: `attacks in our clan's wars (both directions), seasons ${[...keepSeasons].map((i) => ds.seasons[i]!.id).join(', ')}`,
      variant: 'refSeasonIndex = last + 2 (two seasons ahead), halfLife = Infinity (null), all 12 features',
    },
    seasons: compactSeasons,
    tags: enc.tags,
    attacks: enc.attacks,
    fits: subsetFits,
  };
  writeFileSync(path.join(OUT_DIR, 'irt-reference-subset.json'), `${pretty(subset)}\n`);

  // ── full-data fixture ──
  const maxRound = new Map<string, number>();
  for (const a of ds.attacks) if (a.warState === 'warEnded') maxRound.set(a.season, Math.max(maxRound.get(a.season) ?? 0, a.round));
  const selection = ds.seasons.map((s) => ({ id: s.id, league: s.league ?? null, maxRound: maxRound.get(s.id) ?? 0 }));
  const fullAttacks = ds.attacks.filter((a) => a.warState === 'warEnded');
  const fullFits = { defaults: runReference(R, fullAttacks, ds.seasons, {}) };
  const full: FullDataFixture = {
    _meta: { ...meta, selection: 'every stored warEnded attack (seasons by id, rounds <= maxRound)' },
    selection,
    fingerprint: attackFingerprint(fullAttacks),
    fits: fullFits,
  };
  writeFileSync(path.join(OUT_DIR, 'irt-reference-full.json'), `${pretty(full)}\n`);

  console.log(`subset: ${subAttacks.length} attacks, ${enc.tags.length} tags`);
  for (const [k, f] of Object.entries(subsetFits)) console.log(`  ${k}: ${f.matchups.length} matchups, ${f.ratings.length} ratings, port max |diff| ${portDiff(subAttacks, subSeasons, f)}`);
  console.log(`full: ${fullAttacks.length} attacks`);
  for (const [k, f] of Object.entries(fullFits)) console.log(`  ${k}: ${f.matchups.length} matchups, ${f.ratings.length} ratings, port max |diff| ${portDiff(fullAttacks, ds.seasons, f)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
