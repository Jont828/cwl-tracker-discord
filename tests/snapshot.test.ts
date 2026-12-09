import { describe, expect, it } from 'vitest';
import { buildDataset } from '../src/core/analytics/dataset';
import { fitModel } from '../src/core/model';
import { sidesFor } from '../src/core/normalize';
import { assessStakes } from '../src/core/planner/lineup';
import {
  buildSnapshot,
  inferRoundStatus,
  opponentTHMix,
  PLAYER_DETAIL_DEFENSES,
  pointerRound,
  type BuildSnapshotInput,
  type ClanMeta,
} from '../src/core/snapshot';
import type { ClanMember, WarPointer } from '../src/core/sources/clashking';
import { isolateName as iso } from '../src/core/text';
import type { Attack, Season, Tag, War, WarMember, WarSide } from '../src/core/types';
import { loadSeasons, OUR_CLAN } from './helpers/data';

const NOW = '2026-12-08T22:45:00.000Z';
const CURRENT = '2026-12-01';
const ASYA = '#2CYQGLVQU';
const DUTCH = '#YC820RLP';
const LORD_THANATOS = '#JPYJVQYG';
const ANDREW = '#20LP2LCQQ';
const PAUL = '#2Q082LLY'; // TH18 in his last war, TH19 on the current roster
const RUBICANT = '#PCG0GVV';
const MATTADA = '#29LUL9CJL';
const KETCHUPHOMIE = '#GJLVYPP2V'; // TH18 on the current roster
const ZONA = '#Y0LCY2RG';
const DAY = 86_400_000;

const seasons = loadSeasons();
const stored = seasons.find((s) => s.id === CURRENT)!;
// One model fit shared by every build below (the snapshot output doesn't depend on who fits it).
const dataset = buildDataset(seasons, OUR_CLAN);
const params = fitModel(dataset.attacks, { seasons: dataset.seasons, fittedAt: NOW });

const base = (over: Partial<BuildSnapshotInput> = {}): BuildSnapshotInput => ({
  seasons,
  clanTag: OUR_CLAN,
  clanName: 'Reddit Alpha',
  eligibleMinTH: 19,
  siteUrl: 'https://example.test/cwl/',
  now: NOW,
  modelParams: params,
  ...over,
});

const shift = (iso: string | undefined, days: number) => (iso ? new Date(Date.parse(iso) + days * DAY).toISOString() : undefined);

/** Recompute a side's score from its members' attacks (best stars / destruction per enemy base). */
function withTotals(side: WarSide, teamSize: number): WarSide {
  const best = new Map<Tag, { stars: number; destruction: number }>();
  let used = 0;
  for (const m of side.members) {
    for (const a of m.attacks) {
      used++;
      const b = best.get(a.defenderTag) ?? { stars: 0, destruction: 0 };
      best.set(a.defenderTag, { stars: Math.max(b.stars, a.stars), destruction: Math.max(b.destruction, a.destruction) });
    }
  }
  const stars = [...best.values()].reduce((s, b) => s + b.stars, 0);
  const destruction = [...best.values()].reduce((s, b) => s + b.destruction, 0) / teamSize;
  return { ...side, stars, destruction, attacksUsed: used };
}

/**
 * Live copy of the current season as the official API would return it mid-CWL: the stored history plus
 * round 6 on battle day vs Asya Hunları (our and their round-5 lineups under the scheduled round-6 war tag, our
 * first 10 round-5 attacks re-aimed by rank, their attacks up to that point) and round 7 in preparation vs
 * Dutch Loyality (round-5 lineups, no attacks).
 */
