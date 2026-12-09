import { describe, expect, it } from 'vitest';
import type { RatingModel } from '../../src/core/analytics/types';
import { createBaselineModel, fitBaselineModel, type BaselineParams } from '../../src/core/model/baseline';
import { reviewWar } from '../../src/core/planner/review';
import { expectedNewStars, lineupSize, matchupFor, progressOf, warStateFor } from '../../src/core/planner/state';
import { isolateName as iso } from '../../src/core/text';
import type { Attack, Tag, War, WarMember, WarSide } from '../../src/core/types';
import { loadDataset, loadSeasons, OUR_CLAN } from '../helpers/data';

const NOW = '2026-12-08T00:00:00.000Z';
const THEM = '#2THEM';
const LORD_THANATOS = '#JPYJVQYG';

const dataset = loadDataset();
const baseParams = fitBaselineModel(dataset.attacks, { fittedAt: NOW });
const realModel = createBaselineModel(baseParams);

function modelWith(deltas: Record<Tag, number>): RatingModel {
  const attackers: BaselineParams['attackers'] = { ...baseParams.attackers };
  for (const [tag, delta] of Object.entries(deltas)) attackers[tag] = { delta, sd: 0.15, n: 200, nEff: 80, th: 19 };
  return createBaselineModel({ ...baseParams, attackers });
}

type Hit = [defenderTag: Tag, stars: number, order: number];
function member(tag: Tag, th: number, rank: number, hits: Hit[] = []): WarMember {
  const attacks: Attack[] = hits.map(([defenderTag, stars, order]) => ({
    attackerTag: tag,
    defenderTag,
    stars,
    destruction: stars === 3 ? 100 : 40 + stars * 20,
    order,
    duration: 120,
  }));
  return { tag, name: tag.slice(1), th, mapPosition: rank + 10, rank, attacks };
}

function side(tag: Tag, members: WarMember[], destruction = 50): WarSide {
  const best = new Map<Tag, number>();
  for (const m of members) for (const a of m.attacks) best.set(a.defenderTag, Math.max(best.get(a.defenderTag) ?? 0, a.stars));
  const stars = [...best.values()].reduce((s, x) => s + x, 0);
  return { tag, name: tag === OUR_CLAN ? 'Reddit Alpha' : 'Opponent', stars, destruction, attacksUsed: members.reduce((s, m) => s + m.attacks.length, 0), members };
}

function makeWar(us: WarMember[], them: WarMember[], state: War['state'], ourSide: 0 | 1 = 0): War {
  const sides: [WarSide, WarSide] = [side(OUR_CLAN, us), side(THEM, them)];
  return { warTag: '#SYN', season: '2026-12-01', round: 6, state, teamSize: us.length, attacksPerMember: 1, sides: ourSide === 1 ? [sides[1], sides[0]] : sides };
}

