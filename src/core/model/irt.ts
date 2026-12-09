/**
 * Ordinal IRT rating model: the validated CWL attacker-rating / matchup-probability model.
 * Port of the research reference implementation (rating-model.mjs, final configuration "FINAL"):
 * rolling-origin backtest over the last 12 seasons, out-of-sample P(3★) log loss 0.519 vs 0.735 for
 * the naive league rate. Runtime-agnostic (no node:* imports), deterministic, dependency-free.
 *
 * ── Model (cumulative logit / graded response) ──────────────────────────────────────────────────
 *
 *   eta         = theta[attacker] + delta[attacker|TH] - beta[defender|TH] + x·gamma
 *   P(stars>=k) = sigmoid(eta + c_k + v[g(k), season]),   k = 1..3,  c_1 > c_2 > c_3
 *
 *   theta  attacker skill shared across TH levels                ~ N(0, 1.0²)
 *   delta  attacker-at-this-TH deviation (TH upgrades keep skill) ~ N(0, 0.3²)
 *   beta   defender (player, TH) base difficulty                 ~ N(0, 0.5²)  (unseen enemy -> 0)
 *   gamma  fixed effects ~ N(0, 3²): TH-difference indicators, defender lineup percentile (linear +
 *          bottom-quarter hinge), reach hinges, cleanup, league tier (vs Champion League III)
 *   v      season offsets on the cutpoints: two Gaussian random walks over the chronological season
 *          index, one for the 3★ threshold (step SD tau = 0.35) and one shared by the >=1★/>=2★
 *          thresholds (tauLow = 0.25), with a 1e-4 level ridge. A season without data is forecast by
 *          the walk (mean = edge level, variance + tau² per season).
 *   Likelihood terms are recency weighted: w = 0.5 ^ ((refSeason - season) / 16).
 *
 * Fitting: MAP by deterministic block-coordinate Fisher scoring — a joint dense step for
 * (gamma, season offsets, cutpoints) and exact diagonal Newton steps (clipped to ±1) for the theta,
 * delta and beta blocks, iterated until max|step| < 1e-5 (≈15 sweeps, a few hundred ms for 32k attacks).
 *
 * Prediction integrates only the season-level variance (probit approximation
 * E[sigmoid(z)] ≈ sigmoid(z / sqrt(1 + pi·V/8))); unseen attackers/defenders get their prior mean 0.
 *
 * ── Conventions (read before touching the features) ──────────────────────────────────────────────
 * The feature names follow the reference, which uses thd = attackerTH - defenderTH, i.e. the
 * NEGATIVE of AttackRecord.thDiff (= defenderTH - attackerTH). `thdM1` therefore means "the defender
 * is one TH HIGHER" (hitting up, harder) and `thdP1` "the defender is one TH lower" (easier). The
 * features are computed from attackerTH/defenderTH directly, never from AttackRecord.thDiff.
 * rankPct is (rank-1)/(teamSize-1) with 0 = top of the lineup, as in AttackRecord.
 */
import type { Tag } from '../types';
import type {
  AttackRecord,
  MatchupInput,
  ModelParams,
  PlayerRating,
  PredictOptions,
  RatingModel,
  SeasonInfo,
  StarDist,
} from '../analytics/types';

// ───────────────────────────────────────── Types ─────────────────────────────────────────

/** The attack fields the fit reads (AttackRecord satisfies it). */
export type IrtAttack = Pick<
  AttackRecord,
  | 'seasonIndex'
  | 'attackerTag'
  | 'attackerTH'
  | 'attackerRankPct'
  | 'defenderTag'
  | 'defenderTH'
  | 'defenderRankPct'
  | 'isCleanup'
  | 'stars'
>;

/** The season fields the fit reads (SeasonInfo satisfies it). */
export type IrtSeason = Pick<SeasonInfo, 'index' | 'league'>;

export const IRT_FEATURES = [
  'thdM2',
  'thdM1',
  'thdP1',
  'thdP2',
  'attPct',
  'defPct',
  'defPct2',
  'defBottom',
  'reachUp',
  'reachDown',
  'cleanup',
  'league',
] as const;
export type IrtFeature = (typeof IRT_FEATURES)[number];

/**
 * Random-effect level: [posterior mean, posterior SD (conditional Laplace), attacks, recency-weighted
 * attacks, last season index seen].
 */
export type IrtLevel = [mean: number, sd: number, n: number, nEff: number, lastSeen: number];

/** Season level: [3★ offset mean, its SD, >=1★/>=2★ offset mean, its SD, attacks in the season]. */
export type IrtSeasonLevel = [hiMean: number, hiSd: number, lowMean: number, lowSd: number, n: number];

export interface IrtHyper {
  /** Recency half-life in seasons; null = no decay. */
  halfLife: number | null;
  sigmaTheta: number;
  sigmaDelta: number;
  sigmaBeta: number;
  /** RW step SD per season for the 3★ threshold. */
  tau: number;
  /** RW step SD per season for the >=1★/>=2★ thresholds. */
  tauLow: number;
  sigmaGamma: number;
}

