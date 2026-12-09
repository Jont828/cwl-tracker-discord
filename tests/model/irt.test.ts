/**
 * Unit tests for the ordinal IRT model (src/core/model/irt.ts).
 * Structural properties use the embedded real-data subset fixture (fast, stable); behavioural ones
 * (TH gaps, positions, timing) use a fit on the full stored history, where the research validated them.
 */
import { describe, expect, it } from 'vitest';
import type { AttackRecord, MatchupInput, StarDist } from '../../src/core/analytics/types';
import {
  createIrtModel,
  fitIrtModel,
  leagueTierOf,
  pruneIrtParams,
  seasonLeagueTiers,
  type IrtParams,
} from '../../src/core/model/irt';
import { loadDataset } from '../helpers/data';
import { decodeAttacks, decodeSeasons, loadSubsetFixture } from './helpers';

const LT = '#JPYJVQYG'; // Lord Thanatos
const NOW = '2026-12-08T22:45:00.000Z';
const logit = (p: number) => Math.log(p / (1 - p));
const p3 = (d: StarDist) => d[3];

const fx = loadSubsetFixture();
const subAttacks = decodeAttacks(fx.tags, fx.attacks);
const subSeasons = decodeSeasons(fx.seasons);
const REF = Math.max(...subAttacks.map((a) => a.seasonIndex));

/** Synthetic attackers on real season-REF defenders: '#ACE' always triples, '#DUD' gets 0-1 stars. */
function withSyntheticPlayers(base: AttackRecord[]): AttackRecord[] {
  const targets = base.filter((a) => a.seasonIndex === REF && a.defenderTH === 19).slice(0, 20);
  const fake = (tag: string, stars: (i: number) => number) =>
    targets.map((t, i): AttackRecord => ({ ...t, id: `${tag}:${i}`, attackerTag: tag, attackerName: tag, attackerTH: 19, thDiff: 0, attackerRankPct: t.defenderRankPct, stars: stars(i) }));
  return [...base, ...fake('#ACE', () => 3), ...fake('#DUD', (i) => i % 2)];
}

describe('fitIrtModel (embedded subset)', () => {
  const params = fitIrtModel(subAttacks, subSeasons, { fittedAt: NOW });

  it('returns JSON-serializable ordinal-irt params', () => {
    expect(params.kind).toBe('ordinal-irt');
    expect(params.version).toBe(1);
    expect(params.fittedAt).toBe(NOW);
    expect(params.latestSeasonIndex).toBe(REF);
    expect(params.refSeasonIndex).toBe(REF);
    expect(params.fitInfo.converged).toBe(true);
    expect(params.fitInfo.nObs).toBe(subAttacks.length);
    expect(JSON.parse(JSON.stringify(params))).toEqual(params);
    // cutpoints ordered: P(>=1★) > P(>=2★) > P(3★)
    expect(params.cutpoints[0]).toBeGreaterThan(params.cutpoints[1]);
    expect(params.cutpoints[1]).toBeGreaterThan(params.cutpoints[2]);
  });

  it('is deterministic and never reads the clock', () => {
    const again = fitIrtModel(subAttacks, subSeasons, { fittedAt: NOW });
    expect(JSON.stringify(again)).toBe(JSON.stringify(params));
    expect(fitIrtModel(subAttacks, subSeasons).fittedAt).toBe('1970-01-01T00:00:00.000Z');
  });

  it('stores league tiers per season, imputing "Unranked" from the nearest season', () => {
    expect(fx.seasons[0]![2]).toBe('Unranked');
    expect(params.leagueTiers['0']).toBe(14); // 2023-09 Unranked -> 2023-10 Master League I
    expect(params.leagueTiers[String(REF)]).toBe(15); // Champion League III
    expect(params.refLeagueTier).toBe(15);
  });

  it('weights older seasons less (half-life 16 seasons); halfLife Infinity disables it', () => {
    expect(params.fitInfo.weightSum).toBeLessThan(params.fitInfo.nObs);
    const flat = fitIrtModel(subAttacks, subSeasons, { halfLife: Infinity });
    expect(flat.fitInfo.weightSum).toBe(flat.fitInfo.nObs);
    expect(flat.hyper.halfLife).toBeNull();
  });

  it('defaults the reference season to the latest listed season (a new season without attacks yet)', () => {
    const next = [...subSeasons, { id: 'next', index: REF + 1, state: 'preparation' as const, league: { id: 48000017, name: 'Champion League II' }, warSize: 15 }];
    const p = fitIrtModel(subAttacks, next);
    expect(p.latestSeasonIndex).toBe(REF);
    expect(p.refSeasonIndex).toBe(REF + 1);
    expect(p.refLeagueTier).toBe(16);
    expect(p.seasons[String(REF + 1)]![4]).toBe(0); // level forecast by the random walk
    expect(fitIrtModel(subAttacks, subSeasons, { refSeasonIndex: REF + 3 }).refSeasonIndex).toBe(REF + 3);
  });

  it('throws without attacks and copes with tiny data', () => {
    expect(() => fitIrtModel([], subSeasons)).toThrow(/no attacks/);
    const tiny = subAttacks.slice(0, 6).map((a) => ({ ...a, stars: 3 }));
    const m = createIrtModel(fitIrtModel(tiny, subSeasons));
    const d = m.predict({ attackerTH: 15, attackerRankPct: 0.5, defenderTH: 15, defenderRankPct: 0.5 });
    expect(d.every((x) => Number.isFinite(x) && x >= 0)).toBe(true);
    expect(d.reduce((s, x) => s + x, 0)).toBeCloseTo(1, 12);
  });
});

