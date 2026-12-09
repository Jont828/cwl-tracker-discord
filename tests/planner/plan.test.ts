import { describe, expect, it } from 'vitest';
import type { RatingModel } from '../../src/core/analytics/types';
import { createBaselineModel, fitBaselineModel, type BaselineParams } from '../../src/core/model/baseline';
import { buildWarPlan } from '../../src/core/planner/plan';
import { baseDifficulty, lineupSize, matchupFor, maxStarsDist, warStateFor } from '../../src/core/planner/state';
import { isolateName as iso } from '../../src/core/text';
import type { Attack, Tag, War, WarMember, WarSide } from '../../src/core/types';
import { loadDataset, loadSeasons, OUR_CLAN } from '../helpers/data';

const NOW = '2026-12-08T00:00:00.000Z';
const THEM = '#2THEM';

const baseParams = fitBaselineModel(loadDataset().attacks, { fittedAt: NOW });
/** Real baseline model plus synthetic attackers with fixed skill shifts. */
function modelWith(deltas: Record<Tag, number>): RatingModel {
  const attackers: BaselineParams['attackers'] = { ...baseParams.attackers };
  for (const [tag, delta] of Object.entries(deltas)) attackers[tag] = { delta, sd: 0.15, n: 200, nEff: 80, th: 19 };
  return createBaselineModel({ ...baseParams, attackers });
}

function member(tag: Tag, th: number, rank: number, attacks: Omit<Attack, 'attackerTag'>[] = []): WarMember {
  return { tag, name: tag.slice(1), th, mapPosition: rank * 2, rank, attacks: attacks.map((a) => ({ ...a, attackerTag: tag })) };
}

function side(tag: Tag, members: WarMember[]): WarSide {
  const best = new Map<Tag, number>();
  for (const m of members) for (const a of m.attacks) best.set(a.defenderTag, Math.max(best.get(a.defenderTag) ?? 0, a.stars));
  const stars = [...best.values()].reduce((s, x) => s + x, 0);
  const attacksUsed = members.reduce((s, m) => s + m.attacks.length, 0);
  return { tag, name: tag === OUR_CLAN ? 'Reddit Alpha' : 'Opponent', stars, destruction: 0, attacksUsed, members };
}

function makeWar(us: WarMember[], them: WarMember[], state: War['state'], opts: { ourSide?: 0 | 1; attacksPerMember?: number } = {}): War {
  const ours = side(OUR_CLAN, us);
  const theirs = side(THEM, them);
  return {
    warTag: '#WAR1',
    season: '2026-12-01',
    round: 6,
    state,
    teamSize: Math.max(us.length, them.length),
    attacksPerMember: opts.attacksPerMember ?? 1,
    sides: opts.ourSide === 1 ? [theirs, ours] : [ours, theirs],
  };
}

/** 15 TH19 attackers: "#PERFECT" at lineup #8, weak hitters elsewhere (slightly different skill to avoid ties). */
const ourTags = Array.from({ length: 15 }, (_, i) => (i === 7 ? '#PERFECT' : `#WEAK${i + 1}`));
const deltas: Record<Tag, number> = Object.fromEntries(ourTags.map((t, i) => [t, t === '#PERFECT' ? 9 : -1.6 + i * 0.04]));
const model = modelWith(deltas);
const enemyTH = (rank: number) => (rank === 1 ? 20 : rank >= 13 ? 18 : 19);
/** Enemy lineup: a lone TH20 at #1 (the hardest base), TH19s, and TH18s at #13–#15. */
const enemy = () => Array.from({ length: 15 }, (_, i) => member(`#E${i + 1}`, enemyTH(i + 1), i + 1));