export interface IrtParams extends ModelParams {
  kind: 'ordinal-irt';
  version: 1;
  fittedAt: string;
  /** Latest season index with training attacks. */
  latestSeasonIndex: number;
  /** "Now": recency weights and the default season of predictions/ratings (>= latestSeasonIndex). */
  refSeasonIndex: number;
  /** League tier of the reference season (Bronze III = 0 … Champion I = 17, Titan III = 18 … Legend = 21). */
  refLeagueTier: number | null;
  hyper: IrtHyper;
  features: IrtFeature[];
  gamma: Partial<Record<IrtFeature, number>>;
  gammaSd: Partial<Record<IrtFeature, number>>;
  /** Base cutpoints [c1, c2, c3] for P(>=1★), P(>=2★), P(3★). */
  cutpoints: [number, number, number];
  /** Season levels keyed by season index (every index between the first training season and refSeasonIndex). */
  seasons: Record<string, IrtSeasonLevel>;
  /** League tier by season index ("Unranked" imputed from the nearest season), from the fit's season list. */
  leagueTiers: Record<string, number | null>;
  /** Attacker skill by player tag. */
  theta: Record<Tag, IrtLevel>;
  /** Attacker-at-TH deviation by `${tag}|${th}`. */
  delta: Record<string, IrtLevel>;
  /** Defender difficulty by `${tag}|${th}`. */
  beta: Record<string, IrtLevel>;
  fitInfo: {
    nObs: number;
    nTheta: number;
    nDelta: number;
    nBeta: number;
    nSeasonLevels: number;
    iterations: number;
    converged: boolean;
    lastMaxStep: number;
    weightedLogLik: number;
    weightSum: number;
  };
}

export interface IrtFitOptions {
  /** Stored as params.fittedAt (inject the build's "now"; defaults to the Unix epoch for reproducibility). */
  fittedAt?: string;
  /** "Now" for recency weights / default predictions. Default: max(latest training season, latest listed season). */
  refSeasonIndex?: number;
  /** League tier of the reference season. Default: from the season list (else the latest known tier <= ref). */
  refLeagueTier?: number | null;
  /** Seasons; likelihood weight 0.5^(age/halfLife). Infinity disables decay. */
  halfLife?: number;
  sigmaTheta?: number;
  sigmaDelta?: number;
  sigmaBeta?: number;
  tau?: number;
  tauLow?: number;
  sigmaGamma?: number;
  features?: readonly IrtFeature[];
  maxIter?: number;
  tol?: number;
}

/** Hyper-parameters selected by the rolling-origin backtests (2024-12 … 2026-12). */
export const IRT_DEFAULTS = Object.freeze({
  halfLife: 16,
  sigmaTheta: 1.0,
  sigmaDelta: 0.3,
  sigmaBeta: 0.5,
  tau: 0.35,
  tauLow: 0.25,
  sigmaGamma: 3,
  features: Object.freeze([
    'thdM2',
    'thdM1',
    'thdP1',
    'thdP2',
    'defPct',
    'defBottom',
    'reachUp',
    'reachDown',
    'cleanup',
    'league',
  ] as const) as readonly IrtFeature[],
  maxIter: 300,
  tol: 1e-5,
});

// ───────────────────────────────────────── League tiers ─────────────────────────────────────────

const LEAGUE_TIER_NAMES = [
  'bronze league iii',
  'bronze league ii',
  'bronze league i',
  'silver league iii',
  'silver league ii',
  'silver league i',
  'gold league iii',
  'gold league ii',
  'gold league i',
  'crystal league iii',
  'crystal league ii',
  'crystal league i',
  'master league iii',
  'master league ii',
  'master league i',
  'champion league iii',
  'champion league ii',
  'champion league i',
  'titan league iii',
  'titan league ii',
  'titan league i',
  'legend league',
];
const FIRST_LEAGUE_ID = 48000001; // Bronze League III
const LAST_LEAGUE_ID = 48000022; // Legend League

/**
 * Ordinal CWL league tier: Bronze III = 0 … Champion I = 17 (the reference scale, so `league` = tier - 15
 * is 0 for Champion League III), extended linearly above it: Titan III = 18, Titan II = 19, Titan I = 20,
 * Legend = 21 (ids 48000019–48000022, added April 2026 — no training data there yet, so the league effect
 * is extrapolated). null for Unranked (48000000) or unknown leagues. Id first, then name.
 */
export function leagueTierOf(league: { id?: number; name?: string } | null | undefined): number | null {
  if (!league) return null;
  if (typeof league.id === 'number' && league.id >= FIRST_LEAGUE_ID && league.id <= LAST_LEAGUE_ID) {
    return league.id - FIRST_LEAGUE_ID;
  }
  if (typeof league.name === 'string') {
    const i = LEAGUE_TIER_NAMES.indexOf(league.name.trim().toLowerCase().replace(/\s+/g, ' '));
    if (i >= 0) return i;
  }
  return null;
}

/**
 * League tier per season index. Seasons without a tier ("Unranked", e.g. 2023-09) carry the nearest
 * known tier: the previous season's, else the next season's (as the reference does).
 */
export function seasonLeagueTiers(seasons: readonly IrtSeason[]): Map<number, number | null> {
  const sorted = [...seasons].sort((a, b) => a.index - b.index);
  const raw = sorted.map((s) => leagueTierOf(s.league));
  const out = new Map<number, number | null>();
  sorted.forEach((s, i) => {
    let tier = raw[i] ?? null;
    if (tier === null) {
      let j = i - 1;
      while (j >= 0 && raw[j] === null) j--;
      if (j < 0) {
        j = i + 1;
        while (j < sorted.length && raw[j] === null) j++;
      }
      if (j >= 0 && j < sorted.length) tier = raw[j] ?? null;
    }
    out.set(s.index, tier);
  });
  return out;
}

// ───────────────────────────────────────── Features ─────────────────────────────────────────

