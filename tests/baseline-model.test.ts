import { describe, expect, it } from 'vitest';
import { createBaselineModel, fitBaselineModel } from '../src/core/model/baseline';
import { loadDataset } from './helpers/data';

describe('baseline model (real data)', () => {
  const ds = loadDataset();
  const model = createBaselineModel(fitBaselineModel(ds.attacks, { fittedAt: '2026-12-08T00:00:00.000Z' }));
  it('produces valid distributions', () => {
    for (const a of ds.attacks.slice(-500)) {
      const d = model.predict(a);
      expect(d.reduce((s, x) => s + x, 0)).toBeCloseTo(1, 6);
      for (const p of d) expect(p).toBeGreaterThanOrEqual(0);
    }
  });
  it('hitting down a TH is easier than hitting up', () => {
    const base = { attackerTH: 19, attackerRankPct: 0.5, defenderRankPct: 0.5 };
    const down = model.predict({ ...base, defenderTH: 18 })[3];
    const same = model.predict({ ...base, defenderTH: 19 })[3];
    const up = model.predict({ ...base, defenderTH: 20 })[3];
    expect(down).toBeGreaterThan(same);
    expect(same).toBeGreaterThan(up);
  });
  it('rates Lord Thanatos well above average', () => {
    const r = model.rating('#JPYJVQYG', 19);
    expect(r.n).toBeGreaterThan(100);
    expect(r.xTriple).toBeGreaterThan(0.7);
  });
});