describe('leagueTierOf / seasonLeagueTiers', () => {
  it('maps league ids to the reference tier scale and extends it to Titan/Legend', () => {
    expect(leagueTierOf({ id: 48000001, name: 'Bronze League III' })).toBe(0);
    expect(leagueTierOf({ id: 48000015, name: 'Master League I' })).toBe(14);
    expect(leagueTierOf({ id: 48000016, name: 'Champion League III' })).toBe(15);
    expect(leagueTierOf({ id: 48000018, name: 'Champion League I' })).toBe(17);
    expect(leagueTierOf({ id: 48000019, name: 'Titan League III' })).toBe(18);
    expect(leagueTierOf({ id: 48000021, name: 'Titan League I' })).toBe(20);
    expect(leagueTierOf({ id: 48000022, name: 'Legend League' })).toBe(21);
    expect(leagueTierOf({ id: 48000000, name: 'Unranked' })).toBeNull();
    expect(leagueTierOf(undefined)).toBeNull();
  });

  it('falls back to the league name', () => {
    expect(leagueTierOf({ name: 'Champion League II' })).toBe(16);
    expect(leagueTierOf({ name: ' titan  league ii ' })).toBe(19);
    expect(leagueTierOf({ name: 'Legend League' })).toBe(21);
    expect(leagueTierOf({ name: 'Mystery League' })).toBeNull();
  });

  it('imputes unknown tiers from the previous season, else the next', () => {
    const tiers = seasonLeagueTiers([
      { index: 2, league: { id: 48000000, name: 'Unranked' } },
      { index: 0, league: { id: 48000000, name: 'Unranked' } },
      { index: 1, league: { id: 48000015, name: 'Master League I' } },
      { index: 3, league: { id: 48000016, name: 'Champion League III' } },
    ]);
    expect([...tiers.entries()].sort((a, b) => a[0] - b[0])).toEqual([[0, 14], [1, 14], [2, 14], [3, 15]]);
  });
});

