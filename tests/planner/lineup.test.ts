import { describe, expect, it } from 'vitest';
import { buildDataset } from '../../src/core/analytics/dataset';
import type { Dataset, Flag, PlayerSummary, Standings, StandingRow, StatBlock } from '../../src/core/analytics/types';
import { createBaselineModel, fitBaselineModel } from '../../src/core/model/baseline';
import {
  assessStakes,
  FULL_MEDAL_STARS,
  recommendLineup,
  RESERVE_AFTER_ROUNDS,
  type RecommendLineupInput,
} from '../../src/core/planner/lineup';
import { isolateName as iso } from '../../src/core/text';
import type { Season, Tag, War, WarSide } from '../../src/core/types';
import { loadDataset, loadSeasons, OUR_CLAN } from '../helpers/data';

const LORD_THANATOS = '#JPYJVQYG';
const CIRIBASKI = '#L2J0J28L';
const ASIANFURY = '#2Y0J92V20';
const dataset = loadDataset();
const model = createBaselineModel(fitBaselineModel(dataset.attacks, { fittedAt: '2026-12-08T00:00:00.000Z' }));
const season = loadSeasons().find((s) => s.id === '2026-12-01')!;
const seasonIndex = dataset.seasons.find((s) => s.id === season.id)!.index;

function statBlock(over: Partial<StatBlock> = {}): StatBlock {
  return {
    wars: 0, attacks: 0, missed: 0, stars: 0, newStars: 0, triples: 0, twos: 0, ones: 0, zeros: 0, avgStars: 0,
    avgDestruction: 0, tripleRate: 0, lowRate: 0, expectedStars: 0, expectedTriples: 0, starsOverExpected: 0,
    triplesOverExpected: 0, avgReach: 0, avgThDiff: 0, hitsUp: 0, hitsUpTriples: 0, hitsDown: 0, hitsDownTriples: 0,
    avgOrderPct: 0, cleanups: 0, zeroValueHits: 0,
    defense: { defended: 0, starsAllowed: 0, triplesAllowed: 0, avgStarsAllowed: 0, tripleAllowedRate: 0 },
    ...over,
  };
}

/** Minimal player summaries: the recent window counts low-star hits and misses from the last 3 seasons. */
function summaries(ds: Dataset): PlayerSummary[] {
  const latest = ds.seasons.length - 1;
  const recent = ds.attacks.filter((a) => a.isOurs && a.seasonIndex >= latest - 2);
  const tags = new Set(ds.attacks.filter((a) => a.isOurs).map((a) => a.attackerTag));
  return [...tags].map((tag) => {
    const mine = recent.filter((a) => a.attackerTag === tag);
    const missed = ds.missed.filter((m) => m.isOurs && m.playerTag === tag && m.seasonIndex >= latest - 2).length;
    return {
      tag,
      name: ds.attacks.find((a) => a.attackerTag === tag)!.attackerName,
      th: 19,
      inCurrentRoster: true,
      firstSeason: '',
      lastSeason: '',
      seasonsPlayed: 0,
      rating: model.rating(tag, 19),
      windows: {
        recent: statBlock({ ones: mine.filter((a) => a.stars === 1).length, zeros: mine.filter((a) => a.stars === 0).length, missed }),
        all: statBlock(),
      },
      bySeason: [],
      streaks: { currentTriple: 0, bestTriple: 0 },
    };
  });
}
const players = summaries(dataset);

const input = (over: Partial<RecommendLineupInput> = {}): RecommendLineupInput => ({
  season,
  ourTag: OUR_CLAN,
  dataset,
  players,
  model,
  round: 6,
  eligibleMinTH: 19,
  ...over,
});

const selected = (r: ReturnType<typeof recommendLineup>) => r.candidates.filter((c) => c.selected);
const benched = (r: ReturnType<typeof recommendLineup>) => r.candidates.filter((c) => !c.selected);
const byTag = (r: ReturnType<typeof recommendLineup>, tag: Tag) => r.candidates.find((c) => c.tag === tag)!;

/** New stars per player in this season's stored wars before `round` (the medal count). */
function starsBefore(round: number): Map<Tag, number> {
  const out = new Map<Tag, number>();
  for (const a of dataset.attacks) {
    if (a.isOurs && a.season === season.id && a.round < round) out.set(a.attackerTag, (out.get(a.attackerTag) ?? 0) + a.newStars);
  }
  return out;
}

