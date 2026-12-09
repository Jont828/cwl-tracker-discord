import { describe, expect, it } from 'vitest';
import { computeFlags } from '../../src/core/analytics/flags';
import { computePlayerSummaries } from '../../src/core/analytics/stats';
import type { Flag, FlagThresholds, MatchupInput, RatingModel } from '../../src/core/analytics/types';
import { createModel, fitModel } from '../../src/core/model';
import { createBaselineModel, fitBaselineModel } from '../../src/core/model/baseline';
import { isolateName as iso } from '../../src/core/text';
import type { Season, WarState } from '../../src/core/types';
import { OUR_CLAN, loadDataset, loadSeasons } from '../helpers/data';
import { THEM, US, datasetOf, makeSeason, makeWar, stubModel, type AttackInput, type MemberInput } from './fixtures';

/** The opponent as titles name it: bidi-isolated (FSI … PDI), so an RTL clan name can't reorder the title. */
const THEM_NAME = iso('Them');

// 6v6: our P1..P6 vs their E1..E6 (E6 is a TH18). Stub avg P(3★) = 0.7 - 0.3·thDiff + 0.2·(defPct - attPct),
// environment (average attacker, same TH, mid lineup) = 0.70, P(≤1★) = 0.3·(1 - P(3★)).
const OUR: MemberInput[] = ['#P1', '#P2', '#P3', '#P4', '#P5', '#P6'];
const ENEMY: MemberInput[] = ['#E1', '#E2', '#E3', '#E4', '#E5', { tag: '#E6', th: 18 }];

function war(warTag: string, round: number, attacks: AttackInput[], state: WarState = 'warEnded', ours: MemberInput[] = OUR) {
  return makeWar({ warTag, round, state, clan: { tag: US, members: ours }, opponent: { tag: THEM, name: 'Them', members: ENEMY }, attacks });
}

/** Everyone 3★s their mirror, in rank order. */
const mirrors = (except: string[] = []): AttackInput[] =>
  ['#P1', '#P2', '#P3', '#P4', '#P5', '#P6'].filter((p) => !except.includes(p)).map((p) => [p, `#E${p.slice(2)}`, 3] as AttackInput);

function run(
  seasons: Season[],
  skills: Record<string, number> = {},
  thresholds?: Partial<FlagThresholds>,
  extra: { base?: (m: MatchupInput) => number; eligibleMinTH?: number } = {},
) {
  const ds = datasetOf(...seasons);
  const model = stubModel({ skills, base: extra.base });
  const players = computePlayerSummaries(ds, model, { thresholds });
  return computeFlags(ds, model, players, { thresholds, eligibleMinTH: extra.eligibleMinTH });
}

const ofKind = (flags: Flag[], kind: Flag['kind'], player?: string) =>
  flags.filter((f) => f.kind === kind && (!player || f.playerTag === player));

/** `n` seasons '2020-01', '2020-02', … each with the given wars. */
const seasonsOf = (n: number, wars: (i: number) => ReturnType<typeof war>[]) =>
  Array.from({ length: n }, (_, i) => makeSeason({ id: `20${20 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`, wars: wars(i) }));