interface FeatureInput {
  attackerTH: number;
  defenderTH: number;
  attackerRankPct?: number;
  defenderRankPct?: number;
  isCleanup?: boolean;
}
type FeatureFn = (m: FeatureInput, leagueTier: number | null) => number;

const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
/** Reference convention: attackerTH - defenderTH (= -AttackRecord.thDiff); negative = hitting a HIGHER TH. */
const thd = (m: FeatureInput): number => num(m.attackerTH, 0) - num(m.defenderTH, num(m.attackerTH, 0));
const aPct = (m: FeatureInput): number => Math.min(1, Math.max(0, num(m.attackerRankPct, 0.5)));
const dPct = (m: FeatureInput): number => Math.min(1, Math.max(0, num(m.defenderRankPct, 0.5)));

const FEATURES: Record<IrtFeature, FeatureFn> = {
  thdM2: (m) => (thd(m) <= -2 ? 1 : 0), // defender 2+ TH higher (hitting up 2+)
  thdM1: (m) => (thd(m) === -1 ? 1 : 0), // defender 1 TH higher
  thdP1: (m) => (thd(m) === 1 ? 1 : 0), // defender 1 TH lower
  thdP2: (m) => (thd(m) >= 2 ? 1 : 0), // defender 2+ TH lower
  attPct: (m) => aPct(m) - 0.5,
  defPct: (m) => dPct(m) - 0.5, // defender lineup percentile, centred (0 top .. 1 bottom)
  defPct2: (m) => (dPct(m) - 0.5) ** 2,
  defBottom: (m) => Math.max(0, dPct(m) - 0.75) / 0.25, // hinge: bottom quarter of the enemy lineup
  reachUp: (m) => Math.max(0, aPct(m) - dPct(m)), // attacking a higher-ranked base (overreach)
  reachDown: (m) => Math.max(0, dPct(m) - aPct(m)), // attacking a lower-ranked base
  cleanup: (m) => (m.isCleanup ? 1 : 0),
  league: (_m, tier) => (typeof tier === 'number' ? tier - 15 : 0), // vs Champion League III
};

// ───────────────────────────────────────── Numerics ─────────────────────────────────────────

const K = 3; // thresholds >=1★, >=2★, 3★
const NG = 2; // season threshold groups: 0 = >=1★/>=2★ ("low"), 1 = 3★ ("high")
const grp = (j: number): number => (j === K - 1 ? 1 : 0);
const P_FLOOR = 1e-300;
const Z80 = 1.2816;

const sigmoid = (x: number): number => {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
};
const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;

/**
 * Category probabilities for cumulative logits z[j] = eta + c[j] (decreasing in j), without
 * cancellation: sigmoid(a) - sigmoid(b) = sigmoid(a) * sigmoid(-b) * (1 - exp(-(a - b))).
 */
function catProbs(eta: number, c: Float64Array, out: Float64Array): Float64Array {
  for (let y = 0; y <= K; y++) {
    let p: number;
    if (y === 0) p = sigmoid(-(eta + c[0]!));
    else if (y === K) p = sigmoid(eta + c[K - 1]!);
    else {
      const a = eta + c[y - 1]!;
      const b = eta + c[y]!;
      p = sigmoid(a) * sigmoid(-b) * -Math.expm1(-(a - b));
    }
    out[y] = p > P_FLOOR ? p : P_FLOOR;
  }
  return out;
}

/** Score (d log P_y / d eta), Fisher information for eta and log P_y at one observation. */
function etaStats(eta: number, y: number, c: Float64Array, P: Float64Array, f: Float64Array, out: Float64Array): Float64Array {
  catProbs(eta, c, P);
  for (let j = 0; j < K; j++) {
    const F = sigmoid(eta + c[j]!);
    f[j] = F * (1 - F);
  }
  let info = 0;
  for (let k = 0; k <= K; k++) {
    const dk = (k >= 1 ? f[k - 1]! : 0) - (k <= K - 1 ? f[k]! : 0);
    info += (dk * dk) / P[k]!;
  }
  const dy = (y >= 1 ? f[y - 1]! : 0) - (y <= K - 1 ? f[y]! : 0);
  out[0] = dy / P[y]!;
  out[1] = info;
  out[2] = Math.log(P[y]!);
  return out;
}

/** Cholesky factor L (row-major, lower) of a symmetric positive-definite n×n matrix. */
function cholesky(A: Float64Array, n: number): Float64Array {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i * n + j]!;
      for (let k = 0; k < j; k++) s -= L[i * n + k]! * L[j * n + k]!;
      if (i === j) L[i * n + i] = Math.sqrt(Math.max(s, 1e-12));
      else L[i * n + j] = s / L[j * n + j]!;
    }
  }
  return L;
}

/** Solve L Lᵀ x = b. */
function choleskySolve(L: Float64Array, b: Float64Array, n: number): Float64Array {
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i]!;
    for (let k = 0; k < i; k++) s -= L[i * n + k]! * z[k]!;
    z[i] = s / L[i * n + i]!;
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = z[i]!;
    for (let k = i + 1; k < n; k++) s -= L[k * n + i]! * x[k]!;
    x[i] = s / L[i * n + i]!;
  }
  return x;
}

// ───────────────────────────────────────── Fit ─────────────────────────────────────────

type ResolvedOptions = Required<Omit<IrtFitOptions, 'fittedAt' | 'refSeasonIndex' | 'refLeagueTier'>>;