function row(clanTag: Tag, rank: number, totalStars: number, over: Partial<StandingRow> = {}): StandingRow {
  return {
    clanTag, name: clanTag, rank, warsPlayed: 5, wins: 0, losses: 0, ties: 0, stars: totalStars, bonusStars: 0,
    totalStars, destruction: 0, remainingWars: 2, ...over,
  };
}
/**
 * 8-clan standings (2 promotion and 2 demotion spots): seven other clans with the given totals plus us,
 * ranked by total stars.
 */
function standings(ourStars: number, over: Partial<StandingRow> = {}, others = [260, 245, 230, 215, 200, 185, 170]): Standings {
  const rows = [...others.map((stars, i) => row(`#C${i + 1}`, 0, stars)), row(OUR_CLAN, 0, ourStars, over)]
    .sort((a, b) => b.totalStars - a.totalStars)
    .map((x, i) => ({ ...x, rank: i + 1 }));
  return { season: season.id, roundsCompleted: 5, rows, promotionSpots: 2, demotionSpots: 2, outlook: '' };
}

describe('recommendLineup — modes (real season 2026-12-01, round 6)', () => {
  const strongest = recommendLineup(input({ mode: 'strongest' }));

  it('only considers TH19+ players from our season roster', () => {
    const roster = season.clans.find((c) => c.tag === OUR_CLAN)!.roster;
    const eligible = roster.filter((p) => p.th >= 19);
    expect(strongest.candidates).toHaveLength(eligible.length);
    expect(strongest.candidates.every((c) => c.th >= 19)).toBe(true);
    expect(new Set(strongest.candidates.map((c) => c.tag))).toEqual(new Set(eligible.map((p) => p.tag)));
  });

  it('every candidate carries strength, medal stars and a concise reason', () => {
    const stars = starsBefore(6);
    for (const c of strongest.candidates) {
      expect(c.strength).toBeGreaterThanOrEqual(0);
      expect(c.strength).toBeLessThanOrEqual(1);
      expect(c.starsThisSeason).toBe(stars.get(c.tag) ?? 0);
      expect(c.reason.length).toBeGreaterThan(0);
      expect(c.reason.length).toBeLessThan(120);
      expect(c.inCurrentLineup).toBeUndefined(); // no war stored for round 6
    }
    expect(byTag(strongest, LORD_THANATOS).starsThisSeason).toBe(3);
    // selected candidates come first, strongest first within each group
    const strengths = selected(strongest).map((c) => c.strength!);
    expect(strengths).toEqual([...strengths].sort((a, b) => b - a));
  });

  it('strongest: exactly `size` selected, top hitters in, weakest and unproven out', () => {
    expect(strongest.mode).toBe('strongest');
    expect(strongest.size).toBe(15);
    expect(selected(strongest)).toHaveLength(15);
    const tags = selected(strongest).map((c) => c.tag);
    expect(tags).toContain(LORD_THANATOS);
    expect(tags).toContain(CIRIBASKI);
    expect(tags).not.toContain('#2Q082LLY'); // Paul, the weakest rated hitter
    // candidates with no CWL history are benched when we field the strongest
    expect(benched(strongest).filter((c) => c.confidence === 'low').length).toBeGreaterThan(0);
    expect(selected(strongest).every((c) => c.confidence !== 'low')).toBe(true);
    expect(strongest.candidates.slice(0, 15).every((c) => c.selected)).toBe(true);
    expect(strongest.candidates.filter((c) => c.reason.startsWith('Top-3 hitter'))).toHaveLength(3);
    // no round context unless the caller gives it
    expect(strongest.roundStatus).toBeUndefined();
    expect(strongest.changes).toBeUndefined();
  });

  it('rotation: nobody sits while someone with more wars plays', () => {
    const r = recommendLineup(input({ mode: 'rotation' }));
    expect(r.mode).toBe('rotation');
    expect(selected(r)).toHaveLength(15);
    const maxSelected = Math.max(...selected(r).map((c) => c.warsThisSeason));
    const minBenched = Math.min(...benched(r).map((c) => c.warsThisSeason));
    expect(maxSelected).toBeLessThanOrEqual(minBenched);
  });

  it('rotation counts everyone, so it says who gets the first spots — not "reserves (no rotation priority)"', () => {
    const r = recommendLineup(input({ mode: 'rotation' }));
    const noWar = r.candidates.filter((c) => c.warsThisSeason === 0);
    expect(noWar.length).toBeGreaterThan(0);
    expect(r.why).not.toContain('no rotation priority');
    expect(r.why).toContain(`Rotation counts everyone: ${noWar.length} players with no war yet get the first spots`);
    // Balanced still explains its reserves.
    expect(recommendLineup(input({ mode: 'balanced' })).why).toContain('as reserves (no rotation priority)');
  });

  it('plain words: "rating X% (cautious Y%)" — never "vs top bases", "P(3★)" or "Bench: strength"', () => {
    const pct = (p: number) => `${Math.round(p * 100)}%`;
    for (const mode of ['strongest', 'balanced', 'rotation'] as const) {
      const r = recommendLineup(input({ mode }));
      for (const c of r.candidates) {
        expect(c.reason, c.name).not.toMatch(/vs top bases|P\(3★\)|Bench: strength/);
        if (/^(Top-3 hitter|Strong pick|Bench):/.test(c.reason)) {
          expect(c.reason, c.name).toContain(`rating ${pct(c.xTriple)} (cautious ${pct(c.strength!)})`);
        }
      }
      expect(r.why).not.toMatch(/vs top bases|P\(3★\)/);
    }
    const top3 = strongest.candidates.filter((c) => c.reason.startsWith('Top-3 hitter: rating '));
    expect(top3).toHaveLength(3);
    expect(strongest.candidates.some((c) => /^Bench: rating \d+% \(cautious \d+%\), below the cut/.test(c.reason))).toBe(true);
    expect(strongest.why).toContain(
      'Fielding the strongest 15 of 27 eligible (TH19+) by cautious rating: the low end of each rating’s ~80% range, minus misses and low-star hits.',
    );
  });

  it('balanced: active players behind on wars or short of 8★ (and below fair share) play first, reserves get no priority', () => {
    const r = recommendLineup(input({ mode: 'balanced' }));
    expect(r.mode).toBe('balanced');
    expect(selected(r)).toHaveLength(15);
    // 5 rounds known (>= RESERVE_AFTER_ROUNDS): eligible players without a war this season are reserves
    expect(5).toBeGreaterThanOrEqual(RESERVE_AFTER_ROUNDS);
    const reserves = r.candidates.filter((c) => c.warsThisSeason === 0);
    const active = r.candidates.filter((c) => c.warsThisSeason > 0);
    expect(reserves.length).toBeGreaterThan(0);
    const fairToDate = (5 * 15) / active.length;
    const short = (c: (typeof active)[number]) => c.starsThisSeason! < FULL_MEDAL_STARS;
    const behind = active.filter((c) => fairToDate - c.warsThisSeason >= 1 && short(c));
    const medals = active.filter((c) => !behind.includes(c) && c.warsThisSeason < fairToDate && short(c));
    expect(behind.map((c) => c.tag)).toContain(LORD_THANATOS); // 1 war, 3★
    expect(behind.length + medals.length).toBeLessThan(15);
    expect([...behind, ...medals].every((c) => c.selected)).toBe(true);
    expect(behind.every((c) => c.reason.startsWith('Behind on rotation'))).toBe(true);
    expect(medals.every((c) => c.reason.startsWith('Short of full medals'))).toBe(true);
    // below fair share but already at 8★+: no priority (more wars add no medals for them)
    const full = active.filter((c) => c.warsThisSeason < fairToDate && !short(c));
    expect(full.every((c) => !c.reason.startsWith('Behind') && !c.reason.startsWith('Short'))).toBe(true);
    // reserves don't claim rotation priority; benched reserves say so
    expect(reserves.every((c) => !c.reason.startsWith('Behind') && !c.reason.startsWith('Short'))).toBe(true);
    expect(reserves.filter((c) => !c.selected).every((c) => c.reason.startsWith('Reserve: no war this season'))).toBe(true);
    // the remaining spots go to the strongest: Ciribaski is neither behind nor short of medals but still plays
    expect(byTag(r, CIRIBASKI).selected).toBe(true);
    const n = behind.length + medals.length;
    expect(r.why).toContain(`the other ${15 - n} spots go by strength`);
    expect(r.why).toMatch(/^Balanced: \d+ players? a war behind/);
    expect(r.why).toContain(`${reserves.length} eligible players with no war this season count as reserves`);
  });

  it('counts wars, misses and stars only from earlier rounds', () => {
    const lord = byTag(strongest, LORD_THANATOS);
    const wars = dataset.wars.filter((w) => w.season === season.id && w.ourSide !== null && w.round < 6);
    const played = wars.filter((w) => w.sides[w.ourSide!].lineup.some((m) => m.tag === LORD_THANATOS)).length;
    expect(lord.warsThisSeason).toBe(played);
    const round3 = recommendLineup(input({ mode: 'strongest', round: 3 }));
    expect(round3.candidates.every((c) => c.warsThisSeason <= 2)).toBe(true);
    const stars3 = starsBefore(3);
    expect(round3.candidates.every((c) => c.starsThisSeason === (stars3.get(c.tag) ?? 0))).toBe(true);
  });

  it('round 1: balanced equals strongest (nobody can be behind yet) and nobody is a reserve', () => {
    const a = recommendLineup(input({ mode: 'balanced', round: 1 }));
    const b = recommendLineup(input({ mode: 'strongest', round: 1 }));
    expect(selected(a).map((c) => c.tag).sort()).toEqual(selected(b).map((c) => c.tag).sort());
    expect(a.candidates.every((c) => c.warsThisSeason === 0 && c.starsThisSeason === 0)).toBe(true);
    expect(a.candidates.some((c) => c.reason.startsWith('Reserve'))).toBe(false);
    expect(a.why).toMatch(/^Balanced: nobody is behind on wars and short of full medals/);
  });

  it('respects a custom size and is deterministic', () => {
    const r = recommendLineup(input({ mode: 'strongest', size: 5 }));
    expect(selected(r)).toHaveLength(5);
    expect(recommendLineup(input({ mode: 'strongest', size: 5 }))).toEqual(r);
  });

  it('selects everyone when fewer players are eligible than spots — never fills with lower THs', () => {
    const r = recommendLineup(input({ mode: 'strongest', size: 30 }));
    expect(selected(r)).toHaveLength(r.candidates.length);
    expect(r.candidates.every((c) => c.th >= 19)).toBe(true);
    expect(r.why).toMatch(/^Only \d+ eligible players \(TH19\+\) for 30 spots/);
    const balanced = recommendLineup(input({ mode: 'balanced', size: 30 }));
    expect(selected(balanced).every((c) => c.th >= 19)).toBe(true);
  });

  it('names high-severity flags in the reason so the leader knows whom to brief', () => {
    const flag = (playerTag: Tag, kind: Flag['kind'], severity: Flag['severity']): Flag => ({
      id: `${kind}:${playerTag}`, kind, severity, playerTag, playerName: playerTag, title: 't', detail: 'd',
    });
    const flags = [
      flag(CIRIBASKI, 'chronic_overreach', 'high'),
      flag(CIRIBASKI, 'overreach_fail', 'high'),
      flag(LORD_THANATOS, 'underperforming', 'medium'),
      flag(ASIANFURY, 'missed_attack', 'high'), // misses are already in the reason when they count
    ];
    const r = recommendLineup(input({ mode: 'strongest', flags }));
    expect(byTag(r, CIRIBASKI).reason).toMatch(/; talk to: chronic overreach, failed overreach$/);
    expect(byTag(r, LORD_THANATOS).reason).not.toContain('talk to');
    expect(byTag(r, ASIANFURY).reason).not.toContain('talk to');
    // flags never change who is selected
    expect(selected(r).map((c) => c.tag)).toEqual(selected(strongest).map((c) => c.tag));
  });

  it('penalizes missed attacks and says so', () => {
    const withMiss: Dataset = {
      ...dataset,
      missed: [
        ...dataset.missed,
        { season: season.id, seasonIndex, round: 2, warTag: '#X', clanTag: OUR_CLAN, isOurs: true, playerTag: CIRIBASKI, playerName: 'Ciribaski', th: 19, rank: 9, teamSize: 15 },
      ],
    };
    const r = recommendLineup(input({ mode: 'strongest', dataset: withMiss }));
    const cir = byTag(r, CIRIBASKI);
    expect(cir.missedThisSeason).toBe(1);
    expect(cir.reason).toContain('missed 1 attack this season');
    const order = (rec: typeof r) => rec.candidates.findIndex((c) => c.tag === CIRIBASKI);
    expect(order(r)).toBeGreaterThan(order(strongest));
  });

  it('falls back to this season’s war lineups when the roster is missing', () => {
    const noRoster: Season = { ...season, clans: season.clans.map((c) => (c.tag === OUR_CLAN ? { ...c, roster: [] } : c)) };
    const r = recommendLineup(input({ season: noRoster, mode: 'strongest' }));
    const lineupTags = new Set(
      dataset.wars.filter((w) => w.season === season.id && w.ourSide !== null).flatMap((w) => w.sides[w.ourSide!].lineup.map((m) => m.tag)),
    );
    expect(r.candidates.length).toBe(lineupTags.size);
    expect(r.candidates.every((c) => lineupTags.has(c.tag))).toBe(true);
    expect(selected(r)).toHaveLength(15);
  });
});