describe('computeFlags (synthetic rules)', () => {
  it('missed_attack: one high flag per missed hit, keyed by war', () => {
    const flags = run([makeSeason({ id: '2026-01', wars: [war('#W1', 1, mirrors(['#P6']))] })]);
    const missed = ofKind(flags, 'missed_attack');
    expect(missed).toHaveLength(1);
    expect(missed[0]).toMatchObject({
      id: 'missed_attack:#P6:#W1',
      severity: 'high',
      playerTag: '#P6',
      season: '2026-01',
      round: 1,
      warTag: '#W1',
      title: `Missed attack (R1 vs ${THEM_NAME})`,
    });
  });

  it('missed_attack: a single miss in an earlier season is medium and its title names the season; repeats stay high', () => {
    const older = makeSeason({ id: '2025-11', wars: [war('#OLD', 2, mirrors(['#P6']))] });
    const latest = makeSeason({ id: '2025-12', wars: [war('#NEW', 1, mirrors())] });
    const one = ofKind(run([older, latest]), 'missed_attack');
    expect(one.map((f) => [f.severity, f.title, f.season])).toEqual([['medium', `Missed attack (Nov R2 vs ${THEM_NAME})`, '2025-11']]);
    expect(one[0]!.detail).toContain('A single miss in an earlier season');
    // Two misses in the window: both high.
    const twice = makeSeason({ id: '2025-10', wars: [war('#OLDER', 3, mirrors(['#P6']))] });
    expect(ofKind(run([twice, older, latest]), 'missed_attack').map((f) => f.severity)).toEqual(['high', 'high']);
    // Another year gets the year; a second season in the same month gets its day.
    const lastYear = makeSeason({ id: '2024-12', wars: [war('#LY', 1, mirrors(['#P6']))] });
    const june = makeSeason({ id: '2025-06', wars: [war('#J1', 1, mirrors())] });
    const midJune = makeSeason({ id: '2025-06-16', wars: [war('#J2', 4, [['#P6', '#E6', 0], ...mirrors(['#P6'])])] });
    const now = makeSeason({ id: '2025-07', wars: [war('#J3', 1, mirrors())] });
    expect(ofKind(run([lastYear, june, midJune, now], {}, { windowSeasons: 4 }), 'missed_attack')[0]!.title).toBe(`Missed attack (Dec '24 R1 vs ${THEM_NAME})`);
    expect(ofKind(run([june, midJune, now]), 'low_star')[0]!.title).toBe(`0★ on #6 from #6 (Jun 16 R4 vs ${THEM_NAME})`);
  });

  it('low_star: 0★ high, 1★ medium, with context', () => {
    const s = makeSeason({
      id: '2026-01',
      wars: [war('#W1', 1, [...mirrors(['#P4', '#P5']), ['#P4', '#E4', 0], ['#P5', '#E2', 1]]), war('#W2', 2, [...mirrors(['#P4']), ['#P4', '#E4', 1]])],
    });
    const low = ofKind(run([s]), 'low_star');
    expect(low.map((f) => [f.playerTag, f.severity, f.title])).toEqual([
      ['#P4', 'high', `0★ on #4 from #4 (R1 vs ${THEM_NAME})`],
      ['#P4', 'medium', `1★ on #4 from #4 (R2 vs ${THEM_NAME})`],
      ['#P5', 'medium', `1★ on #2 from #5 (R1 vs ${THEM_NAME})`],
    ]);
    expect(low[2]!.detail).toContain('3 ranks above their own spot');
    expect(low[2]!.metrics).toMatchObject({ reach: 3, stars: 1 });
  });

  describe('repeat_low_star (Poisson-binomial tail of the window’s ≤1★ hits)', () => {
    // P4 on its mirror E4: P(3★) 0.70, so P(≤1★) = 0.09 per hit.
    const p4Season = (id: string, results: number[]) =>
      makeSeason({ id, wars: results.map((stars, i) => war(`#${id}R${i + 1}`, i + 1, [...mirrors(['#P4']), ['#P4', '#E4', stars]])) });

    it("'concerning' (high) when the bad-luck probability is under 2%", () => {
      const flags = run([p4Season('2026-01', [0, 1])]); // 2 of 2: P = 0.09² = 0.8%
      const repeat = ofKind(flags, 'repeat_low_star');
      expect(repeat).toHaveLength(1);
      expect(repeat[0]).toMatchObject({
        playerTag: '#P4',
        severity: 'high',
        id: 'repeat_low_star:#P4:2026-01',
        title: 'Concerning: 2 hits of 1★ or less in the last 3 seasons',
      });
      expect(repeat[0]!.metrics).toMatchObject({ level: 'concerning', lowStarHits: 2, attacks: 2, zeroStarHits: 1 });
      expect(repeat[0]!.metrics!.pBadLuck).toBeCloseTo(0.0081, 4);
      expect(repeat[0]!.metrics!.expectedLowStarHits).toBeCloseTo(0.18, 3);
      expect(repeat[0]!.detail).toContain('2 of 2 hits at 1★ or less in the last 3 seasons; bad luck alone explains that only <1% of the time');
      expect(repeat[0]!.detail).toContain('Worth a talk before the next lineup.');
      expect(repeat[0]!.detail).toContain('0★ on #4 from #4');
    });

    it("'watch' (medium) at 2% ≤ p < 10%, nothing when bad luck explains it", () => {
      // 2 of 5: P(K >= 2), K ~ Bin(5, 0.09) = 6.7%.
      const watch = ofKind(run([p4Season('2026-01', [1, 3, 3, 1, 3])]), 'repeat_low_star');
      expect(watch).toHaveLength(1);
      expect(watch[0]).toMatchObject({ severity: 'medium', title: 'Watch: 2 hits of 1★ or less in the last 3 seasons' });
      expect(watch[0]!.metrics!.pBadLuck).toBeCloseTo(0.0674, 3);
      expect(watch[0]!.detail).toContain('only 7% of the time (about 0.5 expected');
      // 2 of 10 (two seasons): 22.6% by bad luck — no flag.
      const lucky = run([p4Season('2025-12', [1, 3, 3, 3, 3]), p4Season('2026-01', [3, 1, 3, 3, 3])]);
      expect(ofKind(lucky, 'repeat_low_star')).toHaveLength(0);
      expect(ofKind(lucky, 'low_star')).toHaveLength(2);
    });

    it("3+ low-star hits are 'concerning' once they are unlikely to be luck", () => {
      // 3 of 10: P(K >= 3) = 5.4% (< 10%, k >= 3).
      const flags = run([p4Season('2025-12', [1, 3, 3, 1, 3]), p4Season('2026-01', [3, 1, 3, 3, 3])]);
      const repeat = ofKind(flags, 'repeat_low_star');
      expect(repeat.map((f) => [f.severity, f.metrics!.level, f.metrics!.lowStarHits])).toEqual([['high', 'concerning', 3]]);
      expect(repeat[0]!.metrics!.pBadLuck).toBeCloseTo(0.0541, 3);
    });

    it('a weaker hitter needs more low-star hits before it is unusual', () => {
      // Skill -0.4: P(3★) 0.30 on the mirror, P(≤1★) 0.21 per hit — 2 of 5 is 28% likely by luck.
      const flags = run([p4Season('2026-01', [1, 3, 3, 1, 3])], { '#P4': -0.4 });
      expect(ofKind(flags, 'repeat_low_star')).toHaveLength(0);
    });
  });

  describe('overreach_fail (5+ ranks up or a higher TH, < 3★, risky own odds, a real choice)', () => {
    it('reports own odds vs the environment and own rank, and the better open bases; severity by odds and stars', () => {
      // P6 (#6) opens on E1 (#1): reach 5, own P(3★) 0.5 < 0.7; environment 0.7; own-rank base 0.7. E3..E6 are worth
      // ≥ 0.1 more expected stars to P6 (E2, at 0.54, only 0.06 more).
      const s = makeSeason({
        id: '2026-01',
        wars: [war('#W1', 1, [['#P6', '#E1', 2], ...mirrors(['#P6'])]), war('#W2', 2, [['#P6', '#E1', 1], ...mirrors(['#P6'])])],
      });
      const flags = run([s]);
      const fails = ofKind(flags, 'overreach_fail', '#P6');
      expect(fails.map((f) => [f.id, f.severity])).toEqual([
        ['overreach_fail:#P6:#W2:1', 'high'], // 1★ at 50% odds
        ['overreach_fail:#P6:#W1:1', 'medium'], // 2★
      ]);
      expect(fails[1]!.metrics).toMatchObject({
        reach: 5,
        pTriple: 0.5,
        pTripleEnv: 0.7,
        pTripleAtOwnRank: 0.7,
        easierOpenBases: 4,
        untouchedBasesBefore: 5,
        bestAltRank: 6,
        bestAltPTriple: 0.99,
      });
      expect(fails[1]!.metrics!.logitGapVsEnv).toBeCloseTo(-0.847, 3);
      expect(fails[1]!.metrics!.altGain).toBeCloseTo(1.4 * 0.49, 3);
      expect(fails[1]!.detail).toContain(
        'Their own 3★ odds there were 50%, against 70% for an average attacker on an average same-TH base that season and 70% for them on a same-TH base at their own rank; 4 untouched bases were worth more to them (best: #6 (TH18), untouched, 99% 3★ — 3.0 expected stars vs 2.3 on #1).',
      );
      // Two fails in ONE season are not "chronic".
      expect(ofKind(flags, 'chronic_overreach', '#P6')).toHaveLength(0);
    });

    it('chronic_overreach: 3+ fails, or 2 in different seasons — dated by the latest fail', () => {
      const failWar = (tag: string, round: number, stars: number) => war(tag, round, [['#P6', '#E1', stars], ...mirrors(['#P6'])]);
      const twoSeasons = run([makeSeason({ id: '2025-12', wars: [failWar('#A1', 1, 2)] }), makeSeason({ id: '2026-01', wars: [failWar('#B1', 1, 1)] })]);
      const chronic = ofKind(twoSeasons, 'chronic_overreach', '#P6');
      expect(chronic).toHaveLength(1);
      expect(chronic[0]).toMatchObject({ severity: 'high', season: '2026-01', title: 'Chronic overreach: 2 failed reaches in the last 3 seasons' });
      expect(chronic[0]!.metrics).toMatchObject({ overreachFails: 2, seasons: 2, riskyReaches: 2, riskyReachTriples: 0, attacks: 2 });
      // The advice uses the player's own realistic odds, not a fixed 70%.
      expect(chronic[0]!.detail).toContain('Steer them to bases near their own spot (about 70% for them on a same-TH base at their own rank)');
      const three = run([makeSeason({ id: '2026-01', wars: [failWar('#C1', 1, 2), failWar('#C2', 2, 1), failWar('#C3', 3, 2)] })]);
      expect(ofKind(three, 'chronic_overreach', '#P6').map((f) => f.metrics!.overreachFails)).toEqual([3]);
      // An earlier-season fail is dated (and titled) with its season.
      expect(ofKind(twoSeasons, 'overreach_fail', '#P6').map((f) => f.title)).toEqual([
        `Overreach: 1★ on #1 from #6 (R1 vs ${THEM_NAME})`,
        `Overreach: 2★ on #1 from #6 (Dec '25 R1 vs ${THEM_NAME})`,
      ]);
    });

    it('no flag when the attacker’s own odds are fine, or when they tripled', () => {
      const s = makeSeason({ id: '2026-01', wars: [war('#W1', 1, [['#P6', '#E1', 2], ...mirrors(['#P6'])])] });
      expect(ofKind(run([s], { '#P6': 0.2 }), 'overreach_fail')).toHaveLength(0); // own 0.70, level with the environment
      const tripled = makeSeason({ id: '2026-01', wars: [war('#W1', 1, [['#P6', '#E1', 3], ...mirrors(['#P6'])])] });
      expect(ofKind(run([tripled]), 'overreach_fail')).toHaveLength(0);
    });

    it('a forced pick is not an overreach: the last attacker with one untouched base left, everything else already starred', () => {
      // Everyone else hits first; P6 goes last with only #1 untouched (#3–#6 at 2★, #2 tripled) — twice, in two seasons.
      const forced = (stars: number): AttackInput[] => [
        ['#P1', '#E2', 3],
        ['#P2', '#E3', 2],
        ['#P3', '#E4', 2],
        ['#P4', '#E5', 2],
        ['#P5', '#E6', 2],
        ['#P6', '#E1', stars],
      ];
      const seasons = [
        makeSeason({ id: '2025-12', wars: [war('#F1', 1, forced(1))] }),
        makeSeason({ id: '2026-01', wars: [war('#F2', 1, forced(2))] }),
      ];
      const flags = run(seasons);
      expect(ofKind(flags, 'overreach_fail', '#P6')).toHaveLength(0);
      expect(ofKind(flags, 'chronic_overreach', '#P6')).toHaveLength(0);
      expect(ofKind(flags, 'low_star', '#P6')).toHaveLength(1); // the 1★ is still a low-star hit
      // The same reach with an easier base still untouched is a choice, and flagged.
      const chosen = makeSeason({ id: '2026-01', wars: [war('#F3', 1, [['#P1', '#E2', 3], ['#P2', '#E3', 2], ['#P6', '#E1', 2], ...mirrors(['#P1', '#P2', '#P6'])])] });
      expect(ofKind(run([chosen]), 'overreach_fail', '#P6')).toHaveLength(1);
    });

    it('a reach the best plan asked for is not an overreach (following the bot’s own plan never gets a player flagged)', () => {
      // P6 (TH19, #6) takes #1 at 50% while the TH17 #6 is untouched — worth far more to P6 alone. With P5 a TH17 still to
      // hit, the plan at that moment sends P6 up to #1 and P5 to the TH17 (#1 at TH+2 is near-hopeless for P5).
      const lineup = (p5th: number): MemberInput[] => ['#P1', '#P2', '#P3', '#P4', { tag: '#P5', th: p5th }, '#P6'];
      const enemy: MemberInput[] = ['#E1', '#E2', '#E3', '#E4', '#E5', { tag: '#E6', th: 17 }];
      const attacks: AttackInput[] = [['#P1', '#E2', 3], ['#P2', '#E3', 3], ['#P3', '#E4', 3], ['#P4', '#E5', 3], ['#P6', '#E1', 2], ['#P5', '#E6', 3]];
      const make = (p5th: number) =>
        makeSeason({
          id: '2026-01',
          wars: [makeWar({ warTag: '#PL', round: 1, clan: { tag: US, members: lineup(p5th) }, opponent: { tag: THEM, name: 'Them', members: enemy }, attacks })],
        });
      expect(ofKind(run([make(17)]), 'overreach_fail', '#P6')).toHaveLength(0);
      // Same hit, but the teammate still to hit is a TH19 who would rather take #1: now it was P6's own choice.
      expect(ofKind(run([make(19)]), 'overreach_fail', '#P6')).toHaveLength(1);
    });

    it('a higher TH counts at any reach; 3-4 ranks up at the same TH never does', () => {
      const lineup: MemberInput[] = ['#P1', '#P2', '#P3', '#P4', '#P5', { tag: '#P6', th: 18 }];
      const thUp = makeSeason({ id: '2026-01', wars: [war('#W1', 1, [['#P6', '#E5', 2], ...mirrors(['#P6'])], 'warEnded', lineup)] });
      const fails = ofKind(run([thUp]), 'overreach_fail', '#P6');
      expect(fails).toHaveLength(1); // reach 1, TH+1, own 0.36
      expect(fails[0]!.detail).toContain('a TH+1 base');
      // P5 reaches 3-4 ranks (same TH) three times and fails twice: not an overreach, not chronic.
      const wars = [
        war('#W1', 1, [['#P5', '#E2', 2], ...mirrors(['#P5'])]),
        war('#W2', 2, [['#P5', '#E2', 1], ...mirrors(['#P5'])]),
        war('#W3', 3, [['#P5', '#E1', 3], ...mirrors(['#P5'])]),
      ];
      const flags = run([makeSeason({ id: '2026-01', wars })]);
      expect(ofKind(flags, 'overreach_fail', '#P5')).toHaveLength(0);
      expect(ofKind(flags, 'chronic_overreach', '#P5')).toHaveLength(0);
    });
  });

  describe('underperforming / trend shoutout (z-test over the last 12 seasons, n >= 15)', () => {
    // P3 on E5: average attacker P(3★) 0.78, E[stars] 2.692 — a 2★ is -0.692, a 3★ +0.308.
    const p3Wars = (results: number[], prefix: string) =>
      results.map((stars, i) => war(`#${prefix}${i + 1}`, i + 1, [['#P3', '#E5', stars], ...mirrors(['#P3', '#P5']), ['#P5', '#E3', 3]]));

    it('medium below z = -2, high below z = -3; the minimum sample size applies', () => {
      // 16 hits, 10 of them 2★: mean -0.317★ per hit, z = -2.54.
      const medium = seasonsOf(2, (i) => p3Wars(i === 0 ? [2, 2, 2, 2, 2, 3, 3, 3] : [2, 2, 2, 2, 2, 3, 3, 3], `M${i}`));
      const under = ofKind(run(medium), 'underperforming');
      expect(under.map((f) => [f.playerTag, f.severity])).toEqual([['#P3', 'medium']]);
      expect(under[0]!.metrics).toMatchObject({ attacks: 16, seasons: 12 });
      expect(under[0]!.metrics!.perAttack).toBeCloseTo(-0.317, 3);
      expect(under[0]!.metrics!.z).toBeCloseTo(-2.54, 2);
      expect(under[0]!.title).toBe('Below expectation over the last 12 seasons: −0.32★/hit in 16 hits (this season 3/8 3★)');
      expect(under[0]!.detail).toContain('2.5× the usual noise for 16 hits');
      expect(under[0]!.season).toBe('2020-02'); // still below expectation this season → dated this season
      // 15 straight 2★: z = -5.4 -> high; with a 16-hit minimum, nothing.
      const high = seasonsOf(2, (i) => p3Wars(i === 0 ? Array(8).fill(2) : Array(7).fill(2), `H${i}`));
      expect(ofKind(run(high), 'underperforming').map((f) => f.severity)).toEqual(['high']);
      expect(ofKind(run(high, {}, { minAttacksForTrend: 16 }), 'underperforming')).toHaveLength(0);
    });

    it('an old pattern with fine recent hits is a low, undated note; high needs the flag window below expectation too', () => {
      // 15 2★ hits a year ago, then 4/4 3★ this season: 19 hits, −0.48★ per hit, z = −4.2. P3 sits out in between.
      const benched = (i: number) => [
        war(`#N${i}`, 1, [['#P1', '#E1', 3], ['#P2', '#E2', 3], ['#P7', '#E3', 3], ['#P4', '#E4', 3], ['#P5', '#E5', 3], ['#P6', '#E6', 3]], 'warEnded', [
          '#P1',
          '#P2',
          '#P7',
          '#P4',
          '#P5',
          '#P6',
        ]),
      ];
      const old = seasonsOf(12, (i) => (i === 0 ? p3Wars(Array(8).fill(2), 'A') : i === 1 ? p3Wars(Array(7).fill(2), 'B') : i === 11 ? p3Wars([3, 3, 3, 3], 'C') : benched(i)));
      const flag = ofKind(run(old), 'underperforming', '#P3')[0]!;
      expect(flag).toMatchObject({ severity: 'low', kind: 'underperforming' });
      expect(flag.season).toBeUndefined(); // not a "this season" call
      expect(flag.metrics!.z as number).toBeLessThan(-3);
      expect(flag.title).toBe('Below expectation over the last 12 seasons: −0.48★/hit in 19 hits (this season 4/4 3★)');
      expect(flag.detail).toContain('An older pattern: the recent hits are fine.');
      expect(flag.metrics).toMatchObject({ pattern: 'older', currentAttacks: 4, windowAttacks: 4 });
      // The same z but recent hits also poor: medium (high needs ≥ 6 hits in the flag window).
      const recentBad = seasonsOf(12, (i) => (i === 0 ? p3Wars(Array(8).fill(2), 'A') : i === 1 ? p3Wars(Array(7).fill(2), 'B') : i === 11 ? p3Wars([2, 2, 3, 3], 'C') : benched(i)));
      expect(ofKind(run(recentBad), 'underperforming', '#P3').map((f) => [f.severity, f.season])).toEqual([['medium', '2020-12']]);
    });

    it('only counts the last 12 seasons and only players still around', () => {
      // 15 bad hits 13 seasons ago, clean since: outside the trend window.
      const old = seasonsOf(13, (i) => (i === 0 ? p3Wars(Array(15).fill(2), 'OLD') : [war(`#N${i}`, 1, mirrors())]));
      expect(ofKind(run(old), 'underperforming')).toHaveLength(0);
      // Bad hits inside the window, but the player left 3+ seasons ago (not in the flag window, not in the roster).
      const gone = seasonsOf(5, (i) =>
        i < 2 ? p3Wars(Array(8).fill(2), `G${i}`) : [war(`#N${i}`, 1, mirrors(['#P3']), 'warEnded', ['#P1', '#P2', '#P7', '#P4', '#P5', '#P6'])],
      );
      expect(ofKind(run(gone), 'underperforming')).toHaveLength(0);
    });

    it('a significantly positive trend earns a shoutout for eligible current players', () => {
      // P1..P5 3★ their mirror 16 times: +0.42★ per hit, z = 3.4.
      const good = seasonsOf(2, (i) => Array.from({ length: 8 }, (_, r) => war(`#T${i}${r}`, r + 1, mirrors())));
      const trend = ofKind(run(good), 'shoutout').filter((f) => f.id.endsWith(':trend'));
      expect(trend.map((f) => f.playerTag).sort()).toEqual(['#P1', '#P2', '#P3', '#P4', '#P5']);
      expect(trend[0]!.title).toBe('Consistently above expectation over the last 12 seasons: +0.42★ per hit in 16 hits');
      expect(trend[0]!.metrics!.z).toBeCloseTo(3.36, 2);
      expect(trend[0]!.detail).toContain('so it is skill, not luck');
    });
  });

  it('zero_value_hit: medium on an already-3★ base, low otherwise, not duplicated for low-star hits', () => {
    const s = makeSeason({
      id: '2026-01',
      wars: [
        war('#W1', 1, [
          ['#P1', '#E1', 3],
          ['#P2', '#E1', 3],
          ['#P3', '#E3', 2],
          ['#P4', '#E3', 2],
          ['#P5', '#E5', 0],
          ['#P6', '#E6', 3],
        ]),
      ],
    });
    const zero = ofKind(run([s]), 'zero_value_hit');
    expect(zero.map((f) => [f.playerTag, f.severity])).toEqual([
      ['#P2', 'medium'],
      ['#P4', 'low'],
    ]);
    expect(zero[0]!.title).toBe(`Hit an already-3★ base: #1 (R1 vs ${THEM_NAME})`);
    expect(zero[0]!.detail).toContain('5 untouched bases were still open (hardest #2)');
  });

  it('late_top_hitter: always low (never the shoutout level), phrased as opportunity cost, title states its window', () => {
    const late: AttackInput[] = [
      ['#P2', '#E1', 3],
      ['#P3', '#E2', 3],
      ['#P4', '#E3', 3],
      ['#P5', '#E4', 3],
      ['#P6', '#E5', 3],
      ['#P1', '#E6', 3], // last, 1 base open, a lower TH
    ];
    const one = run([makeSeason({ id: '2026-01', wars: [war('#W1', 1, late)] })], { '#P1': 0.15 });
    // One easy leftover is enough for the flag; it is a prompt for a word with them ('low'), never 'info' (shoutouts).
    expect(ofKind(one, 'late_top_hitter').map((f) => f.severity)).toEqual(['low']);
    const s = makeSeason({ id: '2026-01', wars: [war('#W1', 1, late), war('#W2', 2, late)] });
    const lt = ofKind(run([s], { '#P1': 0.15 }), 'late_top_hitter');
    expect(lt).toHaveLength(1);
    expect(lt[0]).toMatchObject({
      playerTag: '#P1',
      severity: 'low',
      id: 'late_top_hitter:#P1:2026-01',
      title: 'Opportunity cost: top hitter usually goes late (100% through our order, last 3 seasons)',
    });
    expect(lt[0]!.metrics).toMatchObject({ avgOrderPct: 1, easyLeftoverHits: 2, attacks: 2, triples: 2 });
    expect(lt[0]!.detail).toContain('2/2 3★ in the last 3 seasons');
    expect(ofKind(run([s], { '#P1': 0.15 }, { windowSeasons: 1 }), 'late_top_hitter')[0]!.title).toBe(
      'Opportunity cost: top hitter usually goes late (100% through our order, this season)',
    );
    expect(lt[0]!.detail).toContain('around our hit #6 of 6');
    expect(lt[0]!.detail).toContain('The results are not the issue');
    expect(lt[0]!.detail).toContain('Sending them early at the hardest open base');
    // Not a top hitter (no skill -> low confidence) -> no flag; same hitter going first -> no flag.
    expect(ofKind(run([s]), 'late_top_hitter')).toHaveLength(0);
    const early = makeSeason({ id: '2026-01', wars: [war('#W1', 1, mirrors())] });
    expect(ofKind(run([early], { '#P1': 0.15 }), 'late_top_hitter')).toHaveLength(0);
  });

  it('wasted_top_hitter: easy base taken while a harder base was open and then never 3★’d', () => {
    const s = makeSeason({
      id: '2026-01',
      wars: [
        // P1 takes the TH18 first; #1 (harder) ends the war at 2★.
        war('#W1', 1, [['#P1', '#E6', 3], ['#P2', '#E1', 2], ...mirrors(['#P1', '#P2', '#P6']), ['#P6', '#E2', 2]]),
        // Same opening, but #1 gets 3★'d later anyway -> no flag.
        war('#W2', 2, [['#P1', '#E6', 3], ['#P2', '#E1', 3], ...mirrors(['#P1', '#P2', '#P6']), ['#P6', '#E2', 2]]),
        // In progress: the outcome is not known yet -> no flag.
        war('#W3', 3, [['#P1', '#E6', 3], ['#P2', '#E1', 2]], 'inWar'),
      ],
    });
    const wasted = ofKind(run([s], { '#P1': 0.15 }), 'wasted_top_hitter');
    expect(wasted).toHaveLength(1);
    expect(wasted[0]).toMatchObject({ id: 'wasted_top_hitter:#P1:#W1:1', round: 1, attackId: '#W1:1', severity: 'medium' });
    expect(wasted[0]!.title).toBe(`Top hitter on an easy base: #6 while harder #1 was untouched and stayed un-3★'d (R1 vs ${THEM_NAME})`);
    // Untouched and later un-3★'d: #1 (0.70 for an average attacker: harder) and #2 (0.74: easy, not counted).
    expect(wasted[0]!.metrics).toMatchObject({
      hardestOpenRank: 1,
      hardestStarsBefore: 0,
      hardOpenBases: 1,
      hardestFinalStars: 2,
      pTripleOnHardest: 0.85,
      pTripleAvgOnHardest: 0.7,
    });
    expect(wasted[0]!.detail).toContain('the war then failed to 3★ them: #1 (ended 2★)');
    expect(wasted[0]!.detail).toContain('(#1, a top hitter: 85% 3★ vs an average same-TH base that season)');
    // Not a top hitter (rated 0.75 < 0.80) -> nothing.
    expect(ofKind(run([s], { '#P1': 0.05 }), 'wasted_top_hitter')).toHaveLength(0);
  });

  it('wasted_top_hitter: a harder base that already had stars was taken, not open — no flag', () => {
    // P2 2★s #1 BEFORE the top hitter takes the TH18: the only harder base was already starred.
    const s = makeSeason({
      id: '2026-01',
      wars: [war('#W1', 1, [['#P2', '#E1', 2], ['#P1', '#E6', 3], ...mirrors(['#P1', '#P2', '#P6']), ['#P6', '#E2', 2]])],
    });
    expect(ofKind(run([s], { '#P1': 0.15 }), 'wasted_top_hitter')).toHaveLength(0);
  });

  it('shoutouts: perfect season, long streak, top stars-over-expected — eligible current players only', () => {
    const lineup: MemberInput[] = ['#P1', '#P2', '#P3', '#P4', '#P5', { tag: '#P6', th: 18 }];
    const s1 = makeSeason({ id: '2026-01', wars: [1, 2, 3, 4].map((r) => war(`#X${r}`, r, mirrors(), 'warEnded', lineup)) });
    const s2 = makeSeason({
      id: '2026-02',
      state: 'inWar',
      wars: [1, 2, 3].map((r) => war(`#Y${r}`, r, [...mirrors(['#P5']), ['#P5', '#E5', 2]], 'warEnded', lineup)),
    });
    const flags = run([s1, s2]);
    const shout = ofKind(flags, 'shoutout');
    expect(shout.every((f) => f.severity === 'info')).toBe(true);
    expect(shout.some((f) => f.playerTag === '#P6')).toBe(false); // TH18 under a TH19 minimum
    const perfect = shout.filter((f) => f.id.endsWith(':perfect'));
    expect(perfect.filter((f) => f.season === '2026-01').map((f) => f.playerTag).sort()).toEqual(['#P1', '#P2', '#P3', '#P4', '#P5']);
    expect(perfect.find((f) => f.season === '2026-01')!.title).toBe('Perfect season: 4/4 3★ in 2026-01');
    expect(perfect.some((f) => f.season === '2026-02')).toBe(false); // 3 hits < perfectSeasonMinAttacks
    const streaks = shout.filter((f) => f.id.endsWith(':streak'));
    expect(streaks.map((f) => f.playerTag).sort()).toEqual(['#P1', '#P2', '#P3', '#P4']); // 7 in a row; P5 broke it
    expect(streaks[0]!.title).toBe('7 3★ attacks in a row');
    // A missed attack inside the run doesn't end it, but the shoutout says so.
    const s2Miss = makeSeason({
      id: '2026-02',
      state: 'inWar',
      wars: [1, 2, 3, 4].map((r) => war(`#Y${r}`, r, r === 2 ? mirrors(['#P1', '#P5']) : [...mirrors(['#P5']), ['#P5', '#E5', 2]], 'warEnded', lineup)),
    });
    const withMiss = ofKind(run([s1, s2Miss]), 'shoutout').find((f) => f.playerTag === '#P1' && f.id.endsWith(':streak'))!;
    expect(withMiss.title).toBe('7 3★ attacks in a row (1 missed attack in that span)');
    expect(withMiss.metrics).toMatchObject({ currentTriple: 7, missedInStreak: 1 });
    expect(withMiss.detail).toContain('but missed 1 attack along the way');
    const top = shout.filter((f) => f.id.endsWith(':top'));
    expect(top).toHaveLength(3);
    expect(top.every((f) => f.playerTag !== '#P5')).toBe(true);
    // Lowering the TH minimum makes P6 eligible.
    expect(ofKind(run([s1, s2], {}, undefined, { eligibleMinTH: 18 }), 'shoutout').some((f) => f.playerTag === '#P6')).toBe(true);
    // Players who left (not in the latest lineups) get no shoutouts, but their past events are still flagged.
    const s3 = makeSeason({ id: '2026-03', wars: [war('#Z1', 1, mirrors(['#P1']), 'warEnded', ['#P7', '#P2', '#P3', '#P4', '#P5', '#P6'])] });
    const later = run([s1, s2, s3]);
    expect(ofKind(later, 'shoutout').some((f) => f.playerTag === '#P1')).toBe(false);
  });

  it('only looks at the last windowSeasons seasons', () => {
    const old = makeSeason({ id: '2025-10', wars: [war('#OLD', 1, mirrors(['#P6']))] });
    const rest = ['2025-11', '2025-12', '2026-01'].map((id, i) => makeSeason({ id, wars: [war(`#N${i}`, 1, mirrors())] }));
    expect(ofKind(run([old, ...rest]), 'missed_attack')).toHaveLength(0);
    expect(ofKind(run([old, ...rest], {}, { windowSeasons: 4 }), 'missed_attack')).toHaveLength(1);
  });

  it('sorts by severity then recency, with unique ids and readable text', () => {
    const s = makeSeason({
      id: '2026-01',
      wars: [war('#W1', 1, [...mirrors(['#P4', '#P6']), ['#P4', '#E4', 1]]), war('#W2', 2, [...mirrors(['#P5']), ['#P5', '#E5', 0]])],
    });
    const flags = run([s]);
    const sev = { high: 0, medium: 1, low: 2, info: 3 } as const;
    for (let i = 1; i < flags.length; i++) expect(sev[flags[i - 1]!.severity]).toBeLessThanOrEqual(sev[flags[i]!.severity]);
    const highs = flags.filter((f) => f.severity === 'high');
    expect(highs.map((f) => f.kind)).toEqual(['low_star', 'missed_attack']); // R2 0★ before the R1 miss
    expect(new Set(flags.map((f) => f.id)).size).toBe(flags.length);
    for (const f of flags) {
      expect(f.title.length).toBeGreaterThan(0);
      expect(f.detail.length).toBeGreaterThan(f.title.length / 2);
    }
    expect(computeFlags(datasetOf(), stubModel(), [])).toEqual([]);
  });
});