function resolveOptions(o: IrtFitOptions): ResolvedOptions {
  return {
    halfLife: o.halfLife ?? IRT_DEFAULTS.halfLife,
    sigmaTheta: o.sigmaTheta ?? IRT_DEFAULTS.sigmaTheta,
    sigmaDelta: o.sigmaDelta ?? IRT_DEFAULTS.sigmaDelta,
    sigmaBeta: o.sigmaBeta ?? IRT_DEFAULTS.sigmaBeta,
    tau: o.tau ?? IRT_DEFAULTS.tau,
    tauLow: o.tauLow ?? IRT_DEFAULTS.tauLow,
    sigmaGamma: o.sigmaGamma ?? IRT_DEFAULTS.sigmaGamma,
    features: o.features ?? IRT_DEFAULTS.features,
    maxIter: o.maxIter ?? IRT_DEFAULTS.maxIter,
    tol: o.tol ?? IRT_DEFAULTS.tol,
  };
}

/**
 * Fit the model by MAP.
 * @param attacks training attacks (any clans; AttackRecord works as is)
 * @param seasons chronological season list (Dataset.seasons) — league tiers per season index
 */
export function fitIrtModel(
  attacks: readonly IrtAttack[],
  seasons: readonly IrtSeason[] = [],
  options: IrtFitOptions = {},
): IrtParams {
  const o = resolveOptions(options);
  const feats = [...o.features];
  const P = feats.length;
  const featFns = feats.map((name) => {
    const fn = FEATURES[name];
    if (!fn) throw new Error(`fitIrtModel: unknown feature ${String(name)}`);
    return fn;
  });
  const N = attacks.length;
  if (N === 0) throw new Error('fitIrtModel: no attacks');

  let maxSeason = -Infinity;
  let minSeason = Infinity;
  for (const a of attacks) {
    if (a.seasonIndex > maxSeason) maxSeason = a.seasonIndex;
    if (a.seasonIndex < minSeason) minSeason = a.seasonIndex;
  }
  const tiers = seasonLeagueTiers(seasons);
  let maxListed = -Infinity;
  for (const s of seasons) if (s.index > maxListed) maxListed = s.index;
  const ref = options.refSeasonIndex ?? Math.max(maxSeason, maxListed);
  const tierAt = (s: number): number | null => tiers.get(s) ?? null;

  // ── index levels ──
  const thetaKeys = new Map<string, number>();
  const deltaKeys = new Map<string, number>();
  const betaKeys = new Map<string, number>();
  const key = (map: Map<string, number>, k: string): number => {
    let i = map.get(k);
    if (i === undefined) {
      i = map.size;
      map.set(k, i);
    }
    return i;
  };
  const S0 = Math.min(minSeason, ref);
  const nS = Math.max(maxSeason, ref) - S0 + 1;
  const tauOf = (g: number): number => (g === 0 ? o.tauLow : o.tau);

  const ai = new Int32Array(N);
  const di = new Int32Array(N);
  const bi = new Int32Array(N);
  const si = new Int32Array(N);
  const yv = new Int8Array(N);
  const wv = new Float64Array(N);
  const X = new Float64Array(N * P);
  for (let i = 0; i < N; i++) {
    const a = attacks[i]!;
    ai[i] = key(thetaKeys, a.attackerTag);
    di[i] = key(deltaKeys, `${a.attackerTag}|${a.attackerTH}`);
    bi[i] = key(betaKeys, `${a.defenderTag}|${a.defenderTH}`);
    si[i] = a.seasonIndex - S0;
    yv[i] = Math.max(0, Math.min(3, a.stars | 0));
    const age = Math.max(0, ref - a.seasonIndex);
    wv[i] = Number.isFinite(o.halfLife) ? Math.pow(0.5, age / o.halfLife) : 1;
    const tier = tierAt(a.seasonIndex);
    for (let j = 0; j < P; j++) X[i * P + j] = featFns[j]!(a, tier);
  }
  const nTheta = thetaKeys.size;
  const nDelta = deltaKeys.size;
  const nBeta = betaKeys.size;

  // ── parameters ── dense block: [gamma (P) | season offsets (NG*nS) | base cutpoints (K)]
  const theta = new Float64Array(nTheta);
  const delta = new Float64Array(nDelta);
  const beta = new Float64Array(nBeta);
  const SC = P;
  const CI = P + NG * nS;
  const D = CI + K;
  const fixed = new Float64Array(D);
  {
    const cnt = new Float64Array(K + 1);
    let tot = 0;
    for (let i = 0; i < N; i++) {
      cnt[yv[i]!]! += wv[i]!;
      tot += wv[i]!;
    }
    let ge = tot;
    for (let j = 0; j < K; j++) {
      ge -= cnt[j]!;
      const p = Math.min(1 - 1e-4, Math.max(1e-4, ge / tot));
      fixed[CI + j] = Math.log(p / (1 - p));
    }
    for (let j = 1; j < K; j++) if (fixed[CI + j]! > fixed[CI + j - 1]! - 0.01) fixed[CI + j] = fixed[CI + j - 1]! - 0.01;
  }
  const c = fixed.subarray(CI, CI + K);
  const cutTab = new Float64Array(nS * K); // effective cutpoints per season level
  const refreshCuts = (): void => {
    for (let t = 0; t < nS; t++) {
      for (let j = 0; j < K; j++) cutTab[t * K + j] = c[j]! + fixed[SC + grp(j) * nS + t]!;
    }
  };
  refreshCuts();

  // Prior precision of the dense block: gamma ridge, random-walk season prior, ~flat cutpoints.
  const Lam = new Float64Array(D * D);
  for (let p = 0; p < P; p++) Lam[p * D + p] = 1 / (o.sigmaGamma * o.sigmaGamma);
  for (let g = 0; g < NG; g++) {
    const q = 1 / (tauOf(g) * tauOf(g));
    for (let t = 0; t < nS; t++) {
      const r = SC + g * nS + t;
      Lam[r * D + r]! += 1e-4; // weak level prior (the cutpoints carry the overall level)
      if (t > 0) {
        Lam[r * D + r]! += q;
        Lam[r * D + r - 1]! -= q;
      }
      if (t < nS - 1) {
        Lam[r * D + r]! += q;
        Lam[r * D + r + 1]! -= q;
      }
    }
  }
  for (let j = 0; j < K; j++) Lam[(CI + j) * D + CI + j] = 1e-8;

  const eta = new Float64Array(N); // theta + delta - beta + x·gamma (season offsets live in cutTab)
  const recomputeEta = (): void => {
    for (let i = 0; i < N; i++) {
      let e = 0;
      e += theta[ai[i]!]!;
      e += delta[di[i]!]!;
      e -= beta[bi[i]!]!;
      for (let j = 0; j < P; j++) e += X[i * P + j]! * fixed[j]!;
      eta[i] = e;
    }
  };
  recomputeEta();

  const Pb = new Float64Array(K + 1);
  const fb = new Float64Array(K);
  const st = new Float64Array(3);
  const cuts = (i: number): Float64Array => cutTab.subarray(si[i]! * K, si[i]! * K + K);

  // ── diagonal random-effect blocks (each attack touches one level per block) ──
  const G = new Float64Array(Math.max(nTheta, nDelta, nBeta, 1));
  const H = new Float64Array(G.length);
  const accumulate = (idx: Int32Array, nLev: number, sign: number): void => {
    G.fill(0, 0, nLev);
    H.fill(0, 0, nLev);
    for (let i = 0; i < N; i++) {
      etaStats(eta[i]!, yv[i]!, cuts(i), Pb, fb, st);
      const l = idx[i]!;
      G[l]! += wv[i]! * sign * st[0]!;
      H[l]! += wv[i]! * st[1]!;
    }
  };
  const stepBuf = new Float64Array(G.length);
  const updateDiag = (param: Float64Array, idx: Int32Array, nLev: number, sign: number, sigma: number): number => {
    accumulate(idx, nLev, sign);
    const prec = 1 / (sigma * sigma);
    let maxStep = 0;
    for (let l = 0; l < nLev; l++) {
      let s2 = (G[l]! - prec * param[l]!) / (H[l]! + prec);
      if (s2 > 1) s2 = 1;
      else if (s2 < -1) s2 = -1;
      stepBuf[l] = s2;
      param[l]! += s2;
      if (Math.abs(s2) > maxStep) maxStep = Math.abs(s2);
    }
    for (let i = 0; i < N; i++) eta[i]! += sign * stepBuf[idx[i]!]!;
    return maxStep;
  };

  // ── dense Fisher-scoring step for (gamma, season offsets, cutpoints) ──
  const A = new Float64Array(D * D);
  const b = new Float64Array(D);
  const dPdc = new Float64Array((K + 1) * K);
  const dPde = new Float64Array(K + 1);
  const Iec = new Float64Array(K);
  const Icc = new Float64Array(K * K);
  const zIdx = new Int32Array(P);
  const zVal = new Float64Array(P);
  const cCols = new Int32Array(2 * K); // columns hit by cutpoint j: [base cutpoint, season offset]
  const buildDense = (): void => {
    A.fill(0);
    b.fill(0);
    for (let i = 0; i < N; i++) {
      const e = eta[i]!;
      const cc = cuts(i);
      catProbs(e, cc, Pb);
      for (let j = 0; j < K; j++) {
        const F = sigmoid(e + cc[j]!);
        fb[j] = F * (1 - F);
      }
      dPdc.fill(0);
      for (let y = 0; y <= K; y++) {
        if (y >= 1) dPdc[y * K + (y - 1)]! += fb[y - 1]!;
        if (y <= K - 1) dPdc[y * K + y]! -= fb[y]!;
        dPde[y] = (y >= 1 ? fb[y - 1]! : 0) - (y <= K - 1 ? fb[y]! : 0);
      }
      let Iee = 0;
      Iec.fill(0);
      Icc.fill(0);
      for (let k = 0; k <= K; k++) {
        const inv = 1 / Pb[k]!;
        Iee += dPde[k]! * dPde[k]! * inv;
        for (let j = 0; j < K; j++) {
          const dj = dPdc[k * K + j]!;
          if (dj === 0) continue;
          Iec[j]! += dPde[k]! * dj * inv;
          for (let l = 0; l < K; l++) Icc[j * K + l]! += dj * dPdc[k * K + l]! * inv;
        }
      }
      const w = wv[i]!;
      const y = yv[i]!;
      const ge = dPde[y]! / Pb[y]!;
      let nz = 0;
      for (let p = 0; p < P; p++) {
        const xp = X[i * P + p]!;
        if (xp !== 0) {
          zIdx[nz] = p;
          zVal[nz++] = xp;
        }
      }
      for (let j = 0; j < K; j++) {
        cCols[j * 2] = CI + j;
        cCols[j * 2 + 1] = SC + grp(j) * nS + si[i]!;
      }
      for (let r = 0; r < nz; r++) {
        const pr = zIdx[r]!;
        const xr = zVal[r]!;
        b[pr]! += w * ge * xr;
        for (let s2 = 0; s2 < nz; s2++) A[pr * D + zIdx[s2]!]! += w * Iee * xr * zVal[s2]!;
        for (let j = 0; j < K; j++) {
          const v = w * Iec[j]! * xr;
          for (let m = 0; m < 2; m++) {
            const col = cCols[j * 2 + m]!;
            A[pr * D + col]! += v;
            A[col * D + pr]! += v;
          }
        }
      }
      for (let j = 0; j < K; j++) {
        const gj = (w * dPdc[y * K + j]!) / Pb[y]!;
        for (let m = 0; m < 2; m++) b[cCols[j * 2 + m]!]! += gj;
        for (let l = 0; l < K; l++) {
          const v = w * Icc[j * K + l]!;
          if (v === 0) continue;
          for (let m = 0; m < 2; m++) for (let m2 = 0; m2 < 2; m2++) A[cCols[j * 2 + m]! * D + cCols[l * 2 + m2]!]! += v;
        }
      }
    }
    for (let r = 0; r < D; r++) {
      let lv = 0;
      for (let s2 = 0; s2 < D; s2++) {
        const L = Lam[r * D + s2]!;
        if (L !== 0) {
          A[r * D + s2]! += L;
          lv += L * fixed[s2]!;
        }
      }
      b[r]! -= lv;
    }
  };
  const cutsOrdered = (step: Float64Array, scale: number): boolean => {
    for (let t = 0; t < nS; t++) {
      for (let j = 1; j < K; j++) {
        const hiOff = SC + grp(j - 1) * nS + t;
        const loOff = SC + grp(j) * nS + t;
        const hi = c[j - 1]! + scale * step[CI + j - 1]! + (fixed[hiOff]! + scale * step[hiOff]!);
        const lo = c[j]! + scale * step[CI + j]! + (fixed[loOff]! + scale * step[loOff]!);
        if (lo > hi - 1e-4) return false;
      }
    }
    return true;
  };
  const updateFixed = (): number => {
    buildDense();
    const step = choleskySolve(cholesky(A, D), b, D);
    let mx = 0;
    for (let k = 0; k < D; k++) mx = Math.max(mx, Math.abs(step[k]!));
    let scale = mx > 1 ? 1 / mx : 1;
    for (let tries = 0; tries < 40 && !cutsOrdered(step, scale); tries++) scale *= 0.5;
    for (let k = 0; k < D; k++) fixed[k]! += scale * step[k]!;
    for (let i = 0; i < N; i++) {
      let de = 0;
      for (let p = 0; p < P; p++) de += X[i * P + p]! * step[p]!;
      eta[i]! += scale * de;
    }
    refreshCuts();
    return mx * scale;
  };

  // ── main loop ──
  let iter = 0;
  let converged = false;
  let lastMax = Infinity;
  for (iter = 1; iter <= o.maxIter; iter++) {
    let mx = updateFixed();
    mx = Math.max(mx, updateDiag(theta, ai, nTheta, 1, o.sigmaTheta));
    mx = Math.max(mx, updateDiag(delta, di, nDelta, 1, o.sigmaDelta));
    mx = Math.max(mx, updateDiag(beta, bi, nBeta, -1, o.sigmaBeta));
    lastMax = mx;
    if (mx < o.tol) {
      converged = true;
      break;
    }
  }
  recomputeEta();

  // ── summaries: conditional Laplace SDs for the random effects ──
  let logLik = 0;
  let wSum = 0;
  for (let i = 0; i < N; i++) {
    etaStats(eta[i]!, yv[i]!, cuts(i), Pb, fb, st);
    logLik += wv[i]! * st[2]!;
    wSum += wv[i]!;
  }
  const levels = (keys: Map<string, number>, values: Float64Array, idx: Int32Array, sigma: number): Record<string, IrtLevel> => {
    const nLev = keys.size;
    accumulate(idx, nLev, 1);
    const n = new Int32Array(nLev);
    const ne = new Float64Array(nLev);
    const last = new Int32Array(nLev).fill(-1);
    for (let i = 0; i < N; i++) {
      const l = idx[i]!;
      n[l]!++;
      ne[l]! += wv[i]!;
      const s = attacks[i]!.seasonIndex;
      if (s > last[l]!) last[l] = s;
    }
    const out: Record<string, IrtLevel> = {};
    for (const [k, l] of keys) {
      const sd = 1 / Math.sqrt(H[l]! + 1 / (sigma * sigma));
      out[k] = [round6(values[l]!), round6(sd), n[l]!, round6(ne[l]!), last[l]!];
    }
    return out;
  };
  const thetaOut = levels(thetaKeys, theta, ai, o.sigmaTheta);
  const deltaOut = levels(deltaKeys, delta, di, o.sigmaDelta);
  const betaOut = levels(betaKeys, beta, bi, o.sigmaBeta);

  // Marginal covariance of the dense block (final Fisher + prior). Season levels are reported with the
  // SD of (offset + its cutpoint), the quantity used in prediction: offsets and cutpoints share a
  // prior-only-identified common shift.
  buildDense();
  const Lc = cholesky(A, D);
  const Ainv = new Float64Array(D * D);
  const unit = new Float64Array(D);
  for (let k = 0; k < D; k++) {
    unit.fill(0);
    unit[k] = 1;
    const col = choleskySolve(Lc, unit, D);
    for (let r = 0; r < D; r++) Ainv[r * D + k] = col[r]!;
  }
  const cov = (r: number, k: number): number => Ainv[r * D + k]!;
  const gamma: Partial<Record<IrtFeature, number>> = {};
  const gammaSd: Partial<Record<IrtFeature, number>> = {};
  feats.forEach((f, p) => {
    gamma[f] = round6(fixed[p]!);
    gammaSd[f] = round6(Math.sqrt(Math.max(0, cov(p, p))));
  });
  const levelVar = (g: number, t: number, j: number): number => {
    const r = SC + g * nS + t;
    const cj = CI + j;
    return Math.max(0, cov(r, r) + cov(cj, cj) + 2 * cov(r, cj));
  };
  const seasonN = new Int32Array(nS);
  for (let i = 0; i < N; i++) seasonN[si[i]!]!++;
  const seasonLevels: Record<string, IrtSeasonLevel> = {};
  for (let t = 0; t < nS; t++) {
    seasonLevels[String(t + S0)] = [
      round6(fixed[SC + grp(K - 1) * nS + t]!),
      round6(Math.sqrt(levelVar(grp(K - 1), t, K - 1))),
      round6(fixed[SC + t]!),
      round6(Math.sqrt(levelVar(0, t, K - 2))),
      seasonN[t]!,
    ];
  }

  // League tiers of every listed season, so predictions for any listed season (including one after the
  // training data, e.g. a new season in preparation) use that season's league.
  const leagueTiers: Record<string, number | null> = {};
  for (const [s, tier] of [...tiers.entries()].sort((x, y) => x[0] - y[0])) leagueTiers[String(s)] = tier;
  let refLeagueTier: number | null = null;
  if (options.refLeagueTier !== undefined) refLeagueTier = options.refLeagueTier;
  else if (typeof tierAt(ref) === 'number') refLeagueTier = tierAt(ref);
  else {
    let best = -Infinity;
    for (const a of attacks) {
      const t = tierAt(a.seasonIndex);
      if (typeof t === 'number' && a.seasonIndex <= ref && a.seasonIndex > best) {
        best = a.seasonIndex;
        refLeagueTier = t;
      }
    }
  }

  return {
    kind: 'ordinal-irt',
    version: 1,
    fittedAt: options.fittedAt ?? new Date(0).toISOString(),
    latestSeasonIndex: maxSeason,
    refSeasonIndex: ref,
    refLeagueTier,
    hyper: {
      halfLife: Number.isFinite(o.halfLife) ? o.halfLife : null,
      sigmaTheta: o.sigmaTheta,
      sigmaDelta: o.sigmaDelta,
      sigmaBeta: o.sigmaBeta,
      tau: o.tau,
      tauLow: o.tauLow,
      sigmaGamma: o.sigmaGamma,
    },
    features: feats,
    gamma,
    gammaSd,
    cutpoints: [round6(c[0]!), round6(c[1]!), round6(c[2]!)],
    seasons: seasonLevels,
    leagueTiers,
    theta: thetaOut,
    delta: deltaOut,
    beta: betaOut,
    fitInfo: {
      nObs: N,
      nTheta,
      nDelta,
      nBeta,
      nSeasonLevels: nS,
      iterations: Math.min(iter, o.maxIter),
      converged,
      lastMaxStep: lastMax,
      weightedLogLik: round6(logLik),
      weightSum: round6(wSum),
    },
  };
}

