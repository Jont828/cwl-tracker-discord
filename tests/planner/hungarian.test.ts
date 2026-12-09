import { describe, expect, it } from 'vitest';
import { solveAssignment } from '../../src/core/planner/hungarian';

/** Small seeded PRNG (mulberry32) so the random cases are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Exhaustive search: maximize the number of assigned rows, then the total value. */
function bruteForce(value: number[][]): { cardinality: number; total: number } {
  const rows = value.length;
  const cols = value.reduce((m, r) => Math.max(m, r.length), 0);
  let best = { cardinality: 0, total: 0 };
  const usedCols = new Array<boolean>(cols).fill(false);
  const visit = (row: number, cardinality: number, total: number): void => {
    if (row === rows) {
      if (cardinality > best.cardinality || (cardinality === best.cardinality && total > best.total + 1e-12)) {
        best = { cardinality, total };
      }
      return;
    }
    visit(row + 1, cardinality, total); // leave this row unassigned
    for (let c = 0; c < cols; c++) {
      const v = value[row]![c];
      if (usedCols[c] || v === undefined || !Number.isFinite(v)) continue;
      usedCols[c] = true;
      visit(row + 1, cardinality + 1, total + v);
      usedCols[c] = false;
    }
  };
  visit(0, 0, 0);
  return best;
}

function checkValid(value: number[][], assignment: number[], total: number): number {
  const seen = new Set<number>();
  let sum = 0;
  let cardinality = 0;
  assignment.forEach((c, r) => {
    if (c === -1) return;
    expect(seen.has(c)).toBe(false);
    seen.add(c);
    const v = value[r]![c]!;
    expect(Number.isFinite(v)).toBe(true);
    sum += v;
    cardinality++;
  });
  expect(total).toBeCloseTo(sum, 9);
  return cardinality;
}

describe('solveAssignment', () => {
  it('handles empty and degenerate inputs', () => {
    expect(solveAssignment([])).toEqual({ assignment: [], total: 0 });
    expect(solveAssignment([[], []])).toEqual({ assignment: [-1, -1], total: 0 });
    expect(solveAssignment([[5]])).toEqual({ assignment: [0], total: 5 });
    expect(solveAssignment([[-Infinity]])).toEqual({ assignment: [-1], total: 0 });
  });

  it('maximizes (not minimizes) the total', () => {
    const { assignment, total } = solveAssignment([
      [1, 9],
      [8, 2],
    ]);
    expect(assignment).toEqual([1, 0]);
    expect(total).toBe(17);
  });

  it('assigns every row of a wide matrix even with non-positive values (max cardinality first)', () => {
    const { assignment, total } = solveAssignment([
      [-5, -1, -3],
      [-2, -4, 0],
    ]);
    expect(assignment).toEqual([1, 2]);
    expect(total).toBe(-1);
  });

  it('leaves the least valuable rows unassigned when rows exceed columns', () => {
    const { assignment, total } = solveAssignment([[1], [3], [2]]);
    expect(assignment).toEqual([-1, 0, -1]);
    expect(total).toBe(3);
  });

  it('never uses forbidden cells and reports unmatched rows as -1', () => {
    const F = -Infinity;
    const { assignment, total } = solveAssignment([
      [F, 1, F],
      [F, 2, F],
      [5, F, F],
    ]);
    // rows 0 and 1 compete for column 1; row 1 wins (2 > 1); row 0 has no other option.
    expect(assignment).toEqual([-1, 1, 0]);
    expect(total).toBe(7);
  });

  it('prefers more assignments over a higher total (documented semantics)', () => {
    const F = -Infinity;
    // Row 0 alone on column 0 is worth 10, but it would leave row 1 without a target;
    // assigning both rows (1 + 1) wins on cardinality.
    const { assignment, total } = solveAssignment([
      [10, 1],
      [1, F],
    ]);
    expect(assignment).toEqual([1, 0]);
    expect(total).toBe(2);
  });

  it('treats NaN and missing cells (ragged rows) as forbidden; rejects +Infinity', () => {
    const { assignment, total } = solveAssignment([[Number.NaN, 4], [3]]);
    expect(assignment).toEqual([1, 0]);
    expect(total).toBe(7);
    expect(() => solveAssignment([[Infinity]])).toThrow(RangeError);
  });

  it('matches brute force on 400 random small matrices (seeded)', () => {
    const rand = mulberry32(20261208);
    for (let trial = 0; trial < 400; trial++) {
      const rows = 1 + Math.floor(rand() * 6);
      const cols = 1 + Math.floor(rand() * 6);
      const forbiddenRate = trial % 3 === 0 ? 0 : rand() * 0.5;
      const integer = trial % 4 === 0; // integer values create many ties
      const value = Array.from({ length: rows }, () =>
        Array.from({ length: cols }, () => {
          if (rand() < forbiddenRate) return -Infinity;
          const v = rand() * 6 - 2;
          return integer ? Math.round(v) : v;
        }),
      );
      const result = solveAssignment(value);
      expect(result.assignment).toHaveLength(rows);
      const cardinality = checkValid(value, result.assignment, result.total);
      const expected = bruteForce(value);
      expect(cardinality).toBe(expected.cardinality);
      expect(result.total).toBeCloseTo(expected.total, 9);
    }
  });

  it('is deterministic and fast on planner-sized matrices', () => {
    const rand = mulberry32(7);
    const value = Array.from({ length: 15 }, () => Array.from({ length: 45 }, () => rand() * 3));
    const t0 = performance.now();
    const a = solveAssignment(value);
    const b = solveAssignment(value);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(a).toEqual(b);
    expect(a.assignment.every((c) => c >= 0)).toBe(true);
  });
});
