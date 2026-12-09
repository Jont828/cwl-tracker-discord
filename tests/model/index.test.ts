/** Model entry point (src/core/model/index.ts): kind dispatch for fit / create / prune. */
import { describe, expect, it } from 'vitest';
import { createModel, fitModel, pruneModelParams } from '../../src/core/model';
import { createBaselineModel, type BaselineParams } from '../../src/core/model/baseline';
import { createIrtModel, type IrtParams } from '../../src/core/model/irt';
import { decodeAttacks, decodeSeasons, loadSubsetFixture } from './helpers';

const NOW = '2026-12-08T22:45:00.000Z';
const fx = loadSubsetFixture();
const attacks = decodeAttacks(fx.tags, fx.attacks);
const seasons = decodeSeasons(fx.seasons);
const latest = Math.max(...attacks.map((a) => a.seasonIndex));

describe('fitModel', () => {
  it('fits the ordinal IRT model by default', () => {
    const p = fitModel(attacks, { seasons, fittedAt: NOW });
    expect(p.kind).toBe('ordinal-irt');
    expect(p.fittedAt).toBe(NOW);
    expect(p.latestSeasonIndex).toBe(latest);
    expect(fitModel(attacks, { seasons, kind: 'auto', fittedAt: NOW })).toEqual(p);
    expect(fitModel(attacks, { seasons, kind: 'irt', fittedAt: NOW })).toEqual(p);
  });

  it('fits the baseline on request, or in auto mode when there is nothing to fit', () => {
    expect(fitModel(attacks, { seasons, kind: 'baseline', fittedAt: NOW }).kind).toBe('baseline');
    expect(fitModel([], { seasons, fittedAt: NOW }).kind).toBe('baseline');
    expect(() => fitModel([], { seasons, kind: 'irt' })).toThrow();
  });
});

describe('createModel', () => {
  it('dispatches on params.kind', () => {
    const irt = fitModel(attacks, { seasons, fittedAt: NOW });
    const base = fitModel(attacks, { seasons, kind: 'baseline', fittedAt: NOW });
    const m = { attackerTag: '#JPYJVQYG', attackerTH: 19, attackerRankPct: 0, defenderTH: 19, defenderRankPct: 0.2 };
    expect(createModel(irt).predict(m)).toEqual(createIrtModel(irt as IrtParams).predict(m));
    expect(createModel(base).predict(m)).toEqual(createBaselineModel(base as BaselineParams).predict(m));
    expect(createModel(irt).params).toBe(irt);
    expect(() => createModel({ kind: 'nope', version: 1, fittedAt: NOW, latestSeasonIndex: 0 })).toThrow(/Unknown model kind/);
  });
});

describe('pruneModelParams', () => {
  it('prunes IRT params to recent players plus the kept tags without changing their predictions', () => {
    const irt = fitModel(attacks, { seasons, fittedAt: NOW }) as IrtParams;
    const old = attacks.find((a) => a.seasonIndex === 0)!;
    const pruned = pruneModelParams(irt, [old.attackerTag]) as IrtParams;
    expect(pruned.kind).toBe('ordinal-irt');
    expect(Object.keys(pruned.theta).length).toBeLessThan(Object.keys(irt.theta).length);
    expect(pruned.theta[old.attackerTag]).toEqual(irt.theta[old.attackerTag]);
    for (const [tag, level] of Object.entries(irt.theta)) {
      if (level[4] >= latest - 1) expect(pruned.theta[tag]).toEqual(level);
    }
    const recent = attacks.filter((a) => a.seasonIndex === latest);
    const full = createModel(irt);
    const small = createModel(pruned);
    for (const a of recent) expect(small.predict(a)).toEqual(full.predict(a));
  });

  it('keeps only the kept attackers of baseline params', () => {
    const base = fitModel(attacks, { seasons, kind: 'baseline', fittedAt: NOW }) as BaselineParams;
    const pruned = pruneModelParams(base, ['#JPYJVQYG']) as BaselineParams;
    expect(Object.keys(pruned.attackers)).toEqual(['#JPYJVQYG']);
  });
});