function fabricateLive(): { live: Season; round6: War; round7: War } {
  const r5 = stored.wars.find((w) => w.round === 5 && sidesFor(w, OUR_CLAN))!;
  const asyaDutch = stored.wars.find((w) => w.round === 5 && w.sides.some((s) => s.tag === ASYA) && w.sides.some((s) => s.tag === DUTCH))!;
  const { us, them: zona } = sidesFor(r5, OUR_CLAN)!;
  const asya = asyaDutch.sides.find((s) => s.tag === ASYA)!;
  const dutch = asyaDutch.sides.find((s) => s.tag === DUTCH)!;
  const byRank = (side: WarSide) => new Map(side.members.map((m) => [m.rank, m]));
  const zonaRank = new Map(zona.members.map((m) => [m.tag, m.rank]));
  const asyaByRank = byRank(asya);

  const ourAttacks = us.members.flatMap((m) => m.attacks).sort((a, b) => a.order - b.order).slice(0, 10);
  const cutoff = ourAttacks.at(-1)!.order;
  const keep = new Set(ourAttacks.map((a) => a.order));
  const ours: WarMember[] = us.members.map((m) => ({
    ...m,
    attacks: m.attacks
      .filter((a) => keep.has(a.order))
      .map((a): Attack => ({ ...a, defenderTag: asyaByRank.get(zonaRank.get(a.defenderTag)!)!.tag })),
  }));
  const theirs: WarMember[] = asya.members.map((m) => {
    const z = byRank(zona).get(m.rank);
    return {
      ...m,
      attacks: (z?.attacks ?? []).filter((a) => a.order < cutoff).map((a): Attack => ({ ...a, attackerTag: m.tag })),
    };
  });
  const round6: War = {
    ...r5,
    warTag: stored.rounds[5]!.warTags[0]!,
    round: 6,
    state: 'inWar',
    preparationStartTime: shift(r5.preparationStartTime, 1),
    startTime: shift(r5.startTime, 1),
    endTime: shift(r5.endTime, 1),
    sides: [withTotals({ ...us, members: ours }, 15), withTotals({ ...asya, members: theirs }, 15)],
  };
  const fresh = (side: WarSide): WarSide => ({ ...side, stars: 0, destruction: 0, attacksUsed: 0, members: side.members.map((m) => ({ ...m, attacks: [] })) });
  const round7: War = {
    ...r5,
    warTag: stored.rounds[6]!.warTags[0]!,
    round: 7,
    state: 'preparation',
    preparationStartTime: shift(r5.preparationStartTime, 2),
    startTime: shift(r5.startTime, 2),
    endTime: shift(r5.endTime, 2),
    sides: [fresh(dutch), fresh(us)],
  };
  const live: Season = {
    ...stored,
    id: '2026-12', // the official API's season id; matched to the stored season by its war tags
    state: 'inWar',
    source: 'official',
    fetchedAt: '2026-12-08T22:40:00.000Z',
    wars: [...stored.wars, round6, round7],
  };
  return { live, round6, round7 };
}

