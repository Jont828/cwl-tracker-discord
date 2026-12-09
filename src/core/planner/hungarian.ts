/**
 * Rectangular linear assignment (Kuhn–Munkres / Hungarian algorithm with potentials) that
 * MAXIMIZES the total value of a rows × cols matrix (rows = attackers, cols = targets).
 *
 * Semantics (documented choice):
 * - Each row gets at most one column and each column at most one row.
 * - `-Infinity` (also `NaN` / missing cells in a ragged matrix) marks a FORBIDDEN pair that is never used.
 * - The solver first maximizes the NUMBER of assigned rows (min(rows, cols) whenever the allowed
 *   pairs permit it), then maximizes the total value among those assignments. So a row is still
 *   assigned even when all of its allowed values are <= 0 — the planner wants every attacker to get a
 *   target. A row is -1 only when it cannot be matched without a forbidden pair, or when there are
 *   more rows than columns.
 *
 * Complexity O(k²·K) with k = min(rows, cols), K = max(rows, cols). Deterministic: ties are broken by
 * index order, so the same input always yields the same assignment.
 */

export interface AssignmentResult {
  /** assignment[row] = assigned column index, or -1 when the row stays unassigned. */
  assignment: number[];
  /** Sum of value[row][assignment[row]] over assigned rows (0 when nothing is assigned). */
  total: number;
}

/** True for cells that may be used (finite numbers). */
function isAllowed(v: number | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Solve the maximum-value assignment problem for a (possibly rectangular) matrix.
 * @param value value[row][col]; -Infinity = forbidden. Values must not be +Infinity.
 */
export function solveAssignment(value: number[][]): AssignmentResult {
  const rows = value.length;
  const cols = value.reduce((mx, r) => Math.max(mx, r.length), 0);
  const assignment = new Array<number>(rows).fill(-1);
  if (rows === 0 || cols === 0) return { assignment, total: 0 };

  let maxAbs = 0;
  for (const row of value) {
    for (const v of row) {
      if (v === Number.POSITIVE_INFINITY) throw new RangeError('solveAssignment: +Infinity is not a valid value');
      if (isAllowed(v)) maxAbs = Math.max(maxAbs, Math.abs(v));
    }
  }

  // The core solver needs n <= m; transpose when there are more rows than columns.
  const transpose = rows > cols;
  const n = transpose ? cols : rows;
  const m = transpose ? rows : cols;
  const cell = (i: number, j: number): number | undefined => (transpose ? value[j]?.[i] : value[i]?.[j]);
  // A forbidden cell costs more than any difference in finite totals (2·n·maxAbs), so the solver
  // minimizes the number of forbidden cells used first — i.e. maximizes assigned rows — then cost.
  const big = 4 * (n + 1) * (maxAbs + 1);
  const cost = (i: number, j: number): number => {
    const v = cell(i, j);
    return isAllowed(v) ? -v : big;
  };

  const match = hungarianMinCost(n, m, cost);

  let total = 0;
  for (let i = 0; i < n; i++) {
    const j = match[i];
    const v = cell(i, j);
    if (!isAllowed(v)) continue; // forced onto a forbidden cell = unassigned
    total += v;
    if (transpose) assignment[j] = i;
    else assignment[i] = j;
  }
  return { assignment, total };
}

/**
 * Classic O(n²·m) Hungarian algorithm with row/column potentials (minimization, n <= m, all costs
 * finite). Returns match[row] = column for every row.
 */
function hungarianMinCost(n: number, m: number, cost: (i: number, j: number) => number): number[] {
  // 1-based arrays; column 0 is a virtual column used to start each augmenting path.
  const u = new Float64Array(n + 1);
  const v = new Float64Array(m + 1);
  const rowOfCol = new Int32Array(m + 1); // 0 = free
  const way = new Int32Array(m + 1);
  const minv = new Float64Array(m + 1);
  const used = new Uint8Array(m + 1);

  for (let i = 1; i <= n; i++) {
    rowOfCol[0] = i;
    let j0 = 0;
    minv.fill(Number.POSITIVE_INFINITY);
    used.fill(0);
    do {
      used[j0] = 1;
      const i0 = rowOfCol[j0];
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = cost(i0 - 1, j - 1) - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[rowOfCol[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (rowOfCol[j0] !== 0);
    // Augment along the alternating path back to the virtual column.
    do {
      const j1 = way[j0];
      rowOfCol[j0] = rowOfCol[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const match = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) {
    const r = rowOfCol[j];
    if (r > 0) match[r - 1] = j - 1;
  }
  return match;
}