// ───────────────────────────────────────── Runtime model ─────────────────────────────────────────

/** Season offsets for a season index: hi = 3★ threshold, lo = >=1★/>=2★ thresholds, as [mean, variance]. */
interface SeasonOffsets {
  hi: [number, number];
  lo: [number, number];
}

/**
 * Build the runtime model (cheap: no preprocessing beyond a few lookups, safe for the Worker's CPU budget).
 *  - predict(m): star distribution; `m.seasonIndex` defaults to params.refSeasonIndex. A season beyond the
 *    fitted range is forecast by the random walk (wider, flatter prediction).
 *  - rating(tag, th, seasonIndex?): expected 3★ vs an average same-TH base in the reference season (or in
 *    `seasonIndex`'s environment when given), mirror position (median lineup position for xTriple, centre of the
 *    top third for xTripleTop), ~80% interval from the posterior SD of theta + delta. Ratings use point season
 *    offsets (no season-variance flattening).
 */
export function createIrtModel(params: IrtParams): RatingModel {
  const h = params.hyper;
  const feats = params.features;
  const featFns = feats.map((f) => {
    const fn = FEATURES[f];
    if (!fn) throw new Error(`createIrtModel: unknown feature ${String(f)}`);
    return fn;
  });
  const gam = feats.map((f) => params.gamma[f] ?? 0);
  const cut = params.cutpoints;
  const ref = params.refSeasonIndex;
  let firstSeason = Infinity;
  let lastSeason = -Infinity;
  for (const k of Object.keys(params.seasons)) {
    const s = Number(k);
    if (s < firstSeason) firstSeason = s;
    if (s > lastSeason) lastSeason = s;
  }
  const lowVarRatio = (h.tauLow / h.tau) ** 2;

  const seasonOffsets = (s: number): SeasonOffsets => {
    const pick = (e: IrtSeasonLevel, extraVar: number): SeasonOffsets => ({
      hi: [e[0], e[1] * e[1] + extraVar],
      lo: [e[2], e[3] * e[3] + extraVar * lowVarRatio],
    });
    const se = params.seasons[String(s)];
    if (se) return pick(se, 0);
    if (!Number.isFinite(lastSeason)) return { hi: [0, h.tau * h.tau], lo: [0, h.tau * h.tau] };
    const edge = s > lastSeason ? lastSeason : firstSeason;
    return pick(params.seasons[String(edge)]!, h.tau * h.tau * Math.abs(s - edge));
  };
  const tierFor = (s: number): number | null => {
    const t = params.leagueTiers[String(s)];
    return typeof t === 'number' ? t : params.refLeagueTier;
  };
  /** eta without cutpoints/season offsets. */
  const linear = (m: MatchupInput, s: number, attackerEffect: boolean, defenderEffect: boolean): number => {
    let mean = 0;
    if (attackerEffect && m.attackerTag) {
      const t = params.theta[m.attackerTag];
      if (t) mean += t[0];
      const d = params.delta[`${m.attackerTag}|${m.attackerTH}`];
      if (d) mean += d[0];
    }
    if (defenderEffect && m.defenderTag) {
      const b = params.beta[`${m.defenderTag}|${m.defenderTH}`];
      if (b) mean -= b[0];
    }
    const tier = tierFor(s);
    for (let j = 0; j < featFns.length; j++) mean += gam[j]! * featFns[j]!(m, tier);
    return mean;
  };

  const predict = (m: MatchupInput, opts: PredictOptions = {}): StarDist => {
    const s = m.seasonIndex ?? ref;
    const mean = linear(m, s, opts.attackerEffect !== false, opts.defenderEffect !== false);
    const so = seasonOffsets(s);
    const F = [0, 0, 0];
    for (let j = 0; j < K; j++) {
      const [om, ov] = j === K - 1 ? so.hi : so.lo;
      const z = mean + cut[j]! + om;
      const kappa = ov > 0 ? 1 / Math.sqrt(1 + (Math.PI * ov) / 8) : 1;
      F[j] = sigmoid(kappa * z);
    }
    for (let j = 1; j < K; j++) if (F[j]! > F[j - 1]!) F[j] = F[j - 1]!;
    return [1 - F[0]!, F[0]! - F[1]!, F[1]! - F[2]!, F[2]!];
  };

  const rating = (tag: Tag, th: number, seasonIndex?: number): PlayerRating => {
    const s = seasonIndex ?? ref;
    const t = params.theta[tag];
    const d = params.delta[`${tag}|${th}`];
    let skill = 0;
    let v = 0;
    skill += t ? t[0] : 0;
    v += t ? t[1] * t[1] : h.sigmaTheta * h.sigmaTheta;
    skill += d ? d[0] : 0;
    v += d ? d[1] * d[1] : h.sigmaDelta * h.sigmaDelta;
    const sd = Math.sqrt(v);
    const at = (pct: number) => {
      const m: MatchupInput = { attackerTH: th, defenderTH: th, attackerRankPct: pct, defenderRankPct: pct, isCleanup: false, seasonIndex: s };
      const base = linear(m, s, false, false) + seasonOffsets(s).hi[0] + cut[K - 1]!;
      return {
        p3: round6(sigmoid(base + skill)),
        lo80: round6(sigmoid(base + skill - Z80 * sd)),
        hi80: round6(sigmoid(base + skill + Z80 * sd)),
      };
    };
    const median = at(0.5);
    const top = at(1 / 6);
    const n = t ? t[2] : 0;
    const skillSd = round6(sd);
    return {
      tag,
      th,
      skill: round6(skill),
      skillSd,
      xTriple: median.p3,
      xTripleTop: top.p3,
      xTripleLow: median.lo80,
      xTripleHigh: median.hi80,
      nEff: t ? t[3] : 0,
      n,
      confidence: n < 15 || skillSd > 0.6 ? 'low' : n >= 40 && skillSd <= 0.45 ? 'high' : 'medium',
    };
  };

  return { params, predict, rating, knowsAttacker: (tag) => params.theta[tag] !== undefined };
}