describe('buildSnapshot — real history, no live data (2026-12-08, round 6 battle day)', () => {
  const { snapshot, seasonDetails, playerDetails, manifest } = buildSnapshot(base());
  const cur = snapshot.current!;

  it('has the expected top-level shape and stays under the size budget', () => {
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.generatedAt).toBe(NOW);
    expect(snapshot.clan.tag).toBe(OUR_CLAN);
    expect(snapshot.sources).toMatchObject({ clashking: true, officialLive: false });
    expect(snapshot.seasons).toHaveLength(41);
    expect(snapshot.seasons.map((s) => s.index)).toEqual(snapshot.seasons.map((_, i) => i));
    const starts = snapshot.seasons.map((s) => Date.parse(s.startTime!));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(snapshot.seasons.at(-1)!.id).toBe(CURRENT);
    expect(snapshot.flags.length).toBeGreaterThan(0);
    expect(snapshot.strategy.recommendations.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(400 * 1024);
  });

  it('infers round 6 on battle day and round 7 in preparation, with no live wars', () => {
    expect(cur.season).toBe(CURRENT);
    expect(cur.liveRound).toBe(6);
    expect(cur.prepRound).toBe(7);
    expect(cur.liveDataAvailable).toBe(false);
    expect(cur.battleWar).toBeUndefined();
    expect(cur.prepWar).toBeUndefined();
    expect(cur.plan).toBeUndefined();
    expect(cur.nextPlan).toBeUndefined();
    expect(cur.wars.map((w) => w.round)).toEqual([1, 2, 3, 4, 5]);
    expect(cur.remainingOpponents!.map((o) => o.tag).sort()).toEqual([ASYA, DUTCH].sort());
    expect(cur.remainingOpponents!.every((o) => o.round === undefined)).toBe(true);
  });

  it('standings and reviews for the current season', () => {
    const us = cur.standings.rows.find((r) => r.clanTag === OUR_CLAN)!;
    expect(cur.standings.rows).toHaveLength(8);
    expect(us.totalStars).toBe(233);
    expect([us.wins, us.losses, us.remainingWars]).toEqual([3, 2, 2]);
    expect(us.promotionChance).toBeGreaterThanOrEqual(0);
    expect(cur.reviews.map((r) => r.round)).toEqual([1, 2, 3, 4, 5]);
    expect(cur.reviews.every((r) => r.insights.length > 0 && r.attacks.length > 0)).toBe(true);
  });

  it('recommends the round-7 lineup (the next decision) from eligible players only', () => {
    const l = cur.lineup!;
    expect(l.round).toBe(7);
    expect(l.roundStatus).toBe('preparation');
    expect(l.why).toMatch(/^Round 7 is in preparation/);
    expect(l.why).toContain("Round 6 lineup isn't known yet (no live data), so war and star counts cover rounds 1–5.");
    expect(l.mode).toBe(assessStakes(cur.standings, OUR_CLAN).atStake ? 'strongest' : 'balanced');
    if (cur.standings.promotionSpots === 1 && (cur.standings.rows.find((r) => r.clanTag === OUR_CLAN)!.promotionChance ?? 0) < 0.1) {
      expect(l.mode).toBe('balanced');
    }
    expect(l.candidates.filter((c) => c.selected)).toHaveLength(15);
    expect(l.candidates.every((c) => c.th >= 19 && typeof c.strength === 'number' && typeof c.starsThisSeason === 'number')).toBe(true);
    expect(l.candidates.find((c) => c.tag === LORD_THANATOS)).toMatchObject({ warsThisSeason: 1, starsThisSeason: 3 });
  });

  it('orders players: eligible current roster by rating, then the rest of the roster, then former players', () => {
    const group = (p: (typeof snapshot.players)[number]) => (p.inCurrentRoster ? (p.th >= 19 ? 0 : 1) : 2);
    const groups = snapshot.players.map(group);
    expect(groups).toEqual([...groups].sort((a, b) => a - b));
    expect(new Set(groups)).toEqual(new Set([0, 1, 2]));
    for (const g of [0, 1, 2]) {
      const ratings = snapshot.players.filter((p) => group(p) === g).map((p) => p.rating.xTriple);
      expect(ratings).toEqual([...ratings].sort((a, b) => b - a));
    }
    expect(snapshot.players.every((p) => !('bySeason' in p))).toBe(true);
    // roster TH is the latest known TH
    expect(snapshot.players.find((p) => p.tag === PAUL)).toMatchObject({ th: 19, inCurrentRoster: true });
  });

  it('adds starsThisSeason (new stars) for current-season players', () => {
    const stars = new Map<Tag, number>();
    for (const a of dataset.attacks) if (a.isOurs && a.season === CURRENT) stars.set(a.attackerTag, (stars.get(a.attackerTag) ?? 0) + a.newStars);
    const byTag = new Map(snapshot.players.map((p) => [p.tag, p]));
    expect(byTag.get(LORD_THANATOS)!.starsThisSeason).toBe(3);
    expect(byTag.get(ANDREW)!.starsThisSeason).toBe(15);
    for (const p of snapshot.players) {
      if (p.inCurrentRoster) expect(p.starsThisSeason).toBe(stars.get(p.tag) ?? 0);
      else expect(p.starsThisSeason).toBeUndefined();
    }
  });

  it('writes season/player details and a manifest that indexes them', () => {
    expect(seasonDetails.map((d) => d.season.id)).toEqual(snapshot.seasons.map((s) => s.id));
    expect(manifest).toEqual({
      generatedAt: NOW,
      schemaVersion: 1,
      seasons: snapshot.seasons.map((s) => s.id),
      players: snapshot.players.map((p) => p.tag),
    });
    expect(playerDetails.map((d) => d.summary.tag)).toEqual(manifest.players);
    expect(playerDetails.every((d) => d.summary.bySeason.length > 0)).toBe(true);
    const ourWars = seasonDetails.flatMap((d) => d.wars);
    expect(ourWars.length).toBeGreaterThan(250);
    expect(ourWars.every((w) => w.review && w.lineups.ours.length === w.teamSize)).toBe(true);
    const current = seasonDetails.at(-1)!;
    expect(current.wars).toHaveLength(5);
    expect(current.wars[0]!.attacks.some((a) => a.isOurs) && current.wars[0]!.attacks.some((a) => !a.isOurs)).toBe(true);
  });

  it('attaches the league-bonus recommendation for the current season (so far)', () => {
    const b = cur.bonus!;
    expect(b).toMatchObject({ season: CURRENT, base: 4, wins: 3, count: 7, medalsEach: 87, final: false });
    expect(b.candidates[0]!.tag).toBe(ANDREW);
    expect(b.candidates.slice(0, 5).map((c) => c.tag)).toEqual(expect.arrayContaining([ANDREW, RUBICANT, MATTADA]));
    expect(b.candidates.filter((c) => c.recommended)).toHaveLength(7);
    expect(b.candidates.every((c) => !c.recommended || (c.missed === 0 && !c.disqualified))).toBe(true);
    // Names come from the player summaries.
    const names = new Map(snapshot.players.map((p) => [p.tag, p.name]));
    expect(b.candidates.every((c) => c.name === names.get(c.tag))).toBe(true);
  });

  it('player files keep the newest 30 defenses; the summary’s defense stats count all of them', () => {
    expect(PLAYER_DETAIL_DEFENSES).toBe(30);
    const newestFirst = (a: { seasonIndex: number; round: number; order: number }) => -(a.seasonIndex * 1e6 + a.round * 1e3 + a.order);
    let trimmed = 0;
    for (const d of playerDetails) {
      const all = dataset.attacks.filter((a) => a.defenderClan === OUR_CLAN && a.defenderTag === d.summary.tag);
      expect(d.defensesTotal, d.summary.name).toBe(all.length);
      expect(d.defenses, d.summary.name).toHaveLength(Math.min(30, all.length));
      expect(d.defenses.map((a) => a.id)).toEqual([...all].sort((x, y) => newestFirst(x) - newestFirst(y)).slice(0, 30).map((a) => a.id));
      expect(d.summary.windows.all.defense.defended, d.summary.name).toBe(all.length);
      if (all.length > 30) trimmed++;
    }
    expect(trimmed).toBeGreaterThan(10);
  });

  it('wraps names inside generated sentences in bidi isolates; the name fields stay plain', () => {
    const marks = /[\u2066-\u2069]/;
    // The RTL clan at the demotion line can't pull "7th" and ", demotion zone)" into its own direction.
    expect(cur.standings.outlook.startsWith(`${iso('Reddit Alpha')} is 4th of 8`)).toBe(true);
    expect(cur.standings.outlook).toContain(`(${iso('عاشق بلا حبيب')}, demotion zone)`);
    const r5 = cur.reviews.find((r) => r.round === 5)!;
    expect(r5.insights.some((s) => s.includes(`${iso('Asianfury')} (#14) → #6`))).toBe(true);
    expect(snapshot.strategy.recommendations.some((r) => r.includes(iso('Lord Thanatos')))).toBe(true);
    const names = [
      ...snapshot.players.map((p) => p.name),
      ...snapshot.flags.map((f) => f.playerName),
      ...cur.standings.rows.map((r) => r.name),
      ...cur.remainingOpponents!.map((o) => o.name),
      ...cur.reviews.flatMap((r) => r.attacks.map((a) => a.attackerName)),
      ...cur.lineup!.candidates.map((c) => c.name),
      ...cur.bonus!.candidates.map((c) => c.name),
    ];
    expect(names.filter((n) => marks.test(n))).toEqual([]);
  });

  it('leaves clan membership unknown without clan meta', () => {
    expect(snapshot.players.every((p) => p.inClan === undefined)).toBe(true);
    expect(cur.bonus!.candidates.some((c) => c.disqualified === 'no longer in the clan')).toBe(false);
  });

  it('is deterministic', () => {
    expect(JSON.stringify(buildSnapshot(base()).snapshot)).toBe(JSON.stringify(snapshot));
  });
});

