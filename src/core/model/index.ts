/**
 * Model entry point. Consumers (snapshot builder, worker, website) only use these functions plus the
 * RatingModel interface, so the underlying model can change without touching them.
 *
 *   const params = fitModel(dataset.attacks, { seasons: dataset.seasons, fittedAt: now });   // Node / CI
 *   const model = createModel(params);                                                        // anywhere (Worker, browser)
 *
 * Models:
 *   'ordinal-irt' (default) — ordinal cumulative-logit IRT model (irt.ts): attacker skill, defender
 *                             difficulty, season random walks, league tier; validated by rolling-origin backtests.
 *   'baseline'              — simple league cells + attacker shift (baseline.ts): fallback / test double.
 */
import type { AttackRecord, ModelParams, RatingModel, SeasonInfo } from '../analytics/types';
import type { Tag } from '../types';
import { createBaselineModel, fitBaselineModel, type BaselineParams } from './baseline';
import { createIrtModel, fitIrtModel, pruneIrtParams, type IrtParams } from './irt';

export interface FitModelOptions {
  /** Chronological seasons (Dataset.seasons) — league tiers / season levels. */
  seasons: SeasonInfo[];
  /**
   * Which model to fit. 'auto' (default) = the ordinal IRT model, or the baseline when there are no
   * attacks to fit. 'irt' always fits the IRT model (throws without attacks).
   */
  kind?: 'auto' | 'baseline' | 'irt';
  /** Stored as params.fittedAt (pass the build's "now"). */
  fittedAt?: string;
}

export function fitModel(attacks: AttackRecord[], opts: FitModelOptions): ModelParams {
  const kind = opts.kind ?? 'auto';
  if (kind === 'baseline' || (kind === 'auto' && attacks.length === 0)) {
    return fitBaselineModel(attacks, { fittedAt: opts.fittedAt });
  }
  return fitIrtModel(attacks, opts.seasons, { fittedAt: opts.fittedAt });
}

export function createModel(params: ModelParams): RatingModel {
  switch (params.kind) {
    case 'ordinal-irt':
      return createIrtModel(params as IrtParams);
    case 'baseline':
      return createBaselineModel(params as BaselineParams);
    default:
      throw new Error(`Unknown model kind: ${params.kind}`);
  }
}

/**
 * Drop parameters not needed to predict for the given players (keeps snapshot.json small).
 * IRT: keeps every player/base seen in the last two seasons plus all levels of `keepTags`;
 * predictions involving only kept players are unchanged.
 */
export function pruneModelParams(params: ModelParams, keepTags: Iterable<Tag>): ModelParams {
  if (params.kind === 'ordinal-irt') return pruneIrtParams(params as IrtParams, { keepTags });
  if (params.kind === 'baseline') {
    const keep = new Set(keepTags);
    const p = params as BaselineParams;
    return { ...p, attackers: Object.fromEntries(Object.entries(p.attackers).filter(([t]) => keep.has(t))) };
  }
  return params;
}

export type { IrtParams } from './irt';
export type { BaselineParams } from './baseline';