describe('reviewWar — real war (2026-12-01 round 5)', () => {
  const season = loadSeasons().find((s) => s.id === '2026-12-01')!;
  const war = season.wars.find((w) => w.round === 5 && w.sides.some((s) => s.tag === OUR_CLAN))!;
  const review = reviewWar(war, OUR_CLAN, realModel);

  it('reports the result and opponent from the war', () => {
    expect(review.result).toBe('win');
    expect(review.ourStars).toBe(42);
    expect(review.theirStars).toBe(38);
    expect(review.opponent.name).toBe('ZONA D GUERRA!!');
    expect(review.missed).toEqual([]);
  });

  it('replays all 15 of our attacks in order, matching the dataset', () => {
    expect(review.attacks).toHaveLength(15);
    const orders = review.attacks.map((a) => a.order);
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    const records = new Map(dataset.attacks.filter((a) => a.warTag === war.warTag && a.isOurs).map((a) => [a.id, a]));
    for (const a of review.attacks) {
      const rec = records.get(a.attackId)!;
      expect(rec).toBeDefined();
      expect(a.newStars).toBe(rec.newStars);
      expect(a.defenderRank).toBe(rec.defenderRank);
      expect(a.tags.includes('cleanup')).toBe(rec.isCleanup);
    }
    expect(review.attacks.reduce((s, a) => s + a.newStars, 0)).toBe(review.ourStars);
  });

  it('has non-negative, team-level regrets; an alternative only when the choice cost the team something', () => {
    for (const a of review.attacks) {
      expect(a.regret).toBeGreaterThanOrEqual(0);
      expect(a.pTriple).toBeGreaterThan(0);
      expect(a.pTriple).toBeLessThan(1);
      if (a.bestAlt) {
        expect(a.regret).toBeGreaterThan(0);
        expect(a.bestAlt.defenderTag).not.toBe(a.defenderTag);
      }
      if (a.planOnTarget) expect(a.planOnTarget.attackerTag).not.toBe(a.attackerTag);
    }
    // Team regret is far smaller than "best base for this attacker alone" (which ignores who takes the hard base).
    expect(Math.max(...review.attacks.map((a) => a.regret))).toBeLessThan(0.5);
  });

  it('expected-given-choices is close to, and not above, the optimal 1:1 plan', () => {
    expect(review.optimalExpected).toBeGreaterThan(35);
    expect(review.expectedGivenChoices).toBeLessThanOrEqual(review.optimalExpected + 0.5);
    expect(review.expectedGivenChoices).toBeGreaterThan(review.optimalExpected - 3);
  });

  it('tags the overreach and Lord Thanatos’ late hit', () => {
    const asianfury = review.attacks.find((a) => a.attackerName === 'Asianfury')!;
    expect(asianfury.tags).toContain('overreach'); // #14 → #6 for 2★
    const lord = review.attacks.find((a) => a.attackerTag === LORD_THANATOS)!;
    expect(lord.order).toBe(21);
    expect(lord.tags).toContain('late');
    expect(lord.tags).not.toContain('top_hitter_on_easy'); // #5 is a TH19 top base
  });

  it('writes up to 6 concrete insights with names and numbers', () => {
    expect(review.insights.length).toBeGreaterThanOrEqual(2);
    expect(review.insights.length).toBeLessThanOrEqual(6);
    expect(review.insights[0]).toMatch(
      /^Won 42–38: 42★ vs \d+\.\d★ expected from the targets chosen; the best plan at war start \(one base each\) projected \d+\.\d★\.$/,
    );
    // Our side's hit order ("hit #13 of our 15"), not the war-wide one ("21st of 30"); names bidi-isolated.
    const top = review.insights.find((s) => s.startsWith(`${iso('Lord Thanatos')} (#1, `))!;
    const nth = review.attacks.findIndex((a) => a.attackerTag === LORD_THANATOS) + 1;
    expect(nth).toBe(13); // order 21 of the war = our 13th hit
    expect(top).toContain(`took #5 (TH19) for 3★ as hit #${nth} of our 15`);
    expect(top).not.toContain('of 30');
    expect(review.insights.some((s) => s.includes(`${iso('Asianfury')} (#14)`))).toBe(true);
    // Plain words: "3★ odds", never "P(3★)" or "1:1".
    expect(review.insights.some((s) => /P\(3★\)|1:1/.test(s))).toBe(false);
  });

  it('a perfect war (2026-12-01 R2, 15/15 3★) leads with it and blames no target choice', () => {
    const r2 = season.wars.find((w) => w.round === 2 && w.sides.some((s) => s.tag === OUR_CLAN))!;
    const rev = reviewWar(r2, OUR_CLAN, realModel);
    expect(rev.insights[0]).toMatch(/^Perfect war: 15\/15 3★\. Won 45–39: /);
    expect(rev.insights.some((s) => s.startsWith('What the best plan had instead') || s.startsWith('Costliest'))).toBe(false);
    // 'late' is only for top hitters or hits under 3★: no support hitter's triple is tagged late.
    for (const a of rev.attacks.filter((x) => x.tags.includes('late'))) expect(realModel.rating(a.attackerTag, 19).xTriple).toBeGreaterThanOrEqual(0.8);
  });

  it('works for every ended war of ours this season (either side ordering)', () => {
    const ours = season.wars.filter((w) => w.state === 'warEnded' && w.sides.some((s) => s.tag === OUR_CLAN));
    expect(new Set(ours.map((w) => w.sides[0].tag === OUR_CLAN))).toEqual(new Set([true, false]));
    for (const w of ours) {
      const r = reviewWar(w, OUR_CLAN, realModel);
      expect(r.attacks.length + r.missed.length).toBe(15);
      expect(Number.isFinite(r.expectedGivenChoices) && Number.isFinite(r.optimalExpected)).toBe(true);
      expect(r.expectedGivenChoices).toBeLessThanOrEqual(r.optimalExpected + 0.5);
      expect(r.attacks.every((a) => a.regret >= 0)).toBe(true);
      expect(r.insights.length).toBeLessThanOrEqual(6);
    }
  });
});