/** ClashKing's current-war pointer as seen on 2026-12-08 (round 7 vs Dutch Loyality in preparation). */
const POINTER_R7: WarPointer = {
  clan: { tag: OUR_CLAN },
  opponent: { tag: DUTCH },
  warTag: stored.rounds[6]!.warTags[0]!,
  type: 'cwl',
  preparationStartTime: '2026-12-08T01:15:45.000Z',
  endTime: '2026-12-10T01:51:11.790Z',
};

/** The current roster as the member list, minus Andrew (left), with ketchuphomie on TH19 and a former player back in. */
function clanMeta(over: Partial<ClanMeta> = {}): { meta: ClanMeta; formerInClan: Tag } {
  const roster = stored.clans.find((c) => c.tag === OUR_CLAN)!.roster;
  const formerInClan = buildSnapshot(base({ reviewSeasons: 1 })).snapshot.players.find((p) => !p.inCurrentRoster)!.tag;
  const members: ClanMember[] = [
    ...roster.filter((m) => m.tag !== ANDREW).map((m) => ({ tag: m.tag, name: m.name, th: m.tag === KETCHUPHOMIE ? 19 : m.th })),
    { tag: formerInClan, name: 'Back Again', th: 19 },
  ];
  return { meta: { fetchedAt: '2026-12-08T23:28:00.000Z', members, warPointer: POINTER_R7, ...over }, formerInClan };
}

