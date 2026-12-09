import { describe, expect, it } from 'vitest';
import { computePlayerSummaries } from '../../src/core/analytics/stats';
import {
  REACH_BUCKETS,
  comfortThreshold,
  computeStrategyInsights,
  computeTargetGuidance,
  maxComfortReach,
  rateCell,
  reachBucket,
  timingBucket,
} from '../../src/core/analytics/strategy';
import type { AttackRecord, RatingModel, WarReview } from '../../src/core/analytics/types';
import { createModel, fitModel } from '../../src/core/model';
import { createBaselineModel, fitBaselineModel } from '../../src/core/model/baseline';
import { isolateName as iso } from '../../src/core/text';
import { OUR_CLAN, loadDataset, loadSeasons } from '../helpers/data';
import { THEM, US, datasetOf, makeSeason, makeWar, stubModel, type AttackInput } from './fixtures';

describe('buckets and cells', () => {
  it('reach buckets cover every reach exactly once', () => {
    const cases: [number, string][] = [
      [-14, '≤-5'], [-5, '≤-5'], [-4, '-4..-2'], [-2, '-4..-2'], [-1, '-1..1'], [0, '-1..1'], [1, '-1..1'],
      [2, '2..4'], [4, '2..4'], [5, '5..7'], [7, '5..7'], [8, '≥8'], [14, '≥8'],
    ];
    for (const [reach, label] of cases) expect(reachBucket(reach)).toBe(label);
    expect(REACH_BUCKETS.map((b) => b.label)).toEqual(['≤-5', '-4..-2', '-1..1', '2..4', '5..7', '≥8']);
  });
  it('timing quintiles', () => {
    expect([0, 0.19, 0.2, 0.5, 0.79, 0.8, 1].map(timingBucket)).toEqual([0, 0, 1, 2, 3, 4, 4]);
  });
  it('rate cells', () => {
    const cell = rateCell([{ stars: 3 }, { stars: 3 }, { stars: 1 }, { stars: 0 }] as AttackRecord[]);
    expect(cell).toEqual({ n: 4, tripleRate: 0.5, avgStars: 1.75, lowRate: 0.5 });
    expect(rateCell([])).toEqual({ n: 0, tripleRate: 0, avgStars: 0, lowRate: 0 });
  });
});