describe('reviewWar — synthetic war', () => {
  const model = modelWith({ '#TOP': 3, ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`#P${i + 2}`, 0])) });
  const them = Array.from({ length: 10 }, (_, i) => member(`#E${i + 1}`, i >= 7 ? 18 : 19, i + 1));
  const us = [
    member('#TOP', 19, 1, [['#E8', 3, 9]]), // top hitter, last, on a TH18 while #E2/#E7 are open
    member('#P2', 19, 2, [['#E1', 2, 2]]),
    member('#P3', 19, 3, [['#E1', 3, 3]]), // cleanup that completes the triple
    member('#P4', 19, 4, [['#E1', 3, 4]]), // hits an already-tripled base
    member('#P5', 19, 5, [['#E3', 3, 5]]),
    member('#P6', 19, 6, [['#E4', 3, 6]]),
    member('#P7', 19, 7, [['#E5', 2, 7]]),
    member('#P8', 19, 8, [['#E6', 3, 8]]),
    member('#P9', 19, 9), // never attacks
    member('#P10', 19, 10, [['#E2', 1, 1]]), // #10 hits #2 and fails
  ];
  const ended = makeWar(us, them, 'warEnded', 1);
  const review = reviewWar(ended, OUR_CLAN, model);
  const byName = (name: string) => review.attacks.find((a) => a.attackerName === name)!;

  it('tags overreach + low-star, cleanup + clutch, zero-value, late top hitter on an easy base', () => {
    expect(byName('P10').tags).toEqual(['overreach', 'low_star']);
    expect(byName('P2').tags).toEqual([]);
    expect(byName('P3').tags).toEqual(['clutch', 'cleanup']);
    expect(byName('P4').tags).toEqual(['zero_value', 'cleanup']);
    expect(byName('TOP').tags).toEqual(['late', 'top_hitter_on_easy']);
  });

  it('scores a hit on an already-tripled base as zero expected value with a large regret', () => {
    const p4 = byName('P4');
    expect(p4.expectedNewStars).toBe(0);
    expect(p4.newStars).toBe(0);
    expect(p4.regret).toBeGreaterThan(2);
    expect(p4.bestAlt).toBeDefined();
  });

  it('lists missed attacks only for ended wars', () => {
    expect(review.missed).toEqual([{ playerTag: '#P9', playerName: 'P9', rank: 9 }]);
    const live = reviewWar({ ...ended, state: 'inWar' }, OUR_CLAN, model);
    expect(live.missed).toEqual([]);
    expect(live.result).toBe('inProgress');
    expect(live.insights[0]).toMatch(/^In progress: /);
  });

  it('explains how the top hitter was used and the other problems', () => {
    expect(review.insights.length).toBeLessThanOrEqual(6);
    // TOP's late hit on a TH18 is described once, as a late anchor on a freebie (replacing the generic top-hitter line).
    expect(review.insights.some((s) => s.startsWith(`${iso('TOP')} (#1`))).toBe(false);
    // #7 (TH19) was still untouched when TOP took the TH18: that open base is named (not #2, taken by P10 at order 1).
    // TOP was our 9th hit of a possible 10 (P9 never attacked).
    const top = review.insights.find((s) => s.startsWith(`${iso('TOP')} took`))!;
    expect(top).toMatch(
      /^\u2068TOP\u2069 took #8 \(TH18\), a freebie, as hit #9 of our 10; #7 \(TH19\), their \d+(st|nd|rd|th)-hardest base at \d+% for an average attacker, was still open and never attacked \(\u2068TOP\u2069 would have had \d+% there\)\. With a hard base still open, an anchor should take it rather than a freebie\.$/,
    );
    expect(review.insights.some((s) => s.startsWith(`Overreach without a triple: ${iso('P10')} (#10) → #2 for 1★ (3★ odds `))).toBe(true);
    expect(review.insights.some((s) => s.startsWith(`Missed attacks: ${iso('P9')} (#9)`))).toBe(true);
    expect(review.insights.some((s) => s.includes(`${iso('P4')} (#4) on #1`))).toBe(true);
  });

  it('a hit on an already-tripled base names an untouched base the plan had for them', () => {
    const p4 = byName('P4');
    expect(p4.bestAlt!.defenderTag).not.toBe('#E1');
    const before = review.attacks.filter((a) => a.order < p4.order).map((a) => a.defenderTag);
    expect(before).not.toContain(p4.bestAlt!.defenderTag);
    expect(p4.regret).toBeLessThanOrEqual(p4.bestAlt!.expectedNewStars + 1e-9);
  });

  it('respects threshold overrides', () => {
    const lenient = reviewWar(ended, OUR_CLAN, model, { thresholds: { overreach: 20, lateOrderPct: 1.01, topHitterXTriple: 0.999 } });
    const p10 = lenient.attacks.find((a) => a.attackerName === 'P10')!;
    expect(p10.tags).toEqual(['low_star']);
    expect(lenient.attacks.find((a) => a.attackerName === 'TOP')!.tags).toEqual([]);
  });

  it('decides the result on stars, then destruction, else a tie', () => {
    const withScore = (ourStars: number, theirStars: number, ourDest: number, theirDest: number): War => {
      const [a, b] = ended.sides;
      const ours = a.tag === OUR_CLAN ? a : b;
      const theirs = a.tag === OUR_CLAN ? b : a;
      return { ...ended, sides: [{ ...ours, stars: ourStars, destruction: ourDest }, { ...theirs, stars: theirStars, destruction: theirDest }] };
    };
    expect(reviewWar(withScore(30, 29, 80, 99), OUR_CLAN, model).result).toBe('win');
    expect(reviewWar(withScore(30, 31, 99, 80), OUR_CLAN, model).result).toBe('loss');
    expect(reviewWar(withScore(30, 30, 91.5, 90), OUR_CLAN, model).result).toBe('win');
    expect(reviewWar(withScore(30, 30, 90, 91.5), OUR_CLAN, model).result).toBe('loss');
    expect(reviewWar(withScore(30, 30, 90, 90), OUR_CLAN, model).result).toBe('tie');
  });
});