describe('buildSnapshot — clan meta (member list + current-war pointer)', () => {
  const { meta, formerInClan } = clanMeta();
  const memberTags = new Set(meta.members!.map((m) => m.tag));
  const { snapshot } = buildSnapshot(base({ meta }));
  const cur = snapshot.current!;
  const byTag = new Map(snapshot.players.map((p) => [p.tag, p]));

  it('labels the remaining opponents: the pointer names round 7, elimination round 6', () => {
    expect(cur.liveDataAvailable).toBe(false);
    expect(cur.remainingOpponents).toEqual([
      expect.objectContaining({ tag: ASYA, name: 'Asya Hunları', round: 6 }),
      expect.objectContaining({ tag: DUTCH, name: 'Dutch Loyality', round: 7 }),
    ]);
  });

  it('gives each remaining opponent its TH mix: the lineup of their latest stored war, else their roster', () => {
    // Their round-5 wars (vs each other): Asya fielded 12 TH19 + 3 TH18, Dutch 15 TH19.
    expect(cur.remainingOpponents!.map((o) => [o.name, o.thCounts, o.thCountsFrom])).toEqual([
      ['Asya Hunları', { 18: 3, 19: 12 }, 'war'],
      ['Dutch Loyality', { 19: 15 }, 'war'],
    ]);
    // No stored war of theirs (e.g. round 1 not stored yet): everyone on their season roster — more than 15.
    const noWars = { ...stored, wars: stored.wars.filter((w) => !w.sides.some((x) => x.tag === DUTCH)) };
    expect(opponentTHMix(noWars, DUTCH)).toEqual({ thCounts: { 17: 3, 18: 4, 19: 27 }, thCountsFrom: 'roster' });
    expect(opponentTHMix({ ...noWars, clans: noWars.clans.map((c) => (c.tag === DUTCH ? { ...c, roster: [] } : c)) }, DUTCH)).toEqual({});
  });

  it('sets inClan from the member list and takes a higher member-list TH', () => {
    expect(snapshot.players.every((p) => p.inClan === memberTags.has(p.tag))).toBe(true);
    expect(byTag.get(ANDREW)).toMatchObject({ inClan: false, inCurrentRoster: true });
    expect(byTag.get(formerInClan)).toMatchObject({ inClan: true, inCurrentRoster: false });
    expect(byTag.get(KETCHUPHOMIE)).toMatchObject({ th: 19, inClan: true });
    expect(byTag.get(KETCHUPHOMIE)!.rating.th).toBe(19);
  });

  it('orders players: eligible roster in the clan, rest of that roster, members off the roster, then former players', () => {
    const group = (p: (typeof snapshot.players)[number]) =>
      p.inCurrentRoster && p.inClan !== false ? (p.th >= 19 ? 0 : 1) : p.inClan ? 2 : 3;
    const groups = snapshot.players.map(group);
    expect(groups).toEqual([...groups].sort((a, b) => a - b));
    expect(new Set(groups)).toEqual(new Set([0, 1, 2, 3]));
    expect(group(byTag.get(ANDREW)!)).toBe(3);
    expect(group(byTag.get(KETCHUPHOMIE)!)).toBe(0);
  });

  it('keeps players who left the clan out of the lineup pool', () => {
    const tags = cur.lineup!.candidates.map((c) => c.tag);
    expect(tags).not.toContain(ANDREW);
    expect(tags).toContain(KETCHUPHOMIE);
    expect(cur.lineup!.candidates.filter((c) => c.selected)).toHaveLength(15);
  });

  it('stops naming players who left the clan in recommendations (target tiers, shoutouts), keeping their past flags', () => {
    const plain = buildSnapshot(base()).snapshot;
    expect(plain.strategy.targetGuidance!.some((g) => g.tag === ANDREW)).toBe(true);
    expect(snapshot.strategy.targetGuidance!.some((g) => g.tag === ANDREW)).toBe(false);
    expect(plain.flags.some((f) => f.playerTag === ANDREW && f.kind === 'shoutout')).toBe(true);
    expect(snapshot.flags.some((f) => f.playerTag === ANDREW && f.kind === 'shoutout')).toBe(false);
    const facts = (s: typeof snapshot) => s.flags.filter((f) => f.playerTag === ANDREW && f.kind !== 'shoutout').map((f) => f.id);
    expect(facts(snapshot)).toEqual(facts(plain));
  });

  it('disqualifies players who left the clan from the bonus', () => {
    const andrew = cur.bonus!.candidates.find((c) => c.tag === ANDREW)!;
    expect(andrew).toMatchObject({ recommended: false, disqualified: 'no longer in the clan' });
    expect(cur.bonus!.candidates.filter((c) => c.recommended)).toHaveLength(7);
  });

  it('accepts the pointer either way round, and ignores one outside the season schedule', () => {
    const flipped = buildSnapshot(base({ reviewSeasons: 1, meta: { fetchedAt: meta.fetchedAt, warPointer: { ...POINTER_R7, clan: { tag: DUTCH }, opponent: { tag: OUR_CLAN } } } }));
    expect(flipped.snapshot.current!.remainingOpponents!.map((o) => [o.tag, o.round])).toEqual([
      [ASYA, 6],
      [DUTCH, 7],
    ]);
    const regular = buildSnapshot(base({ reviewSeasons: 1, meta: { fetchedAt: meta.fetchedAt, warPointer: { ...POINTER_R7, warTag: '#2PPQLRYVG', type: 'random' } } }));
    expect(regular.snapshot.current!.remainingOpponents!.every((o) => o.round === undefined)).toBe(true);
    const noTag = buildSnapshot(base({ reviewSeasons: 1, meta: { fetchedAt: meta.fetchedAt, warPointer: { clan: { tag: OUR_CLAN }, opponent: { tag: DUTCH } } } }));
    expect(noTag.snapshot.current!.remainingOpponents!.every((o) => o.round === undefined)).toBe(true);
  });

  it('drops an opponent whose round is already over but not stored yet', () => {
    // 2026-12-09 03:00: round 6 has ended (ClashKing hasn't stored it), round 7 is on battle day.
    const later = buildSnapshot(base({ reviewSeasons: 1, now: '2026-12-09T03:00:00.000Z', meta: { fetchedAt: meta.fetchedAt, warPointer: POINTER_R7 } }));
    const c = later.snapshot.current!;
    expect([c.liveRound, c.prepRound]).toEqual([7, undefined]);
    expect(c.remainingOpponents).toEqual([expect.objectContaining({ tag: DUTCH, round: 7 })]);
    // Without the pointer the order is unknown, so both stay listed.
    const blind = buildSnapshot(base({ reviewSeasons: 1, now: '2026-12-09T03:00:00.000Z' })).snapshot.current!;
    expect(blind.remainingOpponents!.map((o) => [o.tag, o.round])).toEqual([
      [ASYA, undefined],
      [DUTCH, undefined],
    ]);
  });

  it('live wars win over a contradicting pointer', () => {
    const { live } = fabricateLive();
    const wrong = { fetchedAt: meta.fetchedAt, warPointer: { ...POINTER_R7, opponent: { tag: ASYA } } };
    const c = buildSnapshot(base({ reviewSeasons: 1, live, meta: wrong })).snapshot.current!;
    expect(c.remainingOpponents!.map((o) => [o.tag, o.round])).toEqual([
      [ASYA, 6],
      [DUTCH, 7],
    ]);
  });

  it('an empty member list counts as unknown', () => {
    const { snapshot: s } = buildSnapshot(base({ reviewSeasons: 1, meta: { fetchedAt: meta.fetchedAt, members: [] } }));
    expect(s.players.every((p) => p.inClan === undefined)).toBe(true);
  });
});