describe('computeStrategyInsights (synthetic)', () => {
  const OUR = ['#P1', '#P2', '#P3', '#P4', '#P5', { tag: '#P6', th: 17 }];
  const ENEMY = ['#E1', '#E2', '#E3', '#E4', '#E5', { tag: '#E6', th: 16 }];
  const war = (warTag: string, round: number, attacks: AttackInput[]) =>
    makeWar({ warTag, round, clan: { tag: US, members: OUR }, opponent: { tag: THEM, members: ENEMY }, attacks });
  // Ours: P1 (top hitter) goes last on the TH16 leftover; P6 (TH17) hits up 2 THs. Theirs: E1 hits up 5 ranks.
  const attacks: AttackInput[] = [
    ['#P2', '#E1', 3],
    ['#E1', '#P6', 3],
    ['#P3', '#E2', 3],
    ['#P4', '#E3', 2],
    ['#P5', '#E4', 3],
    ['#P6', '#E5', 1],
    ['#E2', '#P1', 2],
    ['#P1', '#E6', 3],
  ];
  const ds = datasetOf(
    makeSeason({ id: '2026-01', state: 'inWar', wars: [war('#W1', 1, attacks), war('#W2', 2, attacks), war('#W3', 3, attacks)] }),
  );
  // xTriple: P1 0.82, P3 0.85, P4 0.70; P2/P5 unknown to the model (low confidence); P6 is TH17 (ineligible).
  const model = stubModel({ skills: { '#P1': 0.12, '#P3': 0.15, '#P4': 0, '#P6': 0.3 } });
  const players = computePlayerSummaries(ds, model);
  const reviews = [
    { season: '2026-01', round: 2, opponent: { tag: THEM, name: 'Them' }, ourStars: 14, expectedGivenChoices: 13.2, optimalExpected: 14.1 },
    { season: '2026-01', round: 1, opponent: { tag: THEM, name: 'Them' }, ourStars: 15, expectedGivenChoices: 13.5, optimalExpected: 14.4 },
  ] as WarReview[];
  const st = computeStrategyInsights(ds, model, players, { reviews });
  const cellOf = (bucket: string) => st.reachCurve.find((r) => r.bucket === bucket)!;

  it('reach curve uses same-TH hits only, split ours vs league', () => {
    // Same-TH ours per war: P2→E1 (1), P3→E2 (1), P4→E3 (1), P5→E4 (1); P6 (TH17→TH19) and P1 (→TH16) excluded.
    expect(cellOf('-1..1').ours.n).toBe(12);
    expect(cellOf('-1..1').ours.tripleRate).toBe(0.75);
    expect(cellOf('-1..1').league.n).toBe(3); // E2→P1 (reach 1)
    expect(cellOf('5..7').league.n).toBe(0); // E1→P6 is not same-TH
    expect(st.reachCurve.reduce((s, r) => s + r.ours.n + r.league.n, 0)).toBe(15);
  });

  it('TH-difference rows clamp to -2..+1', () => {
    expect(st.thDiff.map((r) => r.thDiff)).toEqual([-2, -1, 0, 1]);
    const at = (d: number) => st.thDiff.find((r) => r.thDiff === d)!;
    expect(at(-2).ours.n).toBe(3); // P1 TH19 → TH16 (-3)
    expect(at(1).ours).toMatchObject({ n: 3, tripleRate: 0, lowRate: 1 }); // P6 TH17 → TH19 (+2)
    expect(at(-2).league.n).toBe(3); // E1 TH19 → P6 TH17
  });

  it('timing buckets follow our attack order', () => {
    expect(st.timing.map((t) => t.bucket)).toEqual(['0-20%', '20-40%', '40-60%', '60-80%', '80-100%']);
    expect(st.timing.reduce((s, t) => s + t.ours.n, 0)).toBe(18);
    expect(st.timing[4]!.ours.n).toBe(6); // our 5th and 6th hits (pct 0.8, 1.0) in each war
  });

  it('describes top-hitter usage (eligible top hitters only)', () => {
    // P3 (xTriple 0.85) opens on #2; P1 (0.82) goes last on the TH16 leftover every war. P6 (TH17, 1.0) is ineligible.
    expect(st.topHitterUsage).toEqual([
      { tag: '#P3', name: 'P3', xTriple: 0.85, attacks: 3, avgOrderPct: 0.2, avgDefenderRank: 2, easyLeftoverHits: 0 },
      { tag: '#P1', name: 'P1', xTriple: 0.82, attacks: 3, avgOrderPct: 1, avgDefenderRank: 6, easyLeftoverHits: 3 },
    ]);
    const lowered = computeStrategyInsights(ds, model, players, { reviews, eligibleMinTH: 17 });
    expect(lowered.topHitterUsage.map((u) => u.tag)).toEqual(['#P6', '#P3', '#P1']);
  });

  it('computes comfort zones relative to the environment, with own rank and odds', () => {
    // Environment 0.70 -> threshold max(0.75, 0.80) = 0.80.
    expect(comfortThreshold(0.7)).toBeCloseTo(0.8, 10);
    expect(comfortThreshold(0.6)).toBe(0.75);
    const zone = (tag: string) => st.comfortZones.find((z) => z.tag === tag);
    // P3 at #3 of 6: P(3★) vs a same-TH base r ranks up = 0.85 - 0.04r -> keeps >= 0.8 for r <= 1.
    expect(zone('#P3')).toMatchObject({ maxComfortReach: 1, ownRank: 3, pAtOwnRank: 0.85 });
    expect(zone('#P4')).toMatchObject({ maxComfortReach: 0, ownRank: 4, pAtOwnRank: 0.7 }); // below the bar at own rank
    expect(zone('#P1')).toMatchObject({ maxComfortReach: 0, ownRank: 1 }); // #1 cannot hit up
    expect(zone('#P5')).toEqual({ tag: '#P5', name: 'P5', xTriple: 0.7, maxComfortReach: -1 }); // unknown to the model
    expect(zone('#P6')).toBeUndefined(); // TH17: ineligible
    expect(st.comfortZones.map((z) => z.tag)).toEqual(['#P3', '#P1', '#P2', '#P4', '#P5']);
    expect(maxComfortReach(model, { tag: '#P3', th: 19 }, 3, 6, undefined, 0.8)).toBe(1);
    expect(maxComfortReach(model, { tag: '#P3', th: 19 }, 3, 6)).toBe(2); // default floor 0.75 (capped by own rank)
    expect(maxComfortReach(model, { tag: '#P3', th: 19 }, 3, 6, undefined, 0.5)).toBe(2);
  });

  it('target guidance: tiers from model odds vs the environment, eligible players only', () => {
    const g = new Map(st.targetGuidance!.map((x) => [x.tag, x]));
    expect([...g.keys()]).toEqual(['#P1', '#P3', '#P4', '#P2', '#P5']); // anchor, flex, support, unproven
    // P1 at #1 (pct 0): top-3 = rank 2 of 6 (pct 0.2) -> 0.7 + 0.04 + 0.12 = 0.86 >= max(0.80, 0.70 + 0.12).
    expect(g.get('#P1')).toMatchObject({ tier: 'anchor', pTop3: 0.86, pSameTH: 0.92, pLeagueAvg: 0.7, th: 19 });
    expect(g.get('#P1')!.advice).toBe('Take one of their hardest bases early (lowest odds for an average attacker, 🔒 in /cwl plan; ≈86% 3★ on a top same-TH base).');
    // P3 at #3: top-3 0.81 < 0.82 -> not an anchor; same-TH 0.87 >= 0.74 -> flex.
    expect(g.get('#P3')).toMatchObject({ tier: 'flex', pTop3: 0.81, pSameTH: 0.87 });
    expect(g.get('#P3')!.advice).toBe('Any same-TH base (≈87%); avoid the last-minute leftovers.');
    // P4 at #4: same-TH 0.68 < 0.74 -> support; TH18 0.98, bottom-3 (rank 5 of 6) 0.74.
    expect(g.get('#P4')).toMatchObject({ tier: 'support', pSameTH: 0.68, pLowerTH: 0.98, pBottom3: 0.74 });
    expect(g.get('#P4')!.advice).toBe('Best on TH18s / bottom-3 bases (≈98% / ≈74%); avoid reaching up.');
    expect(g.get('#P2')).toMatchObject({ tier: 'unproven', advice: 'Not enough CWL hits yet — start on mid/bottom bases.' });
    expect(g.has('#P6')).toBe(false);
    // Defaults: attacker mid-lineup and a 15-base war when nothing else is known.
    const bare = computeTargetGuidance(model, players.filter((p) => p.tag === '#P1'));
    expect(bare[0]).toMatchObject({ pSameTH: 0.82, pTop3: expect.closeTo(0.7 + 0.2 * (1 / 14 - 0.5) + 0.12, 4) });
  });

  it('orders plan efficiency chronologically and writes recommendations', () => {
    expect(st.planEfficiency.map((p) => p.round)).toEqual([1, 2]);
    expect(st.planEfficiency[0]).toEqual({
      season: '2026-01',
      round: 1,
      opponent: 'Them',
      actualStars: 15,
      expectedGivenChoices: 13.5,
      optimalExpected: 14.4,
    });
    expect(st.recommendations.length).toBeLessThanOrEqual(8);
    const late = st.recommendations.find((r) => r.startsWith('Opportunity cost, not results'));
    // Names in recommendation sentences are bidi-isolated (FSI … PDI).
    expect(late).toContain(`${iso('P1')} usually attacks late (100% through our order over the last 6 seasons; 3 of 3 hits went on easy leftovers)`);
    expect(late).toContain('send anchors in the first wave at the hardest open bases');
    expect(late).not.toContain('P3');
    expect(st.recommendations.some((r) => r.startsWith('Over the last 2 reviewed wars we scored 14.5★ per war'))).toBe(true);
    const anchor = st.recommendations.find((r) => r.startsWith('Reserve the hardest bases'));
    expect(anchor).toBe(
      `Reserve the hardest bases (lowest 3★ odds for an average attacker — 🔒 in /cwl plan; usually but not always near the top) for ${iso('P1')} (86%) and send them early, with ${iso('P3')} (81%) and ${iso('P4')} (62%) next in line — model 3★ odds on a top TH19 base, vs 70% for an average attacker on a same-TH base this season.`,
    );
    const th = st.recommendations.find((r) => r.startsWith('A lower-TH base is the cheapest 3★'));
    expect(th).toContain('an average TH19 attacker gets ≈99% on a TH18 vs ≈70% on a same-TH base this season');
    expect(th).toContain(`give them to support hitters (${iso('P4')}) and keep anchors (${iso('P1')}) off them`);
    for (const r of st.recommendations) expect(r).not.toContain('P6');
  });

  it('roster players with no CWL hits yet get an unproven guidance row instead of being left out', () => {
    const withNew = computeStrategyInsights(ds, model, players, {
      reviews,
      rosterOnly: [
        { tag: '#NEW', name: 'Newbie', th: 19 },
        { tag: '#LOWTH', name: 'Small', th: 17 }, // below the TH minimum: still ignored
        { tag: '#P1', name: 'P1', th: 19 }, // already known: not duplicated
      ],
    });
    const rows = withNew.targetGuidance!.filter((g) => g.tag === '#NEW');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Newbie', th: 19, tier: 'unproven', advice: 'No CWL hits yet — start on mid/bottom bases.' });
    expect(withNew.targetGuidance!.some((g) => g.tag === '#LOWTH')).toBe(false);
    expect(withNew.targetGuidance!.filter((g) => g.tag === '#P1')).toHaveLength(1);
    expect(withNew.targetGuidance!.length).toBe(st.targetGuidance!.length + 1);
    expect(withNew.comfortZones.find((z) => z.tag === '#NEW')).toMatchObject({ maxComfortReach: -1 });
  });

  it('handles an empty dataset', () => {
    const empty = computeStrategyInsights(datasetOf(), model, []);
    expect(empty.reachCurve).toHaveLength(6);
    expect(empty.topHitterUsage).toEqual([]);
    expect(empty.recommendations).toEqual([]);
  });
});