describe('recommendLineup — next decision context (round 7 while round 6 is on battle day)', () => {
  it('round 7 with round 6 unknown: counts cover rounds 1–5 and `why` says so', () => {
    const r = recommendLineup(input({ round: 7, mode: 'balanced', roundStatus: 'preparation', unknownRounds: [6] }));
    expect(r.round).toBe(7);
    expect(r.roundStatus).toBe('preparation');
    expect(r.why).toMatch(/^Round 7 is in preparation — the lineup can change until battle day starts\. Balanced: /);
    expect(r.why).toContain("Round 6 lineup isn't known yet (no live data), so war and star counts cover rounds 1–5.");
    // Lord Thanatos (1 war, 3★) and sonhaha (2 wars, 2★) are behind; Asianfury (3 wars, 8★) has full medals
    expect(byTag(r, LORD_THANATOS).reason).toMatch(/^Behind on rotation: 1 of 5 wars, 3★/);
    expect(byTag(r, ASIANFURY).reason).not.toMatch(/^(Behind|Short)/);
    expect(byTag(r, ASIANFURY).starsThisSeason).toBeGreaterThanOrEqual(FULL_MEDAL_STARS);
  });

  it('upcoming rounds are labelled; unknown rounds at or after the target are ignored', () => {
    const r = recommendLineup(input({ round: 6, mode: 'strongest', roundStatus: 'upcoming', unknownRounds: [6, 7] }));
    expect(r.roundStatus).toBe('upcoming');
    expect(r.why).toMatch(/^Round 6 is next\. Fielding the strongest 15/);
    expect(r.why).not.toContain("isn't known yet");
  });

  it('compares against the lineup currently set for a round in preparation', () => {
    // Round 6 in preparation (as live data would show it): round 5's lineup with two members swapped for reserves.
    const r5 = season.wars.find((w) => w.round === 5 && w.sides.some((s) => s.tag === OUR_CLAN))!;
    const ours = r5.sides.findIndex((s) => s.tag === OUR_CLAN);
    const roster = season.clans.find((c) => c.tag === OUR_CLAN)!.roster;
    const r5Tags = new Set(r5.sides[ours]!.members.map((m) => m.tag));
    const reserves = roster.filter((p) => p.th >= 19 && !dataset.wars.some((w) => w.season === season.id && w.ourSide !== null && w.sides[w.ourSide].lineup.some((m) => m.tag === p.tag)));
    expect(reserves.length).toBeGreaterThanOrEqual(2);
    const prepSide = (side: WarSide, i: number): WarSide => ({
      ...side,
      stars: 0,
      destruction: 0,
      attacksUsed: 0,
      members: side.members.map((m, j) => {
        const swap = i === ours && j >= side.members.length - 2 ? reserves[side.members.length - 1 - j]! : undefined;
        return { ...m, ...(swap ? { tag: swap.tag, name: swap.name, th: swap.th } : {}), attacks: [] };
      }),
    });
    const sides: War['sides'] = [prepSide(r5.sides[0], 0), prepSide(r5.sides[1], 1)];
    const prepWar: War = { ...r5, warTag: '#PREP6', round: 6, state: 'preparation', sides };
    const ds = buildDataset(loadSeasons().map((s) => (s.id === season.id ? { ...s, wars: [...s.wars, prepWar] } : s)), OUR_CLAN);
    const setTags = new Set(sides[ours]!.members.map((m) => m.tag));

    const r = recommendLineup(input({ dataset: ds, round: 6, mode: 'strongest', roundStatus: 'preparation' }));
    expect(r.candidates.every((c) => c.inCurrentLineup === setTags.has(c.tag))).toBe(true);
    const picked = new Set(selected(r).map((c) => c.tag));
    expect(new Set(r.changes!.in.map((x) => x.tag))).toEqual(new Set([...picked].filter((t) => !setTags.has(t))));
    expect(new Set(r.changes!.out.map((x) => x.tag))).toEqual(new Set([...setTags].filter((t) => !picked.has(t))));
    expect(r.changes!.in.length).toBe(r.changes!.out.length);
    expect(r.why).toContain('Vs the lineup set now:');
    // Names inside `why` are bidi-isolated; the `changes` name fields stay plain.
    for (const x of [...r.changes!.in, ...r.changes!.out]) {
      expect(r.why).toContain(iso(x.name));
      expect(x.name).not.toMatch(/[\u2066-\u2069]/);
    }
    // the set round-6 lineup isn't a played war: counts still cover rounds 1–5
    expect(r.candidates.every((c) => c.warsThisSeason <= 5)).toBe(true);
    expect([...r5Tags].length).toBe(15);
    // reserves placed in the set lineup are part of the rotation pool again
    const balanced = recommendLineup(input({ dataset: ds, round: 6, mode: 'balanced' }));
    for (const t of setTags) {
      const c = balanced.candidates.find((x) => x.tag === t);
      if (c) expect(c.reason.startsWith('Reserve')).toBe(false);
    }
  });
});