describe('computeFlags (real data)', () => {
  const ds = loadDataset();
  const latest = ds.seasons.at(-1)!;
  const windowStart = latest.index - 2;
  const seasonIndex = new Map(ds.seasons.map((s) => [s.id, s.index]));
  // The real CWL roster of the current season (41 players, TH15-TH19).
  const roster = loadSeasons()
    .find((s) => s.id === latest.id)!
    .clans.find((c) => c.tag === OUR_CLAN)!
    .roster.map((m) => m.tag);
  const models: [string, RatingModel][] = [
    ['baseline', createBaselineModel(fitBaselineModel(ds.attacks, { fittedAt: '2026-12-08T00:00:00.000Z' }))],
    ['default (IRT)', createModel(fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: '2026-12-08T00:00:00.000Z' }))],
  ];
  const results = models.map(([label, model]) => {
    const players = computePlayerSummaries(ds, model, { currentRoster: roster });
    return { label, model, players, flags: computeFlags(ds, model, players) };
  });

  it.each(results.map((r) => [r.label, r] as const))('%s: readable, unique flags for our players inside the window', (_label, r) => {
    const ours = new Set(r.players.map((p) => p.tag));
    expect(r.flags.length).toBeGreaterThan(5);
    expect(new Set(r.flags.map((f) => f.id)).size).toBe(r.flags.length);
    for (const f of r.flags) {
      expect(f.title.trim().length).toBeGreaterThan(0);
      expect(f.detail.trim().length).toBeGreaterThan(0);
      expect(`${f.title} ${f.detail} ${JSON.stringify(f.metrics ?? {})}`).not.toMatch(/undefined|NaN|Infinity/);
      expect(ours.has(f.playerTag)).toBe(true);
      // Every flag is dated inside the window, except long-run trends whose recent hits are fine (undated notes).
      if (f.season === undefined) expect([f.kind, f.severity]).toEqual(['underperforming', 'low']);
      else expect(seasonIndex.get(f.season)!).toBeGreaterThanOrEqual(windowStart);
    }
    // Shoutouts only for eligible (current roster, TH19+) players.
    const byTag = new Map(r.players.map((p) => [p.tag, p]));
    for (const f of r.flags.filter((x) => x.kind === 'shoutout')) {
      expect(byTag.get(f.playerTag)!.inCurrentRoster).toBe(true);
      expect(byTag.get(f.playerTag)!.th).toBeGreaterThanOrEqual(19);
    }
  });

  it.each(results.map((r) => [r.label, r] as const))('%s: names in titles/details are bidi-isolated, playerName stays plain', (_label, r) => {
    for (const f of r.flags) {
      expect(f.playerName, f.id).not.toMatch(/[\u2066-\u2069]/);
      // Every name in a sentence is wrapped: the player's own name never appears bare.
      if (f.detail.includes(f.playerName)) expect(f.detail, f.id).toContain(iso(f.playerName));
      expect(`${f.title} ${f.detail}`.replaceAll(iso(f.playerName), ''), f.id).not.toContain(f.playerName);
    }
    // An RTL opponent (Oct R4 vs الاسود) stays a unit in the title, the round number on its left.
    const rtl = r.flags.find((f) => f.kind === 'missed_attack' && f.title.includes('الاسود'))!;
    expect(rtl.title).toBe(`Missed attack (Oct R4 vs ${iso('الاسود')})`);
    expect(rtl.detail).toContain(`R4 vs ${iso('الاسود')} but never attacked`);
  });

  it.each(results.map((r) => [r.label, r] as const))('%s: every low-star hit and missed attack in the window is flagged', (_label, r) => {
    const lowHits = ds.attacks.filter((a) => a.isOurs && a.seasonIndex >= windowStart && a.stars <= 1).length;
    const misses = ds.missed.filter((m) => m.isOurs && m.seasonIndex >= windowStart).length;
    expect(r.flags.filter((f) => f.kind === 'low_star')).toHaveLength(lowHits);
    expect(r.flags.filter((f) => f.kind === 'missed_attack')).toHaveLength(misses);
  });

  it.each(results.map((r) => [r.label, r] as const))('%s: Lord Thanatos — no low-star flags, late hitting is info/low, praised', (_label, r) => {
    const lt = r.flags.filter((f) => f.playerTag === '#JPYJVQYG');
    expect(lt.some((f) => f.kind === 'low_star' || f.kind === 'repeat_low_star' || f.kind === 'underperforming')).toBe(false);
    for (const f of r.flags.filter((x) => x.kind === 'late_top_hitter')) {
      expect(f.severity).toBe('low');
      expect(f.title).toMatch(/^Opportunity cost: .*, last 3 seasons\)$/);
    }
    expect(lt.some((f) => f.kind === 'missed_attack' && f.season === '2026-11-02' && f.round === 2)).toBe(true);
    expect(lt.some((f) => f.id === `shoutout:#JPYJVQYG:${latest.id}:streak`)).toBe(true);
  });

  it('IRT: Lord Thanatos goes late and has landed on easy leftovers (with base difficulty in the model)', () => {
    const late = results[1]!.flags.filter((f) => f.playerTag === '#JPYJVQYG' && f.kind === 'late_top_hitter');
    expect(late).toHaveLength(1);
    expect(late[0]!.metrics!.avgOrderPct as number).toBeGreaterThanOrEqual(0.7);
    expect(late[0]!.detail).toContain('The results are not the issue');
  });

  it('IRT: matches the research — sonhaha’s two reaches are the overreaches; the known underperformers are flagged', () => {
    const { flags } = results[1]!;
    // sonhaha's two ≤1★ hits are both overreach fails, so they are not repeated as a repeat_low_star pattern.
    expect(flags.filter((f) => f.kind === 'repeat_low_star').map((f) => f.playerName)).not.toContain('sonhaha');
    // Both of sonhaha's reaches from #15 (to #10 and #5) were 1★ at under 60% odds with better bases open -> high.
    const sonhaha = flags.filter((f) => f.playerName === 'sonhaha' && f.kind === 'overreach_fail');
    expect(sonhaha.map((f) => f.severity)).toEqual(['high', 'high']);
    expect(sonhaha[0]!.title).toMatch(/^Overreach: 1★ on #5 from #15 \(R4 /);
    expect(sonhaha[1]!.title).toMatch(/^Overreach: 1★ on #10 from #15 \(R3 /);
    for (const f of sonhaha) expect(f.metrics!.altGain as number).toBeGreaterThanOrEqual(0.2);
    // Two fails in one season are not "chronic".
    expect(flags.some((f) => f.kind === 'chronic_overreach' && f.playerName === 'sonhaha')).toBe(false);
    // Worst stars-over-expected in the research: ROAD88, Carlos, crashzilla00, Luis, Clearly, Ali Shalaby.
    const under = flags.filter((f) => f.kind === 'underperforming');
    const names = new Set(under.map((f) => f.playerName));
    for (const name of ['ROAD88', 'Carlos', 'crashzilla00', 'Luis']) expect(names.has(name), name).toBe(true);
    for (const name of names) expect(['ROAD88', 'Carlos', 'crashzilla00', 'Luis', 'Clearly', 'Ali Shalaby']).toContain(name);
    for (const f of under) expect(f.title).toMatch(/^Below expectation over the last 12 seasons: −\d\.\d\d★\/hit in \d+ hits \(/);
    // ROAD88: 15 of the 19 hits are old TH18 hits; this season 4/4 3★ → an older pattern, not a bench call.
    const road = under.find((f) => f.playerName === 'ROAD88')!;
    expect(road).toMatchObject({ severity: 'low' });
    expect(road.season).toBeUndefined();
    expect(road.title).toContain('(this season 4/4 3★)');
    // Luis, crashzilla00 and Carlos are still below expectation recently: they stay above 'low', dated this season.
    for (const name of ['Luis', 'crashzilla00', 'Carlos']) {
      const f = under.find((x) => x.playerName === name)!;
      expect(f.severity, name).not.toBe('low');
      expect(f.season, name).toBe(latest.id);
    }
    // Trend praise includes the best stars-over-expected on the roster.
    expect(flags.some((f) => f.id === `shoutout:#JPYJVQYG:${latest.id}:trend`)).toBe(true);
    // wasted_top_hitter stays rare (only when a harder base then went un-3★'d).
    expect(flags.filter((f) => f.kind === 'wasted_top_hitter').length).toBeLessThanOrEqual(8);
  });

  it('IRT: forced last-attack picks are not overreaches (Clearly, 2026-10-02 R4 and R7) — and not chronic', () => {
    const { flags } = results[1]!;
    for (const id of ['#8QLJGY2GR:29', '#8QL9QVL2Q:29']) expect(flags.some((f) => f.kind === 'overreach_fail' && f.attackId === id), id).toBe(false);
    expect(flags.some((f) => f.kind === 'chronic_overreach' && f.playerTag === '#C99URUVJ')).toBe(false);
    // Every overreach left had a clearly better base open for that attacker.
    for (const f of flags.filter((x) => x.kind === 'overreach_fail')) expect(f.metrics!.altGain as number, f.id).toBeGreaterThanOrEqual(0.1);
  });

  it('IRT: wasted_top_hitter only cites bases nobody had hit yet (headline = the hardest of them)', () => {
    const { flags } = results[1]!;
    const wasted = flags.filter((f) => f.kind === 'wasted_top_hitter');
    expect(wasted.length).toBeGreaterThan(0);
    const before = (warTag: string, order: number, defenderRank: number) =>
      ds.attacks.filter((a) => a.isOurs && a.warTag === warTag && a.order < order && a.defenderRank === defenderRank).length;
    for (const f of wasted) {
      const order = Number(f.attackId!.split(':')[1]);
      expect(before(f.warTag!, order, f.metrics!.hardestOpenRank as number), f.id).toBe(0);
      expect(f.metrics!.hardestStarsBefore).toBe(0);
      expect(f.detail).toMatch(/a top hitter: \d+% 3★ vs an average same-TH base that season/);
    }
    // The current season's three: #11 (R5), #6 (Ikkyo R4) and #6 (R3) — the 2★'d #2 / #1 / #1 are no longer cited.
    const headline = (id: string) => wasted.find((f) => f.attackId === id)?.metrics!.hardestOpenRank;
    expect([headline('#8RPQ8QGP0:13'), headline('#8RPPUYCLG:17'), headline('#8RP8GC0GG:17')]).toEqual([11, 6, 6]);
  });

  it('IRT: a single missed attack from an earlier season is medium and names the season', () => {
    const { flags } = results[1]!;
    const lt = flags.find((f) => f.kind === 'missed_attack' && f.playerTag === '#JPYJVQYG')!;
    expect(lt).toMatchObject({ season: '2026-11-02', round: 2, severity: 'medium', title: `Missed attack (Nov R2 vs ${iso('Les Minipatiks')})` });
    const streak = flags.find((f) => f.id === `shoutout:#JPYJVQYG:${latest.id}:streak`)!;
    expect(streak.title).toMatch(/^\d+ 3★ attacks in a row \(1 missed attack in that span\)$/);
  });
});
