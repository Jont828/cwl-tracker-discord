/**
 * War review — the leftover signal ('top_hitter_on_easy' only when a clearly harder base was open) and the
 * "late anchors on freebies" insight. Uses an additive stub model so base difficulties are exact.
 */
import { describe, expect, it } from 'vitest';
import type { PlayerRating, RatingModel, StarDist } from '../../src/core/analytics/types';
import { HARD_GAP, reviewWar } from '../../src/core/planner/review';
import { isolateName as iso } from '../../src/core/text';
import type { Attack, Tag, War, WarMember, WarSide } from '../../src/core/types';
import { OUR_CLAN } from '../helpers/data';

const THEM = '#2THEM';

/**
 * P(3★) = the defender's base P(3★) (what an average attacker gets) + the attacker's skill shift;
 * `attackerEffect: false` drops the shift. Rating xTriple = 0.55 + skill.
 */
function stubModel(baseP3: Record<Tag, number>, skill: Record<Tag, number>): RatingModel {
  const dist = (p3: number): StarDist => {
    const p = Math.min(0.99, Math.max(0.01, p3));
    return [(1 - p) * 0.05, (1 - p) * 0.15, (1 - p) * 0.8, p];
  };
  const rating = (tag: Tag, th: number): PlayerRating => {
    const x = 0.55 + (skill[tag] ?? 0);
    return { tag, th, skill: skill[tag] ?? 0, skillSd: 0.1, xTriple: x, xTripleTop: x, xTripleLow: x - 0.05, xTripleHigh: x + 0.05, nEff: 50, n: 50, confidence: 'high' };
  };
  return {
    params: { kind: 'stub', version: 1, fittedAt: '2026-12-08T00:00:00.000Z', latestSeasonIndex: 0 },
    predict: (m, opts) => dist((baseP3[m.defenderTag ?? ''] ?? 0.7) + (opts?.attackerEffect === false ? 0 : (skill[m.attackerTag ?? ''] ?? 0))),
    rating,
    knowsAttacker: (tag) => tag in skill,
  };
}

type Hit = [defenderTag: Tag, stars: number, order: number];
function member(tag: Tag, name: string, th: number, rank: number, hits: Hit[] = []): WarMember {
  const attacks: Attack[] = hits.map(([defenderTag, stars, order]) => ({
    attackerTag: tag,
    defenderTag,
    stars,
    destruction: stars === 3 ? 100 : 50 + stars * 15,
    order,
    duration: 120,
  }));
  return { tag, name, th, mapPosition: rank + 20, rank, attacks };
}

function side(tag: Tag, members: WarMember[]): WarSide {
  const best = new Map<Tag, number>();
  for (const m of members) for (const a of m.attacks) best.set(a.defenderTag, Math.max(best.get(a.defenderTag) ?? 0, a.stars));
  const stars = [...best.values()].reduce((s, x) => s + x, 0);
  return { tag, name: tag === OUR_CLAN ? 'Reddit Alpha' : 'Opponent', stars, destruction: 80, attacksUsed: members.reduce((s, m) => s + m.attacks.length, 0), members };
}

function makeWar(us: WarMember[], them: WarMember[], state: War['state'] = 'warEnded'): War {
  return { warTag: '#LEFT', season: '2026-12-01', round: 6, state, teamSize: us.length, attacksPerMember: 1, sides: [side(OUR_CLAN, us), side(THEM, them)] };
}

const LORD = '#JPYJVQYG';
/** "Lord Thanatos" as it appears in a sentence (bidi-isolated). */
const L = iso('Lord Thanatos');
const lateLine = (insights: string[]) => insights.find((s) => s.startsWith(`${L} took`) && s.includes('a freebie'));
// Enemy: #1–#2 hardest TH19s (an average attacker 3★s them 55%), #3–#12 TH19s (65%), #13–#15 TH18 freebies (88%).
const baseP3: Record<Tag, number> = Object.fromEntries(
  Array.from({ length: 15 }, (_, i) => [`#E${i + 1}`, i < 2 ? 0.55 : i < 12 ? 0.65 : 0.88]),
);
const enemy = () =>
  Array.from({ length: 15 }, (_, i) =>
    member(`#E${i + 1}`, `Enemy ${i + 1}`, i >= 12 ? 18 : 19, i + 1, [[`#P${(i % 14) + 2}`, 2, 2 * (i + 1)]]),
  );
// Ours: Lord Thanatos (top hitter, 85%) at #1, X (61% on #1/#2) at #9, everyone else a 65% hitter.
const skill: Record<Tag, number> = { [LORD]: 0.3, '#X': 0.06 };
for (let r = 2; r <= 15; r++) if (r !== 9) skill[`#P${r}`] = 0.1;
const model = stubModel(baseP3, skill);