describe('pointerRound', () => {
  it('maps the pointer to our round and opponent', () => {
    expect(pointerRound(stored, OUR_CLAN, POINTER_R7)).toEqual({ round: 7, opponent: DUTCH });
    expect(pointerRound(stored, OUR_CLAN, undefined)).toBeUndefined();
  });

  it('rejects pointers that contradict a stored war or do not involve us', () => {
    const r5 = stored.wars.find((w) => w.round === 5 && sidesFor(w, OUR_CLAN))!;
    expect(pointerRound(stored, OUR_CLAN, { ...POINTER_R7, warTag: r5.warTag })).toBeUndefined(); // round 5 was vs ZONA
    expect(pointerRound(stored, OUR_CLAN, { ...POINTER_R7, warTag: r5.warTag, opponent: { tag: ZONA } })).toEqual({ round: 5, opponent: ZONA });
    expect(pointerRound(stored, OUR_CLAN, { ...POINTER_R7, clan: { tag: ASYA } })).toBeUndefined();
    expect(pointerRound(stored, OUR_CLAN, { ...POINTER_R7, opponent: { tag: '#2PPQLRYVG' } })).toBeUndefined(); // not in the group
    // A placeholder war tag must not match an unscheduled round ("#0").
    const unscheduled = { ...stored, rounds: stored.rounds.map((r, i) => (i === 6 ? { warTags: r.warTags.map(() => '#0') } : r)) };
    expect(pointerRound(unscheduled, OUR_CLAN, { ...POINTER_R7, warTag: '#0' })).toBeUndefined();
  });
});