describe('recommendLineup — auto mode and stakes', () => {
  it('defaults to balanced without standings', () => {
    const r = recommendLineup(input());
    expect(r.mode).toBe('balanced');
    expect(r.why).toMatch(/^No standings yet\. Balanced/);
  });

  it('fields the strongest when promotion is in play', () => {
    const r = recommendLineup(input({ standings: standings(233, { promotionChance: 0.4, demotionChance: 0 }) }));
    expect(r.mode).toBe('strongest');
    expect(r.why).toMatch(/^Promotion is in play \(40% chance, rank 3, 2 wars left\)\. Fielding the strongest 15/);
  });

  it('fields the strongest on demotion risk', () => {
    const r = recommendLineup(input({ standings: standings(160, { promotionChance: 0, demotionChance: 0.55 }) }));
    expect(r.mode).toBe('strongest');
    expect(r.why).toMatch(/^Demotion risk \(55% chance, rank 8, 2 wars left\)/);
  });

  it('stays balanced when nothing realistic is at stake (e.g. a single promotion spot out of reach)', () => {
    const r = recommendLineup(input({ standings: standings(222, { promotionChance: 0.02, demotionChance: 0.01 }) }));
    expect(r.mode).toBe('balanced');
    expect(r.why).toMatch(/^Nothing realistic at stake: rank 4 of 8 \(2% promotion \/ 1% demotion chance\), 2 wars left\. Balanced/);
    const oneSpot: Standings = { ...standings(233, { promotionChance: 0.0136, demotionChance: 0.001 }), promotionSpots: 1 };
    const r2 = recommendLineup(input({ standings: oneSpot, round: 7, roundStatus: 'preparation' }));
    expect(r2.mode).toBe('balanced');
    expect(r2.why).toMatch(/^Round 7 is in preparation .* Nothing realistic at stake: rank 3 of 8 \(1% promotion \/ <1% demotion chance\), 2 wars left\. Balanced/);
  });

  it('without chances, uses the star gap to the line (one war ≈ 25★)', () => {
    expect(assessStakes(standings(233), OUR_CLAN)).toEqual({ atStake: true, summary: '12★ behind the promotion line with 2 wars left' });
    expect(assessStakes(standings(247), OUR_CLAN)).toEqual({ atStake: true, summary: 'Holding a promotion spot by only 2★ with 2 wars left' });
    expect(assessStakes(standings(176), OUR_CLAN)).toEqual({ atStake: true, summary: 'In the demotion zone, 9★ from safety with 2 wars left' });
    expect(assessStakes(standings(207), OUR_CLAN)).toEqual({ atStake: true, summary: 'Only 22★ clear of demotion with 2 wars left' });
    const midTable = standings(200, {}, [300, 280, 230, 215, 160, 140, 120]);
    expect(assessStakes(midTable, OUR_CLAN)).toEqual({ atStake: false, summary: 'Nothing realistic at stake: rank 5 of 8, 2 wars left' });
    expect(assessStakes(standings(233, { remainingWars: 0 }), OUR_CLAN)).toEqual({ atStake: false, summary: 'Season decided: rank 3 of 8' });
    expect(assessStakes(standings(233), '#NOTUS').atStake).toBe(false);
  });
});