describe('createIrtModel (embedded subset + synthetic players)', () => {
  const params = fitIrtModel(withSyntheticPlayers(subAttacks), subSeasons, { fittedAt: NOW });
  const model = createIrtModel(params);
  const enemy = subAttacks.find((a) => a.seasonIndex === REF && a.defenderTH === 19)!;
  const vsEnemy = (attackerTag?: string): MatchupInput => ({
    attackerTag,
    attackerTH: 19,
    attackerRankPct: 0.5,
    defenderTag: enemy.defenderTag,
    defenderTH: 19,
    defenderRankPct: enemy.defenderRankPct,
  });

  it('returns valid distributions (sum to 1, non-negative), including extreme inputs', () => {
    const cases: MatchupInput[] = subAttacks.map((a) => a);
    for (const th of [13, 17, 19, 21]) {
      for (const pct of [-1, 0, 0.5, 1, 2, Number.NaN]) {
        for (const seasonIndex of [undefined, -5, 0, 20, REF, REF + 10]) {
          cases.push({ attackerTag: LT, attackerTH: 19, attackerRankPct: pct, defenderTH: th, defenderRankPct: 1 - pct, isCleanup: pct > 1, seasonIndex });
        }
      }
    }
    for (const m of cases) {
      for (const opts of [undefined, { attackerEffect: false }, { defenderEffect: false }]) {
        const d = model.predict(m, opts);
        expect(d).toHaveLength(4);
        for (const p of d) {
          expect(Number.isFinite(p)).toBe(true);
          expect(p).toBeGreaterThanOrEqual(0);
        }
        expect(Math.abs(d.reduce((s, x) => s + x, 0) - 1)).toBeLessThan(1e-12);
      }
    }
  });

  it('treats an unseen attacker (or no tag) as the average attacker', () => {
    const avg = model.predict(vsEnemy(LT), { attackerEffect: false });
    expect(model.predict(vsEnemy('#NOBODY'))).toEqual(avg);
    expect(model.predict(vsEnemy(undefined))).toEqual(avg);
    expect(model.knowsAttacker('#NOBODY')).toBe(false);
    expect(model.knowsAttacker('#ACE')).toBe(true);
  });

  it('attackerEffect:false ignores the attacker skill; defenderEffect:false ignores the base difficulty', () => {
    const ace = model.predict(vsEnemy('#ACE'));
    const dud = model.predict(vsEnemy('#DUD'));
    expect(p3(ace)).toBeGreaterThan(p3(dud) + 0.2);
    expect(model.predict(vsEnemy('#ACE'), { attackerEffect: false })).toEqual(model.predict(vsEnemy('#DUD'), { attackerEffect: false }));
    const unseenBase = { ...vsEnemy('#ACE'), defenderTag: '#NEWBASE' };
    expect(model.predict(vsEnemy('#ACE'), { defenderEffect: false })).toEqual(model.predict(unseenBase));
  });

  it('defaults seasonIndex to the reference season and forecasts later seasons with growing uncertainty', () => {
    const m = vsEnemy(LT);
    expect(model.predict(m)).toEqual(model.predict({ ...m, seasonIndex: params.refSeasonIndex }));
    const l1 = logit(p3(model.predict({ ...m, seasonIndex: REF + 1 })));
    const l4 = logit(p3(model.predict({ ...m, seasonIndex: REF + 4 })));
    const l0 = logit(p3(model.predict(m)));
    expect(l0).toBeGreaterThan(0);
    expect(l1).toBeLessThan(l0);
    expect(l4).toBeLessThan(l1); // same mean, more variance -> flatter
    // a historical season uses its own (much lower, TH15-era) environment
    expect(p3(model.predict({ ...m, attackerTH: 15, defenderTH: 15, seasonIndex: 0 }))).toBeLessThan(0.4);
  });

  it('rates players on the reference season with an 80% interval and confidence', () => {
    const ace = model.rating('#ACE', 19);
    const dud = model.rating('#DUD', 19);
    const nobody = model.rating('#NOBODY', 19);
    expect(nobody.skill).toBe(0);
    expect(nobody.skillSd).toBeCloseTo(Math.sqrt(1 + 0.09), 6); // prior SDs of theta and delta
    expect(nobody.n).toBe(0);
    expect(nobody.nEff).toBe(0);
    expect(nobody.confidence).toBe('low');
    expect(ace.xTriple).toBeGreaterThan(nobody.xTriple);
    expect(dud.xTriple).toBeLessThan(nobody.xTriple);
    expect(ace.n).toBe(20);
    for (const r of [ace, dud, nobody, model.rating(LT, 19)]) {
      expect(r.xTripleLow).toBeLessThan(r.xTriple);
      expect(r.xTripleHigh).toBeGreaterThan(r.xTriple);
      expect(Math.abs(r.xTripleTop - r.xTriple)).toBeLessThan(0.05);
    }
    // league-average reference ≈ an average attacker's prediction vs an average mid-lineup same-TH base
    const avg = p3(model.predict({ attackerTH: 19, attackerRankPct: 0.5, defenderTH: 19, defenderRankPct: 0.5 }));
    expect(Math.abs(nobody.xTriple - avg)).toBeLessThan(0.01);
  });

  it("rates in another season's environment on request (same skill, that season's 3★ level)", () => {
    const now = model.rating(LT, 19);
    expect(model.rating(LT, 19, REF)).toEqual(now);
    const then = model.rating(LT, 15, 0);
    expect(then.skill).toBeCloseTo(model.rating(LT, 15).skill, 12);
    expect(then.confidence).toBe(model.rating(LT, 15).confidence);
    // The historical season's (TH15-era) environment is much lower — so is the rating evaluated in it.
    expect(then.xTriple).toBeLessThan(model.rating(LT, 15).xTriple - 0.2);
    // Same logit gap to that season's average attacker as today.
    const avgThen = model.rating('#NOBODY', 15, 0);
    const avgNow = model.rating('#NOBODY', 15);
    expect(logit(then.xTriple) - logit(avgThen.xTriple)).toBeCloseTo(logit(model.rating(LT, 15).xTriple) - logit(avgNow.xTriple), 4);
  });

  it('rates an unplayed TH from the shared skill only', () => {
    const t = params.theta[LT]!;
    expect(params.delta[`${LT}|20`]).toBeUndefined();
    const r = model.rating(LT, 20);
    expect(r.skill).toBeCloseTo(t[0], 6);
    expect(r.skillSd).toBeCloseTo(Math.sqrt(t[1] * t[1] + 0.09), 6);
  });

  it('assigns confidence from attack count and posterior SD', () => {
    const crafted: IrtParams = {
      ...params,
      theta: {
        '#HIGH': [1, 0.3, 50, 30, REF], // sd sqrt(.09+.09) = .42, n 50
        '#MED': [1, 0.5, 50, 30, REF], // sd .58
        '#FEW': [1, 0.3, 10, 8, REF], // n < 15
        '#WIDE': [1, 0.7, 100, 50, REF], // sd .76
      },
    };
    const m = createIrtModel(crafted);
    expect(m.rating('#HIGH', 19).confidence).toBe('high');
    expect(m.rating('#MED', 19).confidence).toBe('medium');
    expect(m.rating('#FEW', 19).confidence).toBe('low');
    expect(m.rating('#WIDE', 19).confidence).toBe('low');
  });

  it('round-trips through JSON', () => {
    const copy = createIrtModel(JSON.parse(JSON.stringify(params)) as IrtParams);
    for (const a of subAttacks.slice(-50)) expect(copy.predict(a)).toEqual(model.predict(a));
    expect(copy.rating(LT, 19)).toEqual(model.rating(LT, 19));
  });
});