describe('buildSnapshot — with live data (round 6 battle day, round 7 preparation)', () => {
  const { live, round6, round7 } = fabricateLive();
  const { snapshot } = buildSnapshot(base({ live }));
  const cur = snapshot.current!;

  it('merges the live copy into the stored season', () => {
    expect(snapshot.sources).toEqual({ clashking: true, officialLive: true, liveFetchedAt: '2026-12-08T22:40:00.000Z' });
    expect(snapshot.seasons).toHaveLength(41);
    expect(cur.season).toBe(CURRENT);
    expect(cur.liveDataAvailable).toBe(true);
    expect(cur.liveRound).toBe(6);
    expect(cur.prepRound).toBe(7);
    expect(cur.wars.map((w) => w.round)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('populates the battle-day war, the prep war and both plans', () => {
    expect(cur.battleWar).toMatchObject({ warTag: round6.warTag, round: 6, result: 'inProgress', ourAttacksUsed: 10 });
    expect(cur.battleWar!.opponent.tag).toBe(ASYA);
    expect(cur.prepWar).toMatchObject({ warTag: round7.warTag, round: 7, result: 'preparation' });
    expect(cur.prepWar!.opponent.tag).toBe(DUTCH);
    expect(cur.plan).toMatchObject({ warTag: round6.warTag, state: 'inWar', attacksLeft: 5, generatedAt: NOW });
    expect(cur.plan!.rows.length).toBeGreaterThanOrEqual(1);
    expect(cur.plan!.rows.every((r) => r.attackerTH === 19)).toBe(true);
    expect(cur.nextPlan).toMatchObject({ warTag: round7.warTag, state: 'preparation' });
    expect(cur.nextPlan!.rows).toHaveLength(15);
    expect(cur.remainingOpponents).toEqual([
      expect.objectContaining({ tag: ASYA, round: 6 }),
      expect.objectContaining({ tag: DUTCH, round: 7 }),
    ]);
    // The TH mix comes from the lineups we face: our live round-6 and round-7 wars.
    const mix = (side: WarSide) => side.members.reduce<Record<number, number>>((m, x) => ({ ...m, [x.th]: (m[x.th] ?? 0) + 1 }), {});
    expect(cur.remainingOpponents!.map((o) => [o.thCounts, o.thCountsFrom])).toEqual([
      [mix(sidesFor(round6, OUR_CLAN)!.them), 'war'],
      [mix(sidesFor(round7, OUR_CLAN)!.them), 'war'],
    ]);
  });

  it('reviews the in-progress war and shows its live score in the standings', () => {
    expect(cur.reviews.map((r) => r.round)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(cur.reviews.at(-1)).toMatchObject({ warTag: round6.warTag, result: 'inProgress' });
    expect(cur.reviews.at(-1)!.attacks).toHaveLength(10);
    const us = cur.standings.rows.find((r) => r.clanTag === OUR_CLAN)!;
    expect(us.live).toMatchObject({ warTag: round6.warTag, stars: cur.battleWar!.ourStars });
  });

  it('targets the round-7 lineup, counting round 6 and comparing against the lineup set now', () => {
    const l = cur.lineup!;
    expect(l.round).toBe(7);
    expect(l.roundStatus).toBe('preparation');
    expect(l.why).not.toContain("isn't known yet");
    const lord = l.candidates.find((c) => c.tag === LORD_THANATOS)!;
    expect(lord.warsThisSeason).toBe(2); // rounds 5 and 6
    const setTags = new Set(sidesFor(round7, OUR_CLAN)!.us.members.map((m) => m.tag));
    expect(l.candidates.every((c) => c.inCurrentLineup === setTags.has(c.tag))).toBe(true);
    const picked = l.candidates.filter((c) => c.selected).map((c) => c.tag);
    expect(l.changes!.in.map((x) => x.tag).sort()).toEqual(picked.filter((t) => !setTags.has(t)).sort());
  });

  it('stays under the size budget with plans and the live review', () => {
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThan(400 * 1024);
  });
});

describe('buildSnapshot — edge cases', () => {
  it('between CWLs: the latest ended season shows final standings and nothing to plan', () => {
    const history = seasons.filter((s) => s.id !== CURRENT);
    const ds = buildDataset(history, OUR_CLAN);
    const p = fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: '2026-11-20T00:00:00.000Z' });
    const { snapshot } = buildSnapshot(base({ seasons: history, now: '2026-11-20T00:00:00.000Z', modelParams: p }));
    const cur = snapshot.current!;
    expect(cur.season).toBe('2026-11-02');
    expect(cur.state).toBe('ended');
    expect(cur.standings.rows.find((r) => r.clanTag === OUR_CLAN)!.rank).toBe(7);
    expect(cur.standings.rows.every((r) => r.remainingWars === 0 && r.warsPlayed === 7)).toBe(true);
    expect(cur.wars).toHaveLength(7);
    expect(cur.reviews).toHaveLength(7);
    expect(cur.lineup).toBeUndefined();
    expect(cur.plan).toBeUndefined();
    expect(cur.nextPlan).toBeUndefined();
    expect(cur.liveRound).toBeUndefined();
    expect(cur.prepRound).toBeUndefined();
    expect(cur.liveDataAvailable).toBe(false);
    expect(cur.remainingOpponents).toEqual([]);
    expect(cur.bonus).toMatchObject({ season: '2026-11-02', final: true, base: 4, wins: 2, count: 6, medalsEach: 90 });
  });

  it('an ended season with wars missing is not final: standings and bonus say "data incomplete"', () => {
    // 2026-11-02 as stored right after it ended, before ClashKing had round 7: the schedule lists it, the wars are missing.
    const history = seasons
      .filter((s) => s.id !== CURRENT)
      .map((s) => (s.id === '2026-11-02' ? { ...s, wars: s.wars.filter((w) => w.round < 7) } : s));
    const ds = buildDataset(history, OUR_CLAN);
    const p = fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: '2026-11-20T00:00:00.000Z' });
    const { snapshot } = buildSnapshot(base({ seasons: history, now: '2026-11-20T00:00:00.000Z', modelParams: p, reviewSeasons: 1 }));
    const cur = snapshot.current!;
    expect(cur.state).toBe('ended');
    expect(cur.standings).toMatchObject({ partial: true, warsStored: 24, warsExpected: 28 });
    expect(cur.standings.outlook).toContain('data incomplete (24 of 28 group wars stored, 1 of ours missing)');
    expect(cur.standings.rows.every((r) => r.promotionChance === undefined)).toBe(true);
    expect(cur.bonus).toMatchObject({ season: '2026-11-02', final: false, partial: true });
    expect(cur.bonus!.note).toMatch(/^Data incomplete: the season has ended, but 4 group wars \(1 of ours\) aren't stored yet — /);
    expect(snapshot.seasons.at(-1)).toMatchObject({ id: '2026-11-02', partial: true });
  });

  it('no stored seasons: an empty but valid snapshot', () => {
    const { snapshot, seasonDetails, playerDetails, manifest } = buildSnapshot(base({ seasons: [], modelParams: undefined }));
    expect(snapshot.seasons).toEqual([]);
    expect(snapshot.current).toBeUndefined();
    expect(snapshot.players).toEqual([]);
    expect(snapshot.flags).toEqual([]);
    expect(snapshot.model.kind).toBeTruthy();
    expect(seasonDetails).toEqual([]);
    expect(playerDetails).toEqual([]);
    expect(manifest).toEqual({ generatedAt: NOW, schemaVersion: 1, seasons: [], players: [] });
  });
});

describe('inferRoundStatus', () => {
  /** The stored current season with only rounds 1..`scheduled` scheduled and our/their wars up to `storedThrough`. */
  const trimmed = (scheduled: number, storedThrough: number, over: Partial<Season> = {}): Season => ({
    ...stored,
    rounds: stored.rounds.map((r, i) => (i < scheduled ? r : { warTags: r.warTags.map(() => '#0') })),
    wars: stored.wars.filter((w) => w.round <= storedThrough),
    ...over,
  });

  it('mid-CWL without live data: latest scheduled round in preparation, the one before on battle day', () => {
    expect(inferRoundStatus(stored, OUR_CLAN, NOW)).toMatchObject({
      liveRound: 6,
      prepRound: 7,
      lineupRound: 7,
      lineupRoundStatus: 'preparation',
      pendingRounds: [],
      actual: [1, 2, 3, 4, 5],
    });
    expect(inferRoundStatus(trimmed(3, 1), OUR_CLAN, NOW)).toMatchObject({ liveRound: 2, prepRound: 3, lineupRound: 3 });
  });

  it('all rounds scheduled: the clock decides whether round 7 has reached battle day', () => {
    // Round 5 ended 2026-12-08T01:10; round 6 should end ~2026-12-09T01:10, round 7 ~2026-12-10T01:10.
    const after6 = inferRoundStatus(stored, OUR_CLAN, '2026-12-09T03:00:00.000Z');
    expect(after6).toMatchObject({ liveRound: 7, pendingRounds: [6] });
    expect(after6.prepRound).toBeUndefined();
    expect(after6.lineupRound).toBeUndefined();
    const after7 = inferRoundStatus(stored, OUR_CLAN, '2026-12-10T05:00:00.000Z');
    expect(after7).toMatchObject({ pendingRounds: [6, 7] });
    expect(after7.liveRound).toBeUndefined();
    expect(after7.lineupRound).toBeUndefined();
  });

  it('uses the other group wars of a round as evidence', () => {
    const otherRound6 = { ...stored.wars.find((w) => w.round === 5 && !sidesFor(w, OUR_CLAN))!, warTag: '#OTHER6', round: 6 };
    const s = { ...stored, wars: [...stored.wars, otherRound6] };
    expect(inferRoundStatus(s, OUR_CLAN, NOW)).toMatchObject({ liveRound: 7, pendingRounds: [6] });
  });

  it('a stale schedule (previous round already over) puts the latest round on battle day', () => {
    expect(inferRoundStatus(trimmed(3, 2), OUR_CLAN, '2026-12-05T00:00:00.000Z')).toMatchObject({
      liveRound: 3,
      lineupRound: 4,
      lineupRoundStatus: 'upcoming',
    });
  });

  it('start of CWL, sign-up and ended seasons', () => {
    const day1 = inferRoundStatus(trimmed(1, 0), OUR_CLAN, '2026-12-02T00:00:00.000Z');
    expect(day1).toMatchObject({ prepRound: 1, lineupRound: 1, lineupRoundStatus: 'preparation' });
    expect(day1.liveRound).toBeUndefined();
    const signup = inferRoundStatus(trimmed(0, 0, { state: 'preparation' }), OUR_CLAN, '2026-12-01T00:00:00.000Z');
    expect(signup).toMatchObject({ lineupRound: 1, lineupRoundStatus: 'upcoming' });
    const ended = inferRoundStatus(seasons.find((s) => s.id === '2026-11-02')!, OUR_CLAN, NOW);
    expect(ended).toMatchObject({ pendingRounds: [] });
    expect(ended.liveRound ?? ended.prepRound ?? ended.lineupRound).toBeUndefined();
  });
});