/** Our 15 hits at odd orders: P2 → #1 (3★), X → #2 (2★), the rest 3★ on #3–#12 and #14–#15, Lord on #13. */
function ourLineup(order: { lord: number; x: number }): WarMember[] {
  const others = Array.from({ length: 14 }, (_, i) => i + 2).filter((r) => r !== 9);
  const targets = ['#E1', '#E3', '#E4', '#E5', '#E6', '#E7', '#E8', '#E9', '#E10', '#E11', '#E12', '#E14', '#E15'];
  const free = Array.from({ length: 15 }, (_, i) => 2 * i + 1).filter((o) => o !== order.lord && o !== order.x);
  return [
    member(LORD, 'Lord Thanatos', 19, 1, [['#E13', 3, order.lord]]),
    member('#X', 'X', 19, 9, [['#E2', 2, order.x]]),
    ...others.map((r, i) => member(`#P${r}`, `P${r}`, 19, r, [[targets[i]!, 3, free[i]!]])),
  ].sort((a, b) => a.rank - b.rank);
}

describe('reviewWar — late anchor on a freebie after the hard bases were taken', () => {
  const review = reviewWar(makeWar(ourLineup({ lord: 29, x: 3 }), enemy()), OUR_CLAN, model);
  const lord = review.attacks.find((a) => a.attackerTag === LORD)!;

  it('does not tag the anchor: nothing harder was open (every other base already had stars)', () => {
    expect(lord.order).toBe(29);
    expect(lord.tags).toEqual(['late']);
    expect(review.attacks.some((a) => a.tags.includes('top_hitter_on_easy'))).toBe(false);
  });

  it('explains the assignment failure in the insights (the spec example)', () => {
    const line = lateLine(review.insights)!;
    // Order 29 of the war is our 15th (last) hit.
    expect(line).toBe(
      `${L} took #13 (TH18), a freebie, as hit #15 of our 15; #2 (TH19), their 2nd-hardest base at 55% for an average attacker, had been taken by ${iso('X')} with 61% 3★ odds and ended 2★ (${L} would have had 85% there). Reserve a hard base for the anchor and send support hitters to the freebies early.`,
    );
    // The generic sentence about the same hit is not repeated.
    expect(review.insights.some((s) => s.startsWith(`${L} (#1, `))).toBe(false);
    expect(review.insights.length).toBeLessThanOrEqual(6);
  });
});

describe('reviewWar — top hitter takes a freebie while a hard base is still open', () => {
  const review = reviewWar(makeWar(ourLineup({ lord: 27, x: 29 }), enemy()), OUR_CLAN, model);
  const lord = review.attacks.find((a) => a.attackerTag === LORD)!;

  it('tags top_hitter_on_easy (#2 was untouched and 33 points harder)', () => {
    expect(lord.tags).toEqual(['late', 'top_hitter_on_easy']);
  });

  it('says the hard base was still open and what happened to it — and no "reserve a base" advice (one was open)', () => {
    const line = lateLine(review.insights)!;
    expect(line).toBe(
      `${L} took #13 (TH18), a freebie, as hit #14 of our 15; #2 (TH19), their 2nd-hardest base at 55% for an average attacker, was still open; ${iso('X')} took it later with 61% 3★ odds and it ended 2★ (${L} would have had 85% there). With a hard base still open, an anchor should take it rather than a freebie.`,
    );
  });

  it('reports an in-progress war without claiming a final result', () => {
    const live = reviewWar(makeWar(ourLineup({ lord: 27, x: 29 }), enemy(), 'inWar'), OUR_CLAN, model);
    expect(lateLine(live.insights)).toContain(`${iso('X')} took it later with 61% 3★ odds and it is at 2★ so far`);
  });
});

describe('reviewWar — late anchor: pair with the base that was OPEN at the hit, never one taken earlier', () => {
  // The Dawsy case (2026-12-01 R2): X 2★'s #2 early; P3 3★'s #1; later Lord (top hitter) takes the TH18 #13 while #3
  // (a TH19, 65%) is still untouched — and it ends 2★. The insight must name #3 (open), not #2 (taken before).
  const lineup = () => {
    const us = ourLineup({ lord: 27, x: 3 });
    // P3's 3★ on #3 becomes a 2★ much later, so #3 is still untouched when Lord hits.
    const p3 = us.find((m) => m.tag === '#P3')!;
    p3.attacks = [{ ...p3.attacks[0]!, stars: 2, order: 29 }];
    return us;
  };
  const review = reviewWar(makeWar(lineup(), enemy()), OUR_CLAN, model);
  const line = lateLine(review.insights)!;

  it('names the open hard base, not the one already taken', () => {
    expect(review.attacks.find((a) => a.attackerTag === LORD)!.tags).toContain('top_hitter_on_easy');
    expect(line).toContain(`#3 (TH19), their 3rd-hardest base at 65% for an average attacker, was still open; ${iso('P3')} took it later with`);
    expect(line).not.toContain('had been taken');
    expect(line).not.toContain('Reserve a hard base');
  });

  it('says nothing when the paired hard base ended 3★ anyway (nothing was lost)', () => {
    const us = ourLineup({ lord: 29, x: 3 }).map((m) => (m.tag === '#X' ? { ...m, attacks: m.attacks.map((a) => ({ ...a, stars: 3 })) } : m));
    const perfect = reviewWar(makeWar(us, enemy()), OUR_CLAN, model);
    expect(lateLine(perfect.insights)).toBeUndefined();
  });
});