describe('pruneIrtParams', () => {
  const params = fitIrtModel(subAttacks, subSeasons, { fittedAt: NOW });
  const model = createIrtModel(params);
  const current = subAttacks.filter((a) => a.seasonIndex === REF);
  const roster = new Set(current.flatMap((a) => [a.attackerTag, a.defenderTag]));
  const veteran = subAttacks.find((a) => a.seasonIndex === 0 && !roster.has(a.attackerTag) && !subAttacks.some((b) => b.seasonIndex >= REF - 1 && (b.attackerTag === a.attackerTag || b.defenderTag === a.attackerTag)))!;

  it('keeps current predictions identical and drops players not seen recently', () => {
    const pruned = pruneIrtParams(params, { keepTags: [LT] });
    const pm = createIrtModel(pruned);
    for (const a of current) {
      expect(pm.predict(a)).toEqual(model.predict(a));
      expect(pm.predict(a, { attackerEffect: false })).toEqual(model.predict(a, { attackerEffect: false }));
    }
    expect(pm.rating(LT, 19)).toEqual(model.rating(LT, 19));
    expect(pm.knowsAttacker(veteran.attackerTag)).toBe(false);
    expect(model.knowsAttacker(veteran.attackerTag)).toBe(true);
    // a dropped attacker falls back to the prior: the average attacker
    expect(pm.predict(veteran, { defenderEffect: false })).toEqual(model.predict(veteran, { attackerEffect: false, defenderEffect: false }));
    expect(JSON.stringify(pruned).length).toBeLessThan(JSON.stringify(params).length / 2);
  });

  it('keeps every level of an explicitly kept tag, regardless of age', () => {
    const pruned = pruneIrtParams(params, { keepTags: [veteran.attackerTag] });
    expect(pruned.theta[veteran.attackerTag]).toEqual(params.theta[veteran.attackerTag]);
    expect(createIrtModel(pruned).predict(veteran, { defenderEffect: false })).toEqual(model.predict(veteran, { defenderEffect: false }));
    // a wider window keeps more
    const wide = pruneIrtParams(params, { minSeasonIndex: 0 });
    expect(Object.keys(wide.theta).length).toBe(Object.keys(params.theta).length);
  });
});