describe('buildWarPlan — preparation (full plan)', () => {
  const war = makeWar(ourTags.map((t, i) => member(t, 19, i + 1)), enemy(), 'preparation');
  const plan = buildWarPlan(war, OUR_CLAN, model, { generatedAt: NOW });

  it('assigns every attacker to a distinct base with sequences 1..n', () => {
    expect(plan.rows).toHaveLength(15);
    expect(new Set(plan.rows.map((r) => r.attackerTag)).size).toBe(15);
    expect(new Set(plan.rows.map((r) => r.defenderTag)).size).toBe(15);
    expect(plan.rows.map((r) => r.sequence)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(plan.attacksLeft).toBe(15);
    expect(plan.generatedAt).toBe(NOW);
    expect(plan.opponent).toEqual({ tag: THEM, name: 'Opponent' });
    for (const r of plan.rows) {
      expect(r.currentStars).toBe(0);
      expect(r.pTriple).toBeGreaterThan(0);
      expect(r.pTriple).toBeLessThanOrEqual(1);
      expect(r.expectedNewStars).toBeGreaterThan(0);
      expect(r.expectedNewStars).toBeLessThanOrEqual(3);
    }
  });

  it('gives the perfect attacker the hardest base and sequence 1', () => {
    const size = lineupSize(war, war.sides[0], war.sides[1]);
    const hardest = [...war.sides[1].members].sort(
      (a, b) => baseDifficulty(model, war.sides[0].members, a, size) - baseDifficulty(model, war.sides[0].members, b, size),
    )[0]!;
    expect(hardest.tag).toBe('#E1'); // the lone TH20
    const first = plan.rows[0]!;
    expect(first.attackerTag).toBe('#PERFECT');
    expect(first.defenderTag).toBe(hardest.tag);
    expect(first.sequence).toBe(1);
    expect(first.pTriple).toBeGreaterThan(0.99);
  });

  it('sequences in waves: the anchor first, the TH18 freebies next, then everyone else hardest base first', () => {
    // …and the anchor's backup last: they hold their own hit until the release time.
    expect(plan.rows.map((r) => r.wave)).toEqual([1, 1, 1, 1, ...Array<number>(10).fill(2), 3]);
    expect(plan.rows.at(-1)).toMatchObject({ attackerTag: plan.rows[0]!.backupTag, backupFor: { defenderTag: '#E1', attackerTag: '#PERFECT' } });
    expect(plan.rows[0]).toMatchObject({ attackerTag: '#PERFECT', reserved: true, wave: 1 });
    expect(plan.rows.slice(1, 4).map((r) => r.defenderTH)).toEqual([18, 18, 18]);
    expect(plan.rows.slice(1, 4).every((r) => !r.reserved)).toBe(true);
    const size = lineupSize(war, war.sides[0], war.sides[1]);
    const difficulty = (tag: Tag) => baseDifficulty(model, war.sides[0].members, war.sides[1].members.find((m) => m.tag === tag)!, size);
    const wave2 = plan.rows.filter((r) => r.wave === 2).map((r) => difficulty(r.defenderTag));
    expect(wave2).toEqual([...wave2].sort((a, b) => a - b));
  });

  it('expected final stars = current stars + the rows’ expected gains', () => {
    const sum = plan.rows.reduce((s, r) => s + r.expectedNewStars, 0);
    expect(plan.expectedFinalStars).toBeCloseTo(sum, 9);
    expect(plan.openBases).toHaveLength(15);
    expect(plan.openBases.every((b) => b.bestAttacker === 'PERFECT')).toBe(true);
  });

  it('writes 3–6 short notes: reservation with its backup, freebies, waves and the re-plan reminder', () => {
    expect(plan.notes.length).toBeGreaterThanOrEqual(3);
    expect(plan.notes.length).toBeLessThanOrEqual(6);
    const backup = plan.rows[0]!.backupName!;
    expect(backup).toMatch(/^WEAK/);
    // Names inside notes are bidi-isolated (FSI … PDI).
    expect(plan.notes.some((n) => n.startsWith(`Reserved: #1 for ${iso('PERFECT')} (backup ${iso(backup)})`))).toBe(true);
    expect(plan.notes.some((n) => n.includes('Re-run /cwl plan after any failed hit'))).toBe(true);
    expect(plan.notes.some((n) => /^TH18 freebies: #13 \u2068WEAK\d+\u2069, #14 \u2068WEAK\d+\u2069 and #15 \u2068WEAK\d+\u2069 — wave 1/.test(n))).toBe(true);
  });

  it('marks a reach-up the plan asks for as planned — not an overreach', () => {
    const reaches = plan.rows.filter((r) => r.slot === 1 && !r.reserved && !r.backupFor && r.attackerRank - r.defenderRank >= 5 && r.pTriple < 0.7);
    expect(reaches.length).toBeGreaterThan(0);
    for (const r of reaches) expect(r.note).toMatch(/^Planned reach \(3★ odds \d+%\) — the plan needs you here, not an overreach/);
  });

  it('is identical when our clan is sides[1]', () => {
    const flipped = makeWar(ourTags.map((t, i) => member(t, 19, i + 1)), enemy(), 'preparation', { ourSide: 1 });
    expect(buildWarPlan(flipped, OUR_CLAN, model, { generatedAt: NOW })).toEqual(plan);
  });

  it('throws when our clan is not in the war', () => {
    expect(() => buildWarPlan(war, '#NOTUS', model, { generatedAt: NOW })).toThrow(/not in war/);
  });
});

describe('buildWarPlan — live re-plan', () => {
  // Three of ours have attacked: #WEAK1 tripled #E5, #WEAK2 2★ on #E3, #WEAK3 1★ on #E14.
  const us = ourTags.map((t, i) => {
    if (t === '#WEAK1') return member(t, 19, i + 1, [{ defenderTag: '#E5', stars: 3, destruction: 100, order: 1, duration: 150 }]);
    if (t === '#WEAK2') return member(t, 19, i + 1, [{ defenderTag: '#E3', stars: 2, destruction: 80, order: 3, duration: 180 }]);
    if (t === '#WEAK3') return member(t, 19, i + 1, [{ defenderTag: '#E14', stars: 1, destruction: 45, order: 4, duration: 180 }]);
    return member(t, 19, i + 1);
  });
  const war = makeWar(us, enemy(), 'inWar', { ourSide: 1 });
  const plan = buildWarPlan(war, OUR_CLAN, model, { generatedAt: NOW });

  it('only plans for attackers who still have an attack', () => {
    expect(plan.attacksLeft).toBe(12);
    expect(plan.rows).toHaveLength(12);
    const planned = new Set(plan.rows.map((r) => r.attackerTag));
    for (const t of ['#WEAK1', '#WEAK2', '#WEAK3']) expect(planned.has(t)).toBe(false);
  });

  it('gives tripled bases no value: never targeted, not listed as open', () => {
    expect(plan.rows.some((r) => r.defenderTag === '#E5')).toBe(false);
    expect(plan.openBases.map((b) => b.defenderTag)).not.toContain('#E5');
    expect(plan.openBases).toHaveLength(14);
  });

  it('values partially starred bases by NEW stars only', () => {
    const e3 = plan.openBases.find((b) => b.defenderTag === '#E3')!;
    expect(e3.currentStars).toBe(2);
    const row = plan.rows.find((r) => r.defenderTag === '#E3');
    if (row) {
      expect(row.currentStars).toBe(2);
      expect(row.expectedNewStars).toBeCloseTo(row.pTriple, 9); // only the 3rd star is left
    }
    const e14 = plan.rows.find((r) => r.defenderTag === '#E14');
    if (e14) expect(e14.expectedNewStars).toBeLessThan(2 + 1e-9);
  });

  it('keeps the perfect attacker on the hardest open base, first in sequence', () => {
    expect(plan.rows[0]!.attackerTag).toBe('#PERFECT');
    expect(plan.rows[0]!.defenderTag).toBe('#E1');
  });

  it('reports the live score and expected finish', () => {
    expect(plan.ourStars).toBe(6);
    const gain = plan.rows.reduce((s, r) => s + r.expectedNewStars, 0);
    expect(plan.expectedFinalStars).toBeCloseTo(6 + gain, 9);
    expect(plan.notes[0]).toMatch(/^Live: 6★ now, 12 attacks left, 14 bases open/);
  });

  it('returns no rows once the war has ended', () => {
    const ended = buildWarPlan({ ...war, state: 'warEnded' }, OUR_CLAN, model, { generatedAt: NOW });
    expect(ended.rows).toHaveLength(0);
    expect(ended.attacksLeft).toBe(0);
    expect(ended.notes[0]).toMatch(/^War is over: 6★ vs 0★/);
    expect(ended.notes.length).toBeGreaterThanOrEqual(3);
  });
});

describe('buildWarPlan — backup (cleanup) slots', () => {
  // Unequal lineups: 5 attackers left, only 2 bases (e.g. a short opponent lineup).
  const tags = ['#A1', '#A2', '#A3', '#A4', '#A5'];
  const m = modelWith({ '#A1': 1.2, '#A2': 0.4, '#A3': -0.3, '#A4': -0.9, '#A5': -1.4 });
  const them = [member('#B1', 19, 1), member('#B2', 19, 2)];
  const war = makeWar(tags.map((t, i) => member(t, 19, i + 1)), them, 'inWar');
  const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });

  /** E[max(best=0, S of the given attackers)] per base, summed — the true objective of an assignment. */
  function objective(groups: string[][]): number {
    const { us, them: theirs } = warStateFor(war, OUR_CLAN);
    const size = lineupSize(war, us, theirs);
    return groups.reduce((total, group, b) => {
      const dists = group.map((t, pos) => m.predict(matchupFor(us.members.find((x) => x.tag === t)!, theirs.members[b]!, size, pos)));
      const d = maxStarsDist(0, dists);
      return total + d[1] + 2 * d[2] + 3 * d[3];
    }, 0);
  }

  it('assigns every remaining attacker, backups after all first slots', () => {
    expect(plan.rows).toHaveLength(5);
    const firsts = plan.rows.slice(0, 2);
    expect(new Set(firsts.map((r) => r.defenderTag)).size).toBe(2);
    for (const r of plan.rows.slice(2)) {
      expect(r.note).toMatch(/^Backup/);
      expect(r.expectedNewStars).toBeLessThan(Math.min(...firsts.map((f) => f.expectedNewStars)));
    }
    expect(plan.notes.some((n) => n.startsWith('More attackers than open bases'))).toBe(true);
  });

  it('matches the brute-force optimum over all 2^5 splits', () => {
    let best = 0;
    for (let mask = 0; mask < 32; mask++) {
      const groups: string[][] = [[], []];
      tags.forEach((t, i) => groups[(mask >> i) & 1]!.push(t));
      // order each base's attackers strongest-first, as the planner does
      for (const g of groups) g.sort((x, y) => tags.indexOf(x) - tags.indexOf(y));
      best = Math.max(best, objective(groups));
    }
    const planned = plan.rows.reduce((s, r) => s + r.expectedNewStars, 0);
    expect(planned).toBeCloseTo(best, 6);
    expect(plan.expectedFinalStars).toBeCloseTo(best, 6);
  });
});

describe('buildWarPlan — edge cases', () => {
  it('reports when every base is already tripled', () => {
    const us = [
      member('#A1', 19, 1, [{ defenderTag: '#B1', stars: 3, destruction: 100, order: 1, duration: 90 }]),
      member('#A2', 19, 2, [{ defenderTag: '#B2', stars: 3, destruction: 100, order: 2, duration: 90 }]),
      member('#A3', 19, 3),
    ];
    const plan = buildWarPlan(makeWar(us, [member('#B1', 19, 1), member('#B2', 19, 2)], 'inWar'), OUR_CLAN, model, { generatedAt: NOW });
    expect(plan.rows).toHaveLength(0);
    expect(plan.attacksLeft).toBe(1);
    expect(plan.openBases).toHaveLength(0);
    expect(plan.notes[0]).toMatch(/^All 2 bases are already 3★ \(6★\)/);
    expect(plan.notes.length).toBeGreaterThanOrEqual(3);
  });
});

describe('buildWarPlan — real war (2026-12-01 round 5, replayed as preparation)', () => {
  const real = createBaselineModel(baseParams);
  const season = loadSeasons().find((s) => s.id === '2026-12-01')!;
  const war = season.wars.find((w) => w.round === 5 && w.sides.some((s) => s.tag === OUR_CLAN))!;
  const unplayed = (s: WarSide): WarSide => ({ ...s, stars: 0, destruction: 0, attacksUsed: 0, members: s.members.map((x) => ({ ...x, attacks: [] })) });
  const prep: War = { ...war, state: 'preparation', sides: [unplayed(war.sides[0]), unplayed(war.sides[1])] };
  const plan = buildWarPlan(prep, OUR_CLAN, real, { generatedAt: NOW });

  it('puts Lord Thanatos on a top base early', () => {
    const row = plan.rows.find((r) => r.attackerTag === '#JPYJVQYG')!;
    expect(row.sequence).toBeLessThanOrEqual(3);
    expect(row.defenderRank).toBeLessThanOrEqual(5);
    expect(plan.rows).toHaveLength(15);
    expect(plan.expectedFinalStars).toBeGreaterThan(35);
    expect(plan.expectedFinalStars).toBeLessThan(45);
  });

  it('gives the enemy TH18s to weaker hitters, early in wave 1 right after the reserved anchors', () => {
    const th18 = plan.rows.filter((r) => r.defenderTH === 18);
    expect(th18.length).toBe(3);
    const anchors = plan.rows.filter((r) => r.reserved && r.defenderTH >= 19).length;
    expect(plan.rows.slice(0, anchors).every((r) => r.reserved && r.wave === 1)).toBe(true);
    expect(th18.map((r) => r.sequence).sort((a, b) => a - b)).toEqual([anchors + 1, anchors + 2, anchors + 3]);
    expect(th18.every((r) => r.wave === 1)).toBe(true);
    const ratingOf = (t: Tag) => real.rating(t, 19).xTripleTop;
    const median = [...plan.rows.map((r) => ratingOf(r.attackerTag))].sort((a, b) => a - b)[7]!;
    expect(th18.every((r) => ratingOf(r.attackerTag) <= median)).toBe(true);
  });

  it('runs fast enough for a Worker request', () => {
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) buildWarPlan(prep, OUR_CLAN, real, { generatedAt: NOW });
    expect((performance.now() - t0) / 20).toBeLessThan(25);
  });
});

