/**
 * Parity of the TypeScript port (src/core/model/irt.ts) with the research reference implementation.
 * Fixtures were produced by running the reference on the stored history
 * (tests/model/fixtures/generate-reference-fixtures.ts); the port must match within 1e-6.
 */
import { describe, expect, it } from 'vitest';
import type { RatingModel } from '../../src/core/analytics/types';
import { createIrtModel, fitIrtModel } from '../../src/core/model/irt';
import { loadDataset } from '../helpers/data';
import {
  attackFingerprint,
  decodeAttacks,
  decodeSeasons,
  fitOptionsOf,
  loadFullDataFixture,
  loadSubsetFixture,
  selectFixtureData,
  type ReferenceFit,
} from './helpers';

const TOL = 1e-6;

function expectParity(model: RatingModel, fit: ReferenceFit): void {
  expect(fit.matchups.length).toBeGreaterThanOrEqual(30);
  for (const c of fit.matchups) {
    const d = model.predict(c.m, c.opts);
    for (let k = 0; k < 4; k++) {
      expect(Math.abs(d[k]! - c.dist[k]!), `${c.label}: P(${k}★) ${d[k]} vs reference ${c.dist[k]}`).toBeLessThan(TOL);
    }
  }
  expect(fit.ratings.length).toBeGreaterThanOrEqual(10);
  for (const r of fit.ratings) {
    const p = model.rating(r.tag, r.th);
    for (const k of ['skill', 'skillSd', 'xTriple', 'xTripleTop', 'xTripleLow', 'xTripleHigh', 'n', 'nEff'] as const) {
      expect(Math.abs(p[k] - r[k]), `rating ${r.tag} TH${r.th} ${k}: ${p[k]} vs reference ${r[k]}`).toBeLessThan(TOL);
    }
  }
}

describe('IRT port vs reference: embedded real-data subset', () => {
  const fx = loadSubsetFixture();
  const attacks = decodeAttacks(fx.tags, fx.attacks);
  const seasons = decodeSeasons(fx.seasons);

  for (const [name, fit] of Object.entries(fx.fits)) {
    it(`${name}: fitted parameters, ${fit.matchups.length} predictions and ${fit.ratings.length} ratings match within 1e-6`, () => {
      const params = fitIrtModel(attacks, seasons, fitOptionsOf(fit.options));
      expect(params.fitInfo.converged).toBe(true);
      expect(params.fitInfo.iterations).toBe(fit.summary.iterations);
      expect(params.fitInfo.nTheta).toBe(fit.summary.nTheta);
      expect(params.fitInfo.nBeta).toBe(fit.summary.nBeta);
      expect(params.refLeagueTier).toBe(fit.summary.refLeagueTier);
      params.cutpoints.forEach((c, j) => expect(c).toBeCloseTo(fit.summary.cutpoints[j]!, 6));
      for (const [f, g] of Object.entries(fit.summary.gamma)) expect(params.gamma[f as keyof typeof params.gamma]).toBeCloseTo(g, 6);
      expectParity(createIrtModel(params), fit);
    });
  }
});

describe('IRT port vs reference: full stored history', () => {
  const fx = loadFullDataFixture();
  const { attacks, seasons } = selectFixtureData(loadDataset(), fx.selection);
  const fp = attackFingerprint(attacks);
  // The selection is by season id and round, so data added later (new rounds/seasons) does not affect it.
  // If historical data or the dataset semantics change, the inputs differ from the reference run and this
  // check cannot apply (the embedded-subset parity above still does).
  const sameInputs = fp.attacks === fx.fingerprint.attacks && fp.hash === fx.fingerprint.hash;
  if (!sameInputs) console.warn(`[irt-parity] full-data inputs changed (${fp.attacks} attacks, ${fp.hash}); skipping the full-data parity check`);

  it.skipIf(!sameInputs)('defaults: predictions and ratings match within 1e-6', () => {
    const fit = fx.fits.defaults!;
    const params = fitIrtModel(attacks, seasons, fitOptionsOf(fit.options));
    expect(params.fitInfo.iterations).toBe(fit.summary.iterations);
    expectParity(createIrtModel(params), fit);
  });

  it.skipIf(!sameInputs)('rates the roster leaders at ~84-88% (research: Ikkyo 87.7, Ciribaski 87.3, Lord Thanatos 84.3)', () => {
    const model = createIrtModel(fitIrtModel(attacks, seasons));
    const ikkyo = model.rating('#JC9J2YVR', 19);
    const ciri = model.rating('#L2J0J28L', 19);
    const lt = model.rating('#JPYJVQYG', 19);
    expect(ikkyo.xTriple).toBeCloseTo(0.877, 3);
    expect(ciri.xTriple).toBeCloseTo(0.873, 3);
    expect(lt.xTriple).toBeCloseTo(0.843, 3);
    for (const r of [ikkyo, ciri, lt]) {
      expect(r.confidence).toBe('high');
      expect(r.xTripleLow).toBeLessThan(r.xTriple);
      expect(r.xTripleHigh).toBeGreaterThan(r.xTriple);
    }
    // a statistical tie: the 80% intervals overlap
    expect(lt.xTripleHigh).toBeGreaterThan(ikkyo.xTriple);
  });
});