describe('behaviour on the stored history', () => {
  const ds = loadDataset();
  const t0 = performance.now();
  const params = fitIrtModel(ds.attacks, ds.seasons, { fittedAt: NOW });
  const fitMs = performance.now() - t0;
  const model = createIrtModel(params);
  const mirror = (th: number, defTH: number, rank: number, size = 15): MatchupInput => ({
    attackerTH: th,
    attackerRankPct: (rank - 1) / (size - 1),
    defenderTH: defTH,
    defenderRankPct: (rank - 1) / (size - 1),
  });

  // Wall-clock guard against pathological slowdowns only: the fit runs once per collector run in CI (~0.25 s on a
  // laptop, ~1.5 s on a shared GitHub runner while other test files compete for CPU), never in the Worker.
  // A tight budget here flaked on CI (1510 ms vs 1500), so keep generous headroom.
  const FIT_BUDGET_MS = 5000;
  it(`fits all ${ds.attacks.length} stored attacks in < ${FIT_BUDGET_MS / 1000} s`, () => {
    expect(params.fitInfo.converged).toBe(true);
    expect(fitMs).toBeLessThan(FIT_BUDGET_MS);
  });

  it('hitting a higher TH is harder (AttackRecord.thDiff > 0), a lower TH easier', () => {
    const byDefTH = [17, 18, 19, 20, 21].map((th) => model.predict({ attackerTag: LT, ...mirror(19, th, 5) }));
    for (let i = 1; i < byDefTH.length; i++) {
      expect(p3(byDefTH[i]!)).toBeLessThan(p3(byDefTH[i - 1]!));
      const es = (d: StarDist) => d[1] + 2 * d[2] + 3 * d[3];
      expect(es(byDefTH[i]!)).toBeLessThan(es(byDefTH[i - 1]!));
    }
    // research: an average TH19 vs TH19 ≈ 68%, vs TH18 ≈ 84%, vs TH20 (a TH higher) ≈ 48%
    expect(p3(model.predict(mirror(19, 19, 5)))).toBeCloseTo(0.677, 1);
    expect(p3(model.predict(mirror(19, 18, 5)))).toBeGreaterThan(0.8);
    expect(p3(model.predict(mirror(19, 20, 5)))).toBeLessThan(0.55);
    // real records: hits up the TH ladder are predicted harder than the same hit at the attacker's TH
    const up = ds.attacks.filter((a) => a.thDiff === 1).slice(-20);
    expect(up.length).toBeGreaterThan(0);
    for (const a of up) {
      const same = { ...a, defenderTag: undefined, defenderTH: a.attackerTH };
      expect(p3(model.predict({ ...a, defenderTag: undefined }))).toBeLessThan(p3(model.predict(same)));
    }
  });

  it('positions #1-#12 are about equally hard; the bottom three are easier', () => {
    const p = Array.from({ length: 15 }, (_, i) => p3(model.predict(mirror(19, 19, i + 1))));
    const top12 = p.slice(0, 12);
    expect(Math.max(...top12) - Math.min(...top12)).toBeLessThan(0.02);
    expect(p[12]!).toBeGreaterThan(Math.max(...top12));
    expect(p[13]!).toBeGreaterThan(p[12]!);
    expect(p[14]!).toBeGreaterThan(p[13]!);
    expect(p[14]! - p[0]!).toBeGreaterThan(0.05); // research: #15 ≈ 76% vs ≈ 68%
  });

  it('createModel + 225 predictions + 15 ratings run in < 5 ms', () => {
    const json = JSON.stringify(pruneIrtParams(params, { keepTags: ds.attacks.filter((a) => a.seasonIndex === params.latestSeasonIndex).map((a) => a.attackerTag) }));
    const ours = ds.attacks.filter((a) => a.isOurs && a.seasonIndex === params.latestSeasonIndex).slice(0, 15);
    const theirs = ds.attacks.filter((a) => !a.isOurs && a.seasonIndex === params.latestSeasonIndex).slice(0, 15);
    let best = Infinity;
    for (let rep = 0; rep < 5; rep++) {
      const parsed = JSON.parse(json) as IrtParams;
      const t = performance.now();
      const m = createIrtModel(parsed);
      let s = 0;
      for (const a of ours) for (const d of theirs) s += m.predict({ ...a, defenderTag: d.attackerTag, defenderTH: d.attackerTH, defenderRankPct: d.attackerRankPct })[3];
      for (const a of ours) s += m.rating(a.attackerTag, a.attackerTH).xTriple;
      best = Math.min(best, performance.now() - t);
      expect(s).toBeGreaterThan(0);
    }
    expect(best).toBeLessThan(5);
  });
});