describe('timing recommendation: judged against each hitter’s own odds', () => {
  // 6v6, all TH19, every hit on the mirror: P1 goes first, P5/P6 go last (the last fifth of our order).
  const lineup = ['#P1', '#P2', '#P3', '#P4', '#P5', '#P6'];
  const enemy = ['#E1', '#E2', '#E3', '#E4', '#E5', '#E6'];
  const seasonsWith = (late: (w: number) => [number, number]) =>
    [0, 1].map((si) =>
      makeSeason({
        id: `2026-0${si + 1}`,
        wars: Array.from({ length: 6 }, (_, r) => {
          const w = si * 6 + r;
          const [s5, s6] = late(w);
          const attacks: AttackInput[] = [
            ['#P1', '#E1', 3],
            ['#P2', '#E2', 3],
            ['#P3', '#E3', 3],
            ['#P4', '#E4', 3],
            ['#P5', '#E5', s5],
            ['#P6', '#E6', s6],
          ];
          return makeWar({ warTag: `#T${si}${r}`, round: r + 1, clan: { tag: US, members: lineup }, opponent: { tag: THEM, members: enemy }, attacks });
        }),
      }),
    );
  const recOf = (seasons: ReturnType<typeof seasonsWith>, skills: Record<string, number>) => {
    const ds = datasetOf(...seasons);
    const model = stubModel({ skills, base: () => 0.7 });
    return computeStrategyInsights(ds, model, computePlayerSummaries(ds, model)).recommendations.find((r) => r.startsWith('Our first fifth'))!;
  };

  it('weaker hitters attacking late explain a late drop — not leftovers', () => {
    // P1 0.95, P5/P6 0.45 on their bases; the late hitters triple half the time, i.e. as expected.
    const rec = recOf(seasonsWith((w) => (w % 2 ? [3, 2] : [2, 3])), { '#P1': 0.25, '#P2': 0, '#P3': 0, '#P4': 0, '#P5': -0.25, '#P6': -0.25 });
    expect(rec).toMatch(/^Our first fifth of hits 3★ 100% vs 50% for the last fifth/);
    expect(rec).toContain('but our late hitters are weaker (their own expected 3★ 45% vs 95% early)');
    expect(rec).toContain("it's who attacks late, not the leftovers");
    expect(rec).not.toContain('where we lose stars');
  });

  it('blames the late hits only when they fall short of their own odds beyond luck', () => {
    // Everyone is a 70% hitter, but the last two hits triple only 1 in 6 times.
    const rec = recOf(seasonsWith((w) => (w % 6 === 0 ? [3, 3] : [2, 2])), { '#P1': 0, '#P2': 0, '#P3': 0, '#P4': 0, '#P5': 0, '#P6': 0 });
    expect(rec).toContain('against their own odds the late hits fall short');
    expect(rec).toContain('so the leftovers at the end are where we lose stars');
  });

  it('no clear timing effect when the late hits match their odds and nobody weaker goes late', () => {
    const rec = recOf(seasonsWith((w) => (w % 10 < 7 ? [3, 3] : [2, 2])), { '#P1': 0, '#P2': 0, '#P3': 0, '#P4': 0, '#P5': 0, '#P6': 0 });
    expect(rec).toContain("no clear timing effect once each hitter's own odds are counted");
  });
});