describe('reviewWar — "clearly harder" means ≥ 5 points lower average-attacker P(3★)', () => {
  // 3v3: the top hitter A goes first on #2 (an easy TH19, 78%) while #1 is untouched; #3 is a TH18.
  const tags = (hardP3: number) => {
    const m = stubModel({ '#D1': hardP3, '#D2': 0.78, '#D3': 0.9 }, { '#A': 0.3, '#B': 0, '#C': 0 });
    const us = [
      member('#A', 'A', 19, 1, [['#D2', 3, 1]]),
      member('#B', 'B', 19, 2, [['#D1', 3, 2]]),
      member('#C', 'C', 19, 3, [['#D3', 3, 3]]),
    ];
    const them = [member('#D1', 'D1', 19, 1), member('#D2', 'D2', 19, 2), member('#D3', 'D3', 18, 3)];
    return reviewWar(makeWar(us, them), OUR_CLAN, m).attacks.find((a) => a.attackerTag === '#A')!.tags;
  };

  it('does not tag when the open base is only 4 points harder', () => {
    expect(tags(0.74)).not.toContain('top_hitter_on_easy');
  });

  it('tags at exactly 5 points and beyond', () => {
    expect(HARD_GAP).toBe(0.05);
    expect(tags(0.73)).toContain('top_hitter_on_easy');
    expect(tags(0.6)).toContain('top_hitter_on_easy');
  });

  it('does not tag a target that is not easy (below 75% for an average attacker, same TH)', () => {
    const m = stubModel({ '#D1': 0.5, '#D2': 0.7, '#D3': 0.9 }, { '#A': 0.3, '#B': 0, '#C': 0 });
    const us = [member('#A', 'A', 19, 1, [['#D2', 3, 1]]), member('#B', 'B', 19, 2, [['#D1', 3, 2]]), member('#C', 'C', 19, 3, [['#D3', 3, 3]])];
    const them = [member('#D1', 'D1', 19, 1), member('#D2', 'D2', 19, 2), member('#D3', 'D3', 18, 3)];
    expect(reviewWar(makeWar(us, them), OUR_CLAN, m).attacks.find((a) => a.attackerTag === '#A')!.tags).not.toContain('top_hitter_on_easy');
  });
});

describe('reviewWar — leftovers: a base with stars on it is taken, not open', () => {
  const m = stubModel({ '#D1': 0.5, '#D2': 0.78, '#D3': 0.9 }, { '#A': 0.3, '#B': 0, '#C': 0 });
  const them = [member('#D1', 'D1', 19, 1), member('#D2', 'D2', 19, 2), member('#D3', 'D3', 18, 3)];

  it('does not blame the top hitter when the only harder bases already have stars', () => {
    // B 2★ on #1, C 3★ on #2, then A takes the TH18 — the 2★ base wasn't a realistic option.
    const us = [member('#A', 'A', 19, 1, [['#D3', 3, 3]]), member('#B', 'B', 19, 2, [['#D1', 2, 1]]), member('#C', 'C', 19, 3, [['#D2', 3, 2]])];
    const a = reviewWar(makeWar(us, them), OUR_CLAN, m).attacks.find((x) => x.attackerTag === '#A')!;
    expect(a.tags).not.toContain('top_hitter_on_easy');
  });

  it('still tags when a hard base with a failed 0★ hit was open (all 3★ still available)', () => {
    const us = [member('#A', 'A', 19, 1, [['#D3', 3, 3]]), member('#B', 'B', 19, 2, [['#D1', 0, 1]]), member('#C', 'C', 19, 3, [['#D2', 3, 2]])];
    const a = reviewWar(makeWar(us, them), OUR_CLAN, m).attacks.find((x) => x.attackerTag === '#A')!;
    expect(a.tags).toContain('top_hitter_on_easy');
  });

  it('does not tag when the hardest open base is itself easy (only freebies left)', () => {
    const m2 = stubModel({ '#D1': 0.5, '#D2': 0.8, '#D3': 0.95 }, { '#A': 0.3, '#B': 0, '#C': 0 });
    const them2 = [member('#D1', 'D1', 19, 1), member('#D2', 'D2', 18, 2), member('#D3', 'D3', 18, 3)];
    // #1 is 3★'d; A takes #3 (95%) while #2 (an 80% TH18) is open — both freebies.
    const us = [member('#A', 'A', 19, 1, [['#D3', 3, 2]]), member('#B', 'B', 19, 2, [['#D1', 3, 1]]), member('#C', 'C', 19, 3, [['#D2', 3, 3]])];
    const a = reviewWar(makeWar(us, them2), OUR_CLAN, m2).attacks.find((x) => x.attackerTag === '#A')!;
    expect(a.tags).not.toContain('top_hitter_on_easy');
  });
});