describe('reviewWar — regret is team-level (who still had to hit), checked by brute force', () => {
  // Additive-logit stub: P(3★) = sigmoid(logit(base) + skill); bases: #1 hard (55%), #2 middling (70%), #3 TH18 (90%).
  const logit = (p: number) => Math.log(p / (1 - p));
  const sig = (x: number) => 1 / (1 + Math.exp(-x));
  const baseP: Record<Tag, number> = { '#H': 0.55, '#M': 0.7, '#F': 0.9 };
  const skill: Record<Tag, number> = { '#STRONG': 1.5, '#MID': 0, '#WEAK': -1 };
  const stub: RatingModel = {
    params: { kind: 'stub', version: 1, fittedAt: NOW, latestSeasonIndex: 0 },
    predict: (m, o) => {
      const p = sig(logit(baseP[m.defenderTag ?? ''] ?? 0.7) + (o?.attackerEffect === false ? 0 : (skill[m.attackerTag ?? ''] ?? 0)));
      return [(1 - p) * 0.1, (1 - p) * 0.3, (1 - p) * 0.6, p];
    },
    rating: (tag, th) => {
      const x = sig(logit(0.7) + (skill[tag] ?? 0));
      return { tag, th, skill: skill[tag] ?? 0, skillSd: 0.1, xTriple: x, xTripleTop: x, xTripleLow: x, xTripleHigh: x, nEff: 50, n: 50, confidence: 'high' };
    },
    knowsAttacker: (tag) => tag in skill,
  };
  const them = [member('#H', 19, 1), member('#M', 19, 2), member('#F', 18, 3)];

  /** Brute force: best total over all injective assignments of `rows` to `cols` (rows ≤ cols). */
  function best(v: number[][], rows: number[], cols: number[]): number {
    if (!rows.length) return 0;
    const [r, ...rest] = rows;
    return Math.max(...cols.map((c) => v[r!]![c]! + best(v, rest, cols.filter((x) => x !== c))));
  }

  function check(war: War) {
    const review = reviewWar(war, OUR_CLAN, stub);
    for (const a of review.attacks) {
      const st = warStateFor(war, OUR_CLAN, a.order);
      const size = lineupSize(war, st.us, st.them);
      const rows = st.us.members.filter((m) => !st.attacked.has(m.tag));
      const cols = st.them.members.filter((d) => progressOf(st, d.tag).stars < 3 || d.tag === a.defenderTag);
      const v = rows.map((m) => cols.map((d) => expectedNewStars(stub.predict(matchupFor(m, d, size, progressOf(st, d.tag).attempts)), progressOf(st, d.tag).stars)));
      const me = rows.findIndex((m) => m.tag === a.attackerTag);
      const pick = cols.findIndex((d) => d.tag === a.defenderTag);
      const all = rows.map((_, i) => i);
      const opt = best(v, all, cols.map((_, j) => j));
      const chosen = v[me]![pick]! + best(v, all.filter((i) => i !== me), cols.map((_, j) => j).filter((j) => j !== pick));
      expect(a.regret, a.attackerName).toBeCloseTo(Math.max(0, opt - chosen), 9);
    }
    return review;
  }

  it('the strong hitter on the hard base and the weak one on the freebie: no regret, no alternative', () => {
    const war = makeWar(
      [member('#STRONG', 19, 1, [['#H', 3, 1]]), member('#MID', 19, 2, [['#M', 3, 2]]), member('#WEAK', 19, 3, [['#F', 3, 3]])],
      them,
      'warEnded',
    );
    const review = check(war);
    for (const a of review.attacks) {
      expect(a.regret, a.attackerName).toBe(0);
      expect(a.bestAlt).toBeUndefined();
    }
  });

  it('the weak hitter reaching for the hard base while the strong one is still to hit: regret, the plan’s base and who it had on #1', () => {
    const war = makeWar(
      [member('#STRONG', 19, 1, [['#F', 3, 3]]), member('#MID', 19, 2, [['#M', 3, 2]]), member('#WEAK', 19, 3, [['#H', 1, 1]])],
      them,
      'warEnded',
    );
    const review = check(war);
    const weak = review.attacks.find((a) => a.attackerName === 'WEAK')!;
    expect(weak.regret).toBeGreaterThan(0.2);
    expect(weak.bestAlt?.defenderTag).toBe('#F');
    expect(weak.planOnTarget).toMatchObject({ attackerTag: '#STRONG', attackerRank: 1 });
    // Per-attacker, the weak hitter's best base would also be #3 — but the strong hitter's later freebie is the real cost.
    const strong = review.attacks.find((a) => a.attackerName === 'STRONG')!;
    expect(strong.regret).toBe(0); // by then only #3 was left: forced
  });
});