describe('computeStrategyInsights (real data)', () => {
  const ds = loadDataset();
  const latest = ds.seasons.at(-1)!;
  const model = createBaselineModel(fitBaselineModel(ds.attacks, { fittedAt: '2026-12-08T00:00:00.000Z' }));
  const players = computePlayerSummaries(ds, model);
  const st = computeStrategyInsights(ds, model, players);
  const recentStart = latest.index - 5;
  const recent = ds.attacks.filter((a) => a.seasonIndex >= recentStart);

  it('rate tables cover the last 6 seasons', () => {
    expect(st.reachCurve.map((r) => r.bucket)).toEqual(REACH_BUCKETS.map((b) => b.label));
    expect(st.reachCurve.reduce((s, r) => s + r.ours.n + r.league.n, 0)).toBe(recent.filter((a) => a.thDiff === 0).length);
    expect(st.thDiff.reduce((s, r) => s + r.ours.n + r.league.n, 0)).toBe(recent.length);
    expect(st.timing.reduce((s, r) => s + r.ours.n, 0)).toBe(recent.filter((a) => a.isOurs).length);
    const narrower = computeStrategyInsights(ds, model, players, { recentSeasons: 2 });
    expect(narrower.timing.reduce((s, r) => s + r.ours.n, 0)).toBeLessThan(st.timing.reduce((s, r) => s + r.ours.n, 0));
  });

  it('lists top hitters (incl. Lord Thanatos), comfort zones and guidance for the eligible roster', () => {
    expect(st.topHitterUsage[0]!.tag).toBe('#JPYJVQYG');
    expect(st.topHitterUsage.every((u) => u.xTriple >= 0.8 && u.attacks > 0)).toBe(true);
    const eligible = new Set(players.filter((p) => p.inCurrentRoster && p.th >= 19).map((p) => p.tag));
    expect(st.comfortZones.length).toBe(eligible.size);
    expect(st.targetGuidance!.length).toBe(eligible.size);
    for (const z of st.comfortZones) {
      expect(eligible.has(z.tag)).toBe(true);
      expect(z.maxComfortReach).toBeGreaterThanOrEqual(-1);
      expect(z.maxComfortReach).toBeLessThanOrEqual(14);
      if (z.maxComfortReach >= 0) expect(z.ownRank).toBeGreaterThanOrEqual(1);
    }
    expect(st.planEfficiency).toEqual([]);
  });

  it('writes 4-8 concrete, number-backed recommendations', () => {
    expect(st.recommendations.length).toBeGreaterThanOrEqual(4);
    expect(st.recommendations.length).toBeLessThanOrEqual(8);
    for (const r of st.recommendations) {
      expect(r).toMatch(/\d/);
      expect(r).not.toMatch(/undefined|NaN/);
    }
    expect(st.recommendations.join(' ')).toContain('Lord Thanatos');
  });

  describe('with the real CWL roster (TH15-TH19) and the default model', () => {
    const roster = loadSeasons()
      .find((s) => s.id === latest.id)!
      .clans.find((c) => c.tag === OUR_CLAN)!
      .roster;
    const irt: RatingModel = createModel(fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: '2026-12-08T00:00:00.000Z' }));
    const rosterPlayers = computePlayerSummaries(ds, irt, { currentRoster: roster.map((m) => m.tag) });
    const insights = computeStrategyInsights(ds, irt, rosterPlayers);
    const ineligible = rosterPlayers.filter((p) => p.inCurrentRoster && p.th < 19);

    it('never names an ineligible (TH < 19) roster player', () => {
      expect(ineligible.map((p) => p.name)).toContain('ketchuphomie'); // TH18, on the roster, strong rating
      const text = insights.recommendations.join(' ');
      for (const p of ineligible) {
        expect(text).not.toContain(p.name);
        expect(insights.targetGuidance!.some((g) => g.tag === p.tag)).toBe(false);
        expect(insights.comfortZones.some((z) => z.tag === p.tag)).toBe(false);
        expect(insights.topHitterUsage.some((u) => u.tag === p.tag)).toBe(false);
      }
    });

    it('matches the research: TH19 environment ≈ 68%, anchors Ikkyo / Ciribaski / Lord Thanatos', () => {
      const g = insights.targetGuidance!;
      for (const x of g) {
        expect(x.pLeagueAvg).toBeGreaterThan(0.64);
        expect(x.pLeagueAvg).toBeLessThan(0.71);
        expect(x.pLowerTH).toBeGreaterThan(x.pSameTH);
        expect(x.pBottom3).toBeGreaterThanOrEqual(x.pTop3);
        expect(x.advice.length).toBeGreaterThan(10);
      }
      expect(g.filter((x) => x.tier === 'anchor').map((x) => x.name).sort()).toEqual(['Ciribaski', 'Ikkyo', 'Lord Thanatos']);
      const recs = insights.recommendations;
      expect(recs[0]).toMatch(/^Reserve the hardest bases \(lowest 3★ odds for an average attacker .*\) for \u2068(Ikkyo|Ciribaski|Lord Thanatos)\u2069 \(8\d%\)/);
      // Timing (research check): the late drop is who attacks late, not leftovers — late hits are in line with their own odds.
      const timing = recs.find((r) => r.startsWith('Our first fifth of hits'))!;
      expect(timing).toContain('our late hitters are weaker');
      expect(timing).not.toContain('leftovers at the end are where we lose stars');
      expect(insights.timing[4]!.ours.expectedOwnTripleRate!).toBeLessThan(insights.timing[0]!.ours.expectedOwnTripleRate!);
      expect(recs.some((r) => /≈8\d% on a TH18 vs ≈6\d% on a same-TH base this season/.test(r))).toBe(true);
      expect(recs.some((r) => r.startsWith('Opportunity cost, not results: ') && r.includes('Lord Thanatos'))).toBe(true);
      expect(recs.some((r) => r.startsWith('Reach: same-TH hits 5+ ranks up'))).toBe(true);
      expect(recs.some((r) => /missed attack/.test(r))).toBe(true);
      expect(recs.length).toBeGreaterThanOrEqual(4);
      expect(recs.length).toBeLessThanOrEqual(8);
    });
  });
});