describe('buildWarPlan — more attackers than open bases (backup slots)', () => {
  it('15 attackers vs 14 bases: every attacker planned once, every base covered', () => {
    const m = modelWith(Object.fromEntries(ourTags.map((t, i) => [t, -1 + i * 0.13])));
    const war = makeWar(
      ourTags.map((t, i) => member(t, 19, i + 1)),
      Array.from({ length: 14 }, (_, i) => member(`#E${i + 1}`, i >= 11 ? 18 : 19, i + 1)),
      'preparation',
    );
    const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });
    expect(plan.rows).toHaveLength(15);
    expect(new Set(plan.rows.map((r) => r.attackerTag)).size).toBe(15);
    expect(new Set(plan.rows.map((r) => r.defenderTag)).size).toBe(14);
    expect(plan.rows.filter((r) => r.slot === 2)).toHaveLength(1);
    expect(plan.notes[0]).toMatch(/^Full plan: 15 attackers on 14 bases/);
  });

  it('a live state with 10 attackers left and 9 open bases covers every open base', () => {
    const m = modelWith(Object.fromEntries(ourTags.map((t, i) => [t, -1 + ((i * 7) % 15) * 0.12])));
    // Five of ours tripled five bases; one more base was tripled by an attack of… nobody else: 10 left vs 9 open.
    const done: Record<Tag, [Tag, number][]> = { '#WEAK1': [['#E1', 3]], '#WEAK2': [['#E2', 3]], '#WEAK3': [['#E3', 3]], '#WEAK4': [['#E4', 3]], '#WEAK5': [['#E5', 3]] };
    const us = ourTags.map((t, i) => member(t, 19, i + 1, (done[t] ?? []).map(([d, stars], k) => ({ defenderTag: d, stars, destruction: 100, order: i * 2 + k + 1, duration: 100 }))));
    const war = makeWar(us, Array.from({ length: 14 }, (_, i) => member(`#E${i + 1}`, 19, i + 1)), 'inWar');
    const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });
    expect(plan.rows).toHaveLength(10);
    expect(new Set(plan.rows.map((r) => r.attackerTag)).size).toBe(10);
    expect(new Set(plan.rows.map((r) => r.defenderTag)).size).toBe(9); // every open base, one of them with a backup
  });
});

describe('buildWarPlan — "Top base" means the top of their WHOLE lineup', () => {
  it('late in a war the bottom base left open is not called a top base', () => {
    // 13 bases tripled; #4 and #15 open; two of ours left.
    const tripled = Array.from({ length: 15 }, (_, i) => i + 1).filter((r) => r !== 4 && r !== 15);
    const us = ourTags.map((t, i) =>
      member(t, 19, i + 1, i < 13 ? [{ defenderTag: `#E${tripled[i]}`, stars: 3, destruction: 100, order: i + 1, duration: 100 }] : []),
    );
    const plan = buildWarPlan(makeWar(us, Array.from({ length: 15 }, (_, i) => member(`#E${i + 1}`, 19, i + 1)), 'inWar'), OUR_CLAN, model, { generatedAt: NOW });
    const bottom = plan.rows.find((r) => r.defenderRank === 15)!;
    expect(bottom.note ?? '').not.toMatch(/^Top base/);
    expect(bottom.hardness).toBeGreaterThan(3);
    expect(plan.rows.every((r) => r.hardness! >= 1 && r.hardness! <= 15 && r.avgPTriple! > 0 && r.avgPTriple! < 1)).toBe(true);
  });
});