// ───────────────────────────────────────── Pruning ─────────────────────────────────────────

/**
 * Shrink params for publishing (snapshot.json): keep theta/delta/beta levels last seen at or after
 * `minSeasonIndex` (default refSeasonIndex - 1) plus every level of a tag in `keepTags` (e.g. our roster
 * and the current group). Dropped players fall back to their prior (0), so predictions involving only
 * kept players are unchanged; season levels, tiers and fixed effects are kept in full.
 */
export function pruneIrtParams(
  params: IrtParams,
  opts: { minSeasonIndex?: number; keepTags?: Iterable<Tag> } = {},
): IrtParams {
  const minSeason = opts.minSeasonIndex ?? params.refSeasonIndex - 1;
  const keep = new Set(opts.keepTags ?? []);
  const tagOf = (k: string): string => {
    const i = k.lastIndexOf('|');
    return i >= 0 ? k.slice(0, i) : k;
  };
  const filt = (obj: Record<string, IrtLevel>): Record<string, IrtLevel> => {
    const out: Record<string, IrtLevel> = {};
    for (const [k, v] of Object.entries(obj)) if (v[4] >= minSeason || keep.has(tagOf(k))) out[k] = v;
    return out;
  };
  return { ...params, theta: filt(params.theta), delta: filt(params.delta), beta: filt(params.beta) };
}

/** Type guard for params produced by fitIrtModel. */
export function isIrtParams(p: ModelParams): p is IrtParams {
  return p.kind === 'ordinal-irt';
}
