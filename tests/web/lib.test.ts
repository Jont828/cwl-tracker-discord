/** Unit tests for the dashboard's pure helpers (no DOM, no network). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RULE_CONSTANTS } from '../../src/core/analytics/thresholds';
import type { BonusRecommendation, Flag, PlanRow, SeasonSummary, Snapshot, SnapshotPlayer, StatBlock, WarSummary } from '../../src/core/analytics/types';
import { boundaryKey, routeKey } from '../../src/web/src/App';
import { edgeSafeLabel, labelIndices, niceScale, stepIndex, tooltipLeft } from '../../src/web/src/components/charts/scale';
import { bonusView, gapToCutoff, missesDisqualify, missRuleNeedsStating } from '../../src/web/src/lib/bonus';
import {
  compareFlags,
  flagExplanations,
  flagWindowSeasons,
  FLAG_KINDS,
  FLAG_LABEL,
  groupByPlayer,
  groupBySeverity,
  seasonsWindowLabel,
  SEVERITY_LABEL,
  SEVERITY_MEANING,
} from '../../src/web/src/lib/flags';
import { chance, dayTime, duration, fileSafe, fixed, initials, ordinal, orList, pct, points, relTime, signed, starGlyphs } from '../../src/web/src/lib/format';
import { buildRows, hideFormerByDefault, isSortKey, sortRows, sortValue } from '../../src/web/src/lib/leaderboard';
import { liveView, parseTHCounts, roundsText, scheduleView, thMixText } from '../../src/web/src/lib/live';
import { hardestLabel, hasBaseDifficulty, planNotes, planWaves, releaseState, remindAt, reservations, rowNote, WAVES } from '../../src/web/src/lib/plan';
import { PATHS } from '../../src/web/src/lib/data';
import { hrefs, navigate, parseRoute } from '../../src/web/src/lib/route';
import { buildSeasonLabels, defaultSeasonId, incompleteText, leagueMoves, missingRounds, newestFirst, seasonRounds } from '../../src/web/src/lib/seasons';
import { battleDayLine, defaultWar } from '../../src/web/src/lib/wars';
import { repoUrlFromSite } from '../../src/web/src/pages/About';

const block = (over: Partial<StatBlock> = {}): StatBlock => ({
  wars: 1,
  attacks: 1,
  missed: 0,
  stars: 3,
  newStars: 3,
  triples: 1,
  twos: 0,
  ones: 0,
  zeros: 0,
  avgStars: 3,
  avgDestruction: 100,
  tripleRate: 1,
  lowRate: 0,
  expectedStars: 2.5,
  expectedTriples: 0.6,
  starsOverExpected: 0.5,
  triplesOverExpected: 0.4,
  avgReach: 0,
  avgThDiff: 0,
  hitsUp: 0,
  hitsUpTriples: 0,
  hitsDown: 0,
  hitsDownTriples: 0,
  avgOrderPct: 0.5,
  cleanups: 0,
  zeroValueHits: 0,
  defense: { defended: 1, starsAllowed: 2, triplesAllowed: 0, avgStarsAllowed: 2, tripleAllowedRate: 0 },
  ...over,
});

const player = (tag: string, name: string, x: number, th: number, roster: boolean, cur?: StatBlock): SnapshotPlayer => ({
  tag,
  name,
  th,
  inCurrentRoster: roster,
  firstSeason: '2025-01',
  lastSeason: '2026-12-01',
  seasonsPlayed: 3,
  rating: { tag, th, skill: 0, skillSd: 0.3, xTriple: x, xTripleTop: x - 0.02, xTripleLow: x - 0.06, xTripleHigh: x + 0.05, nEff: 30, n: 40, confidence: 'high' },
  windows: { current: cur, recent: block(), all: block() },
  streaks: { currentTriple: 0, bestTriple: 3 },
});

describe('routes', () => {
  it('parses every page', () => {
    expect(parseRoute('')).toEqual({ page: 'dashboard' });
    expect(parseRoute('#/')).toEqual({ page: 'dashboard' });
    expect(parseRoute('#/player/JPYJVQYG')).toEqual({ page: 'player', tag: 'JPYJVQYG' });
    expect(parseRoute('#/players/%23JPYJVQYG')).toEqual({ page: 'player', tag: '#JPYJVQYG' });
    expect(parseRoute('#/wars/2026-12-01/5')).toEqual({ page: 'wars', season: '2026-12-01', round: 5 });
    expect(parseRoute('#/wars')).toEqual({ page: 'wars', season: undefined, round: undefined });
    expect(parseRoute('#/strategy').page).toBe('strategy');
    expect(parseRoute('#/about').page).toBe('about');
    expect(parseRoute('#/bonus')).toEqual({ page: 'bonus' });
    expect(parseRoute('#/medals')).toEqual({ page: 'bonus' });
    expect(parseRoute('#/whatever')).toEqual({ page: 'notFound', path: '/whatever' });
    const lb = parseRoute('#/leaderboard?scope=all&sort=xTop');
    expect(lb.page === 'leaderboard' && lb.query.get('scope')).toBe('all');
    const fl = parseRoute('#/flags?severity=high,low');
    expect(fl.page === 'flags' && fl.query.get('severity')).toBe('high,low');
  });

  it('keeps one Wars mount across seasons and rounds; other pages remount per page (player: per tag)', () => {
    // A new key remounts the page and sends it to the top: picking a round or a season must not (WEB-1, WEB-4).
    const wars = ['#/wars', '#/wars/2026-12-01', '#/wars/2026-12-01/3', '#/wars/2026-11-02', '#/war/2026-11-02/7'].map(parseRoute);
    expect(new Set(wars.map(routeKey))).toEqual(new Set(['wars']));
    // …while an error boundary still gets a fresh chance on every war shown.
    expect(new Set(wars.map(boundaryKey)).size).toBe(wars.length);
    expect(routeKey(parseRoute('#/player/AAA'))).not.toBe(routeKey(parseRoute('#/player/BBB')));
    expect(routeKey(parseRoute('#/leaderboard?scope=all'))).toBe(routeKey(parseRoute('#/leaderboard')));
    expect(routeKey(parseRoute('#/'))).not.toBe(routeKey(parseRoute('#/wars/2026-12-01/5')));
  });

  it('navigates with a history entry, or replaces it for view pickers and still tells the router', () => {
    const calls: string[] = [];
    const win = {
      location: { hash: '#/wars/2026-12-01' },
      history: {
        state: null,
        replaceState: (_state: unknown, _title: string, url: string) => {
          calls.push(`replace ${url}`);
          win.location.hash = url;
        },
      },
      dispatchEvent: (e: Event) => {
        calls.push(`event ${e.type}`);
        return true;
      },
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('HashChangeEvent', class extends Event {});
    navigate('#/wars/2026-11-02', { replace: true });
    expect(calls).toEqual(['replace #/wars/2026-11-02', 'event hashchange']);
    navigate('#/wars/2026-11-02', { replace: true }); // already there: nothing
    expect(calls).toHaveLength(2);
    navigate('#/wars/2026-11-02/3');
    expect(win.location.hash).toBe('#/wars/2026-11-02/3');
    expect(calls).toHaveLength(2);
  });

  it('builds links the bot and the pages share', () => {
    expect(hrefs.player('#JPYJVQYG')).toBe('#/player/JPYJVQYG');
    expect(hrefs.wars('2026-12-01', 3)).toBe('#/wars/2026-12-01/3');
    expect(hrefs.wars()).toBe('#/wars');
    expect(hrefs.bonus()).toBe('#/bonus');
    expect(PATHS.player('#JPYJVQYG')).toBe('data/players/JPYJVQYG.json');
    expect(PATHS.season('2026-06-16')).toBe('data/seasons/2026-06-16.json');
    expect(PATHS.season('odd id/x')).toBe('data/seasons/odd_id_x.json');
    expect(fileSafe('a.b c')).toBe('a_b_c');
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('season labels', () => {
  const s = (id: string, index: number, startTime?: string, leagueId = 48000016): SeasonSummary => ({
    id,
    index,
    startTime,
    state: 'ended',
    league: { id: leagueId, name: `League ${leagueId}` },
    warSize: 15,
    wins: 0,
    losses: 0,
    ties: 0,
    warsStored: 0,
    ourWarsStored: 0,
    ourAttacks: 0,
    ourTripleRate: 0,
    ourMissed: 0,
  });
  const seasons = [
    s('2026-05', 0, '2026-05-02T03:34:00.000Z', 48000016),
    s('2026-06', 1, '2026-06-01T23:55:53.000Z', 48000016),
    s('2026-06-16', 2, '2026-06-16T22:43:06.000Z', 48000016),
    s('2026-07-01', 3, '2026-07-01T22:10:50.000Z', 48000017),
    s('2026-12-01', 4, '2026-12-01T23:23:23.000Z', 48000016),
  ];

  it('labels by month and disambiguates two seasons in one month', () => {
    const labels = buildSeasonLabels(seasons);
    expect(labels.get('2026-05')!.long).toBe('May 2026');
    expect(labels.get('2026-06')!.long).toBe('1 Jun 2026');
    expect(labels.get('2026-06-16')!.long).toBe('16 Jun 2026');
    expect(labels.get('2026-12-01')!.short).toBe('Dec ’26');
    expect(labels.get('2026-12-01')!.withLeague).toBe('Dec 2026 · League 48000016');
  });

  it('defaults the Wars page to the current season, else the newest by index', () => {
    expect(defaultSeasonId({ current: { season: '2026-06' }, seasons })).toBe('2026-06');
    expect(defaultSeasonId({ seasons })).toBe('2026-12-01');
    expect(defaultSeasonId({ seasons: [] })).toBeUndefined();
  });

  it('words the caveat for an ended season with wars missing, and counts its rounds', () => {
    expect(incompleteText({ partial: true, warsStored: 21, warsExpected: 28 })).toBe('Data incomplete: 21 of 28 group wars stored');
    expect(incompleteText({ partial: true, warsStored: 28, warsExpected: 28 })).toBe('Data incomplete: some group wars are missing');
    expect(incompleteText({ partial: true })).toBe('Data incomplete: some group wars are missing');
    // Complete, still running (partial is only set for ended seasons) or an older snapshot: no caveat.
    for (const c of [{ warsStored: 20, warsExpected: 28 }, { partial: false, warsStored: 21, warsExpected: 28 }, {}, undefined]) expect(incompleteText(c)).toBeUndefined();

    const rows = (n: number) => Array.from({ length: n }, () => ({}));
    expect(seasonRounds({ rows: rows(8), warsExpected: 28 })).toBe(7);
    expect(seasonRounds({ rows: rows(6), warsExpected: 15 })).toBe(5);
    for (const st of [{ rows: rows(8) }, { rows: rows(1), warsExpected: 28 }, { rows: rows(8), warsExpected: 27 }, undefined]) expect(seasonRounds(st)).toBeUndefined();
    expect(missingRounds([1, 2, 3, 4, 5, 6].map((round) => ({ round })), 7)).toEqual([7]);
    expect(missingRounds([{ round: 2 }, { round: 5 }], 5)).toEqual([1, 3, 4]);
    expect(missingRounds([{ round: 1 }], undefined)).toEqual([]);
  });

  it('orders newest first by index (ids are not sortable) and reads league moves', () => {
    expect(newestFirst(seasons).map((x) => x.id)).toEqual(['2026-12-01', '2026-07-01', '2026-06-16', '2026-06', '2026-05']);
    const moves = leagueMoves(seasons);
    expect(moves.get('2026-06-16')).toBe('up');
    expect(moves.get('2026-07-01')).toBe('down');
    expect(moves.get('2026-05')).toBe('same');
    expect(moves.get('2026-12-01')).toBe('pending');
  });
});

describe('leaderboard rows', () => {
  const players = [
    player('#A', 'Alpha', 0.86, 19, true, block({ attacks: 2, tripleRate: 1, starsOverExpected: 0.8 })),
    player('#B', 'Bravo', 0.8, 19, true, undefined),
    player('#C', 'Charlie', 0.7, 18, true, block({ attacks: 3, tripleRate: 0.33, ones: 1, zeros: 1, starsOverExpected: -1.5 })),
    player('#D', 'Delta', 0.9, 19, false, block()),
  ];

  it('filters by roster, eligibility and search', () => {
    expect(buildRows(players, { scope: 'current', rosterOnly: true, eligibleOnly: false, minTH: 19 }).map((r) => r.player.name)).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(buildRows(players, { scope: 'current', rosterOnly: true, eligibleOnly: true, minTH: 19 }).map((r) => r.player.name)).toEqual(['Alpha', 'Bravo']);
    expect(buildRows(players, { scope: 'all', rosterOnly: false, eligibleOnly: false, minTH: 19, query: 'del' }).map((r) => r.player.name)).toEqual(['Delta']);
  });

  it('hides former members only when asked, and only those known to have left', () => {
    const members = [
      { ...player('#A', 'Alpha', 0.86, 19, true, block()), inClan: true },
      { ...player('#E', 'Echo', 0.8, 19, true, block()), inClan: false },
      { ...player('#F', 'Foxtrot', 0.7, 19, false, block()), inClan: false },
      player('#G', 'Golf', 0.75, 19, false, block()),
    ];
    const names = (hideFormer: boolean, rosterOnly = false) =>
      buildRows(members, { scope: 'all', rosterOnly, eligibleOnly: false, minTH: 19, hideFormer }).map((r) => r.player.name);
    expect(names(false)).toEqual(['Alpha', 'Echo', 'Foxtrot', 'Golf']);
    // Unknown membership (Golf: inClan undefined) is never treated as "left".
    expect(names(true)).toEqual(['Alpha', 'Golf']);
    // Someone in this season's CWL roster who has since left is still hidden.
    expect(names(true, true)).toEqual(['Alpha']);
    expect(hideFormerByDefault('current')).toBe(true);
    expect(hideFormerByDefault('recent')).toBe(true);
    expect(hideFormerByDefault('all')).toBe(false);
  });

  it('has no separate top-third column (it duplicated the rating); an old sort=xTop link falls back', () => {
    expect(isSortKey('xTop')).toBe(false);
    expect(isSortKey('xTriple')).toBe(true);
  });

  it('puts players without data last in both directions', () => {
    const rows = buildRows(players, { scope: 'current', rosterOnly: true, eligibleOnly: false, minTH: 19 });
    expect(sortRows(rows, 'tripleRate', 'desc').map((r) => r.player.name)).toEqual(['Alpha', 'Charlie', 'Bravo']);
    expect(sortRows(rows, 'tripleRate', 'asc').map((r) => r.player.name)).toEqual(['Charlie', 'Alpha', 'Bravo']);
    expect(sortRows(rows, 'xTriple', 'desc').map((r) => r.player.name)).toEqual(['Alpha', 'Bravo', 'Charlie']);
    const charlie = rows.find((r) => r.player.name === 'Charlie')!;
    expect(sortValue(charlie, 'lowHits')).toBe(2);
    expect(sortValue(charlie, 'soePerAttack')).toBeCloseTo(-0.5);
    expect(sortValue(rows.find((r) => r.player.name === 'Bravo')!, 'attacks')).toBeNull();
  });
});

describe('live view', () => {
  const war = (round: number, result: WarSummary['result'], endTime: string): WarSummary => ({
    warTag: `#W${round}`,
    season: '2026-12-01',
    round,
    state: result === 'inProgress' ? 'inWar' : 'warEnded',
    endTime,
    opponent: { tag: '#X', name: `Opp ${round}` },
    ourStars: 40,
    theirStars: 38,
    ourDestruction: 95,
    theirDestruction: 90,
    ourAttacksUsed: 15,
    theirAttacksUsed: 15,
    teamSize: 15,
    result,
  });
  const snapshot = (current: Partial<NonNullable<Snapshot['current']>>, generatedAt = '2026-12-08T22:45:00.000Z'): Snapshot =>
    ({
      generatedAt,
      sources: { clashking: true, officialLive: false },
      current: { season: '2026-12-01', state: 'inWar', standings: {} as never, wars: [war(4, 'loss', '2026-12-07T01:10:08.000Z'), war(5, 'win', '2026-12-08T01:10:14.000Z')], reviews: [], ...current },
    }) as unknown as Snapshot;

  it('uses the snapshot round fields when present', () => {
    const v = liveView(snapshot({ liveRound: 6, prepRound: 7, liveDataAvailable: false, remainingOpponents: [{ tag: '#Y', name: 'Asya' }] }));
    expect(v).toMatchObject({ liveRound: 6, prepRound: 7, liveDataAvailable: false, inferred: false });
    expect(v.latestEnded?.round).toBe(5);
    expect(v.remainingOpponents).toEqual([{ tag: '#Y', name: 'Asya', round: undefined }]);
  });

  it('lays out who we still play: by round when known, phases marked, open rounds for the rest', () => {
    const standings = { rows: Array.from({ length: 8 }, (_, i) => ({ clanTag: `#C${i}` })) } as never;
    const known = scheduleView(
      snapshot({
        standings,
        liveRound: 6,
        prepRound: 7,
        liveDataAvailable: false,
        remainingOpponents: [
          { tag: '#Z', name: 'Dutch', round: 7 },
          { tag: '#Y', name: 'Asya', round: 6 },
        ],
      }),
    );
    expect(known.known).toEqual([
      { tag: '#Y', name: 'Asya', round: 6, phase: 'battle day' },
      { tag: '#Z', name: 'Dutch', round: 7, phase: 'preparation' },
    ]);
    expect(known.unknown).toEqual([]);
    expect(known.openRounds).toEqual([]);

    // Stored battle-day / preparation wars beat the round fields.
    const stored = scheduleView(
      snapshot({
        standings,
        liveRound: 5,
        prepRound: 6,
        battleWar: war(6, 'inProgress', '2026-12-09T01:10:14.000Z'),
        prepWar: { ...war(7, 'preparation', '2026-12-10T01:10:14.000Z'), state: 'preparation' },
        remainingOpponents: [
          { tag: '#Y', name: 'Asya', round: 6 },
          { tag: '#Z', name: 'Dutch', round: 7 },
        ],
      }),
    );
    expect(stored.known.map((o) => o.phase)).toEqual(['battle day', 'preparation']);

    // Rounds 6 and 7 left (1-3 aren't in this fixture's wars, so they count as open too): the counts don't match → no rounds.
    const partial = scheduleView(
      snapshot({ standings, liveRound: 6, prepRound: 7, remainingOpponents: [{ tag: '#Y', name: 'Asya' }, { tag: '#Z', name: 'Dutch' }] }),
    );
    expect(partial.unknown.map((o) => o.name)).toEqual(['Asya', 'Dutch']);
    expect(partial.openRounds).toEqual([]);

    const wars = [1, 2, 3, 4, 5].map((r) => war(r, 'win', `2026-12-0${r + 2}T01:10:00.000Z`));
    const unknown = scheduleView(
      snapshot({ standings, wars, liveRound: 6, prepRound: 7, remainingOpponents: [{ tag: '#Y', name: 'Asya' }, { tag: '#Z', name: 'Dutch' }] }),
    );
    expect(unknown.openRounds).toEqual([6, 7]);
    expect(roundsText(unknown.openRounds)).toBe('rounds 6 and 7');
    expect(roundsText([5, 6, 7])).toBe('rounds 5–7');
    expect(roundsText([3, 5, 7])).toBe('rounds 3, 5 and 7');
    expect(roundsText([7])).toBe('round 7');
    expect(roundsText([])).toBe('');
  });

  it("reads the opponents' TH mix in either shape, defensively, and keeps it on the schedule", () => {
    expect(parseTHCounts({ 18: 3, 19: 12 })).toEqual([
      { th: 19, count: 12 },
      { th: 18, count: 3 },
    ]);
    expect(parseTHCounts({ '19': 15 })).toEqual([{ th: 19, count: 15 }]);
    expect(parseTHCounts([{ th: 18, count: 1 }, { th: 19, count: 14 }, { th: 18, count: 2 }])).toEqual([
      { th: 19, count: 14 },
      { th: 18, count: 3 },
    ]);
    for (const bad of [undefined, null, 'x', 12, {}, [], { 19: -1 }, { x: 3 }, { 19: 1.5 }, { 19: 100 }, [{ th: 'a', count: 2 }], { 40: 2 }]) {
      expect(parseTHCounts(bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(thMixText([{ th: 19, count: 12 }, { th: 18, count: 3 }])).toBe('12×TH19 + 3×TH18');
    expect(thMixText([{ th: 19, count: 15 }])).toBe('15×TH19');

    const standings = { rows: Array.from({ length: 8 }, (_, i) => ({ clanTag: `#C${i}` })) } as never;
    const remainingOpponents = [
      { tag: '#Y', name: 'Asya', round: 6, thCounts: { 19: 12, 18: 3 }, thCountsFrom: 'war' },
      { tag: '#Z', name: 'Dutch', round: 7, thCounts: [{ th: 19, count: 15 }] },
      { tag: '#W', name: 'Roster', thCounts: { 19: 11, 18: 4, 16: 1 }, thCountsFrom: 'roster' },
      { tag: '#V', name: 'Plain', thCounts: { 19: 'many' }, thCountsFrom: 'somewhere' },
    ] as unknown as NonNullable<Snapshot['current']>['remainingOpponents'];
    const view = scheduleView(snapshot({ standings, liveRound: 6, prepRound: 7, liveDataAvailable: false, remainingOpponents }));
    expect(view.known).toEqual([
      { tag: '#Y', name: 'Asya', round: 6, phase: 'battle day', mix: { counts: [{ th: 19, count: 12 }, { th: 18, count: 3 }], from: 'war' } },
      { tag: '#Z', name: 'Dutch', round: 7, phase: 'preparation', mix: { counts: [{ th: 19, count: 15 }] } },
    ]);
    expect(view.unknown).toEqual([
      { tag: '#W', name: 'Roster', mix: { counts: [{ th: 19, count: 11 }, { th: 18, count: 4 }, { th: 16, count: 1 }], from: 'roster' } },
      { tag: '#V', name: 'Plain' },
    ]);
  });

  it('infers the live round for old snapshots from the last war end time', () => {
    expect(liveView(snapshot({}))).toMatchObject({ liveRound: 6, prepRound: 7, inferred: true });
    // A day later round 7 is on battle day and nothing is left to prepare.
    const later = liveView(snapshot({}, '2026-12-09T02:00:00.000Z'));
    expect(later).toMatchObject({ liveRound: 7, inferred: true });
    expect(later.prepRound).toBeUndefined();
    expect(liveView(snapshot({}, '2026-12-11T02:00:00.000Z')).liveRound).toBeUndefined();
  });

  it('shows nothing missing when live data is merged', () => {
    const battle = war(6, 'inProgress', '2026-12-09T01:10:14.000Z');
    const v = liveView(snapshot({ battleWar: battle, liveRound: 6, liveDataAvailable: true }));
    expect(v.battleWar).toBe(battle);
    expect(v.liveRound).toBeUndefined();
  });
});

describe('chart scales', () => {
  it('rounds domains out to clean ticks', () => {
    expect(niceScale(0.62, 0.97, 4, 0, 1)).toEqual({ lo: 0.6, hi: 1, ticks: [0.6, 0.7, 0.8, 0.9, 1] });
    expect(niceScale(-2.4, 3.1, 4).ticks).toEqual([-4, -2, 0, 2, 4]);
    expect(niceScale(5, 5).lo).toBeLessThan(5);
    expect(niceScale(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY)).toMatchObject({ lo: 0, hi: 1 });
  });

  it('thins labels from the end and keeps edge labels inside the chart', () => {
    const shown = labelIndices(27, 280, 6);
    expect(shown.has(26)).toBe(true);
    expect(shown.size).toBeLessThan(27);
    expect(edgeSafeLabel(355, 'Dec ’26', 360)).toEqual({ x: 359, anchor: 'end' });
    expect(edgeSafeLabel(5, 'Jan ’24', 360)).toEqual({ x: 1, anchor: 'start' });
    expect(edgeSafeLabel(180, 'Jan ’24', 360)).toEqual({ x: 180, anchor: 'middle' });
  });

  it('keeps tooltips inside the chart: beside the point when they fit, clamped when they fit on neither side', () => {
    // Room on the preferred side.
    expect(tooltipLeft(50, 160, 300)).toBe(62);
    expect(tooltipLeft(250, 160, 300)).toBe(78);
    // Just left of the flip point with no room on the right: the left side, where it fits.
    expect(tooltipLeft(160, 140, 300)).toBe(8);
    // A 298px chart on a 360px phone with a 190px tooltip mid-chart: fits on neither side → clamped inside.
    for (let x = 0; x <= 298; x += 7) {
      const left = tooltipLeft(x, 190, 298);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + 190).toBeLessThanOrEqual(298);
    }
    // Wider than the chart (CSS caps it at the chart width): pinned to the left edge.
    expect(tooltipLeft(100, 320, 298)).toBe(0);
  });

  it('steps through points with the keyboard', () => {
    expect(stepIndex('ArrowRight', null, 5)).toBe(0);
    expect(stepIndex('ArrowRight', 4, 5)).toBe(4);
    expect(stepIndex('ArrowLeft', 2, 5)).toBe(1);
    expect(stepIndex('End', 0, 5)).toBe(4);
    expect(stepIndex('Escape', 3, 5)).toBeNull();
    expect(stepIndex('a', 3, 5)).toBeUndefined();
  });
});

describe('flags', () => {
  const f = (id: string, playerTag: string, severity: Flag['severity'], kind: Flag['kind'] = 'low_star'): Flag => ({
    id,
    kind,
    severity,
    playerTag,
    playerName: playerTag.slice(1),
    title: id,
    detail: '',
  });

  it('groups by player (worst first) and by severity, keeping the given order inside a severity', () => {
    const flags = [f('1', '#B', 'medium'), f('2', '#A', 'info', 'shoutout'), f('3', '#B', 'high', 'missed_attack'), f('4', '#C', 'medium'), f('5', '#B', 'medium')];
    const byPlayer = groupByPlayer(flags);
    expect(byPlayer.map((g) => [g.playerTag, g.worst])).toEqual([
      ['#B', 'high'],
      ['#C', 'medium'],
      ['#A', 'info'],
    ]);
    expect(byPlayer[0]!.flags.map((x) => x.id)).toEqual(['3', '1', '5']);
    expect(groupBySeverity(flags).map((g) => [g.severity, g.flags.map((x) => x.id)])).toEqual([
      ['high', ['3']],
      ['medium', ['1', '4', '5']],
      ['info', ['2']],
    ]);
    expect([...flags].sort(compareFlags).map((x) => x.id)).toEqual(['3', '1', '4', '5', '2']);
  });

  it('explains every kind with the thresholds and rule constants the flags are built with', () => {
    const t = { reachUp: 3, overreach: 5, overreachMaxPTriple: 0.6, repeatLowStar: 2, minAttacksForTrend: 15, underperformPerAttack: -0.25, topHitterXTriple: 0.75, lateOrderPct: 0.7, windowSeasons: 3 };
    const e = flagExplanations(t);
    for (const k of FLAG_KINDS) expect(e[k].length).toBeGreaterThan(10);
    // An overreach is 5+ ranks up (not the 3-rank "hitting up") and only counts when it was a choice.
    expect(e.overreach_fail).toBe(
      "Hit 5+ spots above their own rank or a higher TH at under 60% 3★ odds for them (or odds well below the season's norm) and didn't triple — only counted when a better base was open and the plan didn't send them there.",
    );
    expect(e.repeat_low_star).toContain('last 3 seasons');
    // core/analytics/flags.ts: chronic overreach = 3+ failed overreaches in the window, or 2 in different seasons.
    expect(e.chronic_overreach).toBe(
      `${RULE_CONSTANTS.chronicOverreachFails}+ failed overreaches in the last 3 seasons, or ${RULE_CONSTANTS.chronicOverreachMultiSeasonFails} in different seasons — only counted when a better base was open and the plan didn't send them there.`,
    );
    expect(flagExplanations(t, { chronicOverreachFails: 4, chronicOverreachMultiSeasonFails: 3, trendWindowSeasons: 12, underperformZ: -2 }).chronic_overreach).toMatch(
      /^4\+ failed overreaches in the last 3 seasons, or 3 in different seasons — /,
    );
    // …and underperforming = 15+ hits over the long trend window (12 seasons) with a z-test, not the 3-season flag window.
    expect(e.underperforming).toBe(
      `15+ hits over the last ${RULE_CONSTANTS.trendWindowSeasons} seasons clearly below an average attacker on the same targets — a gap more than ${Math.abs(RULE_CONSTANTS.underperformZ)}× the normal luck for that many hits.`,
    );
    expect(e.underperforming).not.toContain('last 3 seasons');
    // The trend window never undercuts the flag window.
    expect(flagExplanations({ ...t, windowSeasons: 14 }).underperforming).toContain('the last 14 seasons');
    expect(flagExplanations(t, { chronicOverreachFails: 3, trendWindowSeasons: 8, underperformZ: -2.5 }).underperforming).toContain('the last 8 seasons');
    expect(FLAG_LABEL.wasted_top_hitter).toBe('Top hitter on an easy base');
    for (const k of FLAG_KINDS) expect(FLAG_LABEL[k]).not.toMatch(/wasted|bench/i);
  });

  it('states the window of every flag: one war, the flag window, or the long trend window', () => {
    const t = { windowSeasons: 3 };
    const window = (kind: Flag['kind'], id = `${kind}:#P:2026-12-01`) => flagWindowSeasons({ kind, id }, t);
    for (const k of ['missed_attack', 'low_star', 'overreach_fail', 'zero_value_hit', 'wasted_top_hitter'] as const) expect(window(k)).toBeUndefined();
    for (const k of ['repeat_low_star', 'chronic_overreach', 'late_top_hitter'] as const) expect(window(k)).toBe(3);
    // Trend flags use the 12-season window, never shorter than the flag window.
    expect(window('underperforming')).toBe(RULE_CONSTANTS.trendWindowSeasons);
    expect(flagWindowSeasons({ kind: 'underperforming', id: 'x' }, { windowSeasons: 14 })).toBe(14);
    expect(flagWindowSeasons({ kind: 'underperforming', id: 'x' }, t, { trendWindowSeasons: 8 })).toBe(8);
    // Shout-outs: only the long-run one covers a stretch; perfect seasons, streaks and top performers are dated.
    expect(window('shoutout', 'shoutout:#P:2026-12-01:trend')).toBe(RULE_CONSTANTS.trendWindowSeasons);
    for (const suffix of ['perfect', 'streak', 'top']) expect(window('shoutout', `shoutout:#P:2026-12-01:${suffix}`)).toBeUndefined();
    expect(seasonsWindowLabel(3)).toBe('Last 3 seasons');
    expect(seasonsWindowLabel(12)).toBe('Last 12 seasons');
    expect(seasonsWindowLabel(1)).toBe('This season');
  });

  it('words severities as prompts for a conversation; info is for shout-outs only', () => {
    expect(SEVERITY_LABEL.info).toBe('Shout-out');
    expect(SEVERITY_MEANING.high).toBe('talk before the next lineup');
    expect(Object.values(SEVERITY_MEANING).join(' ')).not.toMatch(/bench|act\b/i);
  });
});

describe('war timing and default war', () => {
  const NOW = Date.parse('2026-12-08T22:45:00.000Z');
  const war = (result: WarSummary['result'], round = 1): Pick<WarSummary, 'result' | 'startTime' | 'endTime' | 'round'> => ({
    result,
    round,
    startTime: '2026-12-09T01:10:00.000Z',
    endTime: '2026-12-10T01:10:00.000Z',
  });

  it('words battle day by the state the war is in', () => {
    expect(battleDayLine(war('preparation'), NOW)).toMatch(/^Battle day starts .+ \(in 2\.4 h\)$/);
    expect(battleDayLine({ ...war('inProgress'), endTime: '2026-12-09T01:10:00.000Z' }, NOW)).toMatch(/^Battle day ends .+ \(in 2\.4 h\)$/);
    expect(battleDayLine(war('win'), NOW)).toMatch(/^Battle day ended /);
    for (const r of ['preparation', 'inProgress'] as const) expect(battleDayLine(war(r), NOW)).not.toContain('ended');
    // A live war whose time passed after the snapshot was built: no promise in the past.
    expect(battleDayLine({ ...war('inProgress'), endTime: '2026-12-08T22:15:00.000Z' }, NOW)).toMatch(/^Battle day ended .+ \(30 min ago\)$/);
    expect(battleDayLine({ ...war('preparation'), startTime: '2026-12-08T22:15:00.000Z' }, NOW)).toMatch(/^Battle day started /);
    expect(battleDayLine({ result: 'preparation' }, NOW)).toBeUndefined();
  });

  it('opens the battle-day war, else the latest ended one, never the empty prep war first', () => {
    const live = [war('win', 1), war('loss', 2), war('inProgress', 3), war('preparation', 4)];
    expect(defaultWar(live)?.round).toBe(3);
    expect(defaultWar([war('win', 1), war('tie', 2), war('preparation', 3)])?.round).toBe(2);
    expect(defaultWar([war('preparation', 1)])?.round).toBe(1);
    expect(defaultWar([])).toBeUndefined();
  });
});

describe('formatting', () => {
  it('formats numbers, chances and times', () => {
    expect(pct(0.856)).toBe('86%');
    expect(pct(undefined)).toBe('—');
    expect(chance(0.004)).toBe('<1%');
    expect(chance(0.9971)).toBe('>99%');
    expect(chance(0)).toBe('0%');
    expect(signed(0.377, 2)).toBe('+0.38');
    expect(signed(-0.4)).toBe('−0.4');
    expect(signed(-0.04)).toBe('0.0');
    expect(fixed(Number.NaN)).toBe('—');
    expect(ordinal(1)).toBe('1st');
    expect(ordinal(12)).toBe('12th');
    expect(ordinal(23)).toBe('23rd');
    expect(starGlyphs(2)).toBe('★★☆');
    expect(duration(142)).toBe('2:22');
    expect(initials('Reddit Alpha')).toBe('RA');
    const now = Date.parse('2026-12-08T22:45:00.000Z');
    expect(relTime('2026-12-08T22:40:00.000Z', now)).toBe('5 min ago');
    expect(relTime('2026-12-09T01:10:14.000Z', now)).toBe('in 2.4 h');
    expect(relTime('2026-12-06T22:45:00.000Z', now)).toBe('2 days ago');
    expect(relTime('2026-12-08T22:44:50.000Z', now)).toBe('just now');
    expect(points(0.17)).toBe('+17 pts');
    expect(points(-0.012)).toBe('−1 pt');
    expect(points(0.001)).toBe('0 pts');
    expect(points(Number.NaN)).toBe('—');
    expect(orList(['A'])).toBe('A');
    expect(orList(['A', 'B'])).toBe('A or B');
    expect(orList(['A', 'B', 'C'])).toBe('A, B or C');
    expect(dayTime('2026-12-08T22:45:00.000Z')).toMatch(/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun),? \d{1,2}:\d{2}\s?[AP]M \S/);
    expect(dayTime('nope')).toBe('—');
    expect(dayTime(undefined)).toBe('—');
  });

  it('derives the repository from the Pages URL', () => {
    expect(repoUrlFromSite('https://jont828.github.io/cwl-tracker-discord/')).toBe('https://github.com/jont828/cwl-tracker-discord');
    expect(repoUrlFromSite('https://example.com/')).toBeUndefined();
  });
});

describe('war plan waves and reservations', () => {
  const row = (seq: number, over: Partial<PlanRow> = {}): PlanRow => ({
    attackerTag: `#A${seq}`,
    attackerName: `Attacker ${seq}`,
    attackerRank: seq,
    attackerTH: 19,
    defenderTag: `#D${seq}`,
    defenderName: `Defender ${seq}`,
    defenderRank: seq,
    defenderTH: 19,
    currentStars: 0,
    pTriple: 0.8,
    expectedNewStars: 2.6,
    sequence: seq,
    ...over,
  });

  it('keeps old plans as one list (no waves)', () => {
    expect(planWaves([row(1), row(2)])).toBeNull();
    expect(planWaves([])).toBeNull();
  });

  it('groups by wave in suggested order; missing or odd waves join wave 3', () => {
    const rows = [row(4, { wave: 2 }), row(1, { wave: 1 }), row(6), row(3, { wave: 1 }), row(5, { wave: 7 as never }), row(2, { wave: 3 })];
    const groups = planWaves(rows)!;
    expect(groups.map((g) => [g.wave, g.rows.map((r) => r.sequence)])).toEqual([
      [1, [1, 3]],
      [2, [4]],
      [3, [2, 5, 6]],
    ]);
    // Empty waves are left out.
    expect(planWaves([row(1, { wave: 3 })])!.map((g) => g.wave)).toEqual([3]);
  });

  it('lists reserved bases with their release state', () => {
    const now = Date.parse('2026-12-08T22:45:00.000Z');
    const rows = [row(2, { reserved: true, backupName: 'B' }), row(1), row(3, { reserved: true })];
    const held = reservations({ rows, releaseAt: '2026-12-09T03:45:00.000Z' }, now);
    expect(held.map((r) => [r.row.sequence, r.released, r.releaseAt])).toEqual([
      [2, false, '2026-12-09T03:45:00.000Z'],
      [3, false, '2026-12-09T03:45:00.000Z'],
    ]);
    expect(reservations({ rows, releaseAt: '2026-12-08T22:00:00.000Z' }, now).every((r) => r.released)).toBe(true);
    // No (or an unreadable) release time: held, never "released".
    expect(reservations({ rows }, now).map((r) => r.released)).toEqual([false, false]);
    expect(reservations({ rows, releaseAt: 'soon' }, now)[0]!.releaseAt).toBeUndefined();
    expect(reservations({ rows: [row(1)] }, now)).toEqual([]);
  });

  it('reminds two hours before the release (the planner reminds at end − 4h, releases at end − 2h)', () => {
    expect(remindAt('2026-12-09T03:45:00.000Z')).toBe('2026-12-09T01:45:00.000Z');
    expect(remindAt(undefined)).toBeUndefined();
    expect(remindAt('later')).toBeUndefined();
  });

  it("drops the planner's Discord-style reservation text that the web shows structured", () => {
    const notes = ['Full plan: 15 attackers', 'Reserved: #1 for A (backup B). Held until 03:45 UTC', 'Go in waves (…)'];
    expect(planNotes(notes, true)).toEqual(['Full plan: 15 attackers', 'Go in waves (…)']);
    expect(planNotes(notes, false)).toEqual(notes);
    const reserved = { reserved: true as const };
    expect(rowNote(row(1, { ...reserved, note: 'Reserved for you until 03:45 UTC · backup: B — hit early' }))).toBe('Hit early');
    expect(rowNote(row(1, { ...reserved, note: 'Reserved for you until 03:45 UTC (lapsed) · backup: B — #3 is at 2★, go for the triple' }))).toBe(
      '#3 is at 2★, go for the triple',
    );
    expect(rowNote(row(1, { ...reserved, note: 'Reserved for you until 03:45 UTC' }))).toBeUndefined();
    expect(rowNote(row(1, { ...reserved, note: 'Hardest base' }))).toBe('Hardest base');
    expect(rowNote(row(1, { note: 'TH18 freebie — hit early so no top hitter ends up on it' }))).toBe('TH18 freebie — hit early so no top hitter ends up on it');
    expect(rowNote(row(1))).toBeUndefined();
    // A backup name with a dash in it doesn't cut the instruction short.
    expect(rowNote(row(1, { ...reserved, note: 'Reserved for you until 03:45 UTC · backup: A — B — hit early' }))).toBe('Hit early');
  });

  it('keeps only the instruction of backup-hold and take-over notes (the web shows them with local times)', () => {
    const backupFor = { defenderTag: '#D1', defenderRank: 1, attackerTag: '#A1', attackerName: 'Anchor' };
    const hold = row(9, { backupFor, note: 'Backup for #1 (Anchor): hold your hit until 03:45 UTC — if #1 is still open then, take it; otherwise hit #9' });
    expect(rowNote(hold)).toBe('If #1 is still open then, take it; otherwise hit #9');
    const takesOverFrom = { attackerTag: '#A1', attackerName: 'Anchor' };
    expect(rowNote(row(3, { takesOverFrom, note: 'Take it now — it was held for Anchor until 03:45 UTC' }))).toBeUndefined();
    expect(rowNote(row(3, { takesOverFrom, note: 'Take #3 now — it was held for \u2068Anchor\u2069 until 03:45 UTC' }))).toBeUndefined();
    // Names isolated with U+2068 … U+2069 by the planner don't get in the way.
    expect(rowNote(row(9, { backupFor, note: 'Backup for #1 (\u2068Anchor\u2069): hold your hit until 03:45 UTC — if #1 is still open then, take it; otherwise hit #9' }))).toBe(
      'If #1 is still open then, take it; otherwise hit #9',
    );
    expect(rowNote(row(1, { reserved: true, note: 'Reserved for you until 03:45 UTC · backup: \u2068B — C\u2069 — hit early' }))).toBe('Hit early');
    // Without the structured field the planner's text stays as it is.
    expect(rowNote(row(3, { note: 'Take it now — it was held for Anchor until 03:45 UTC' }))).toBe('Take it now — it was held for Anchor until 03:45 UTC');
    expect(WAVES[3].blurb).toMatch(/^Backups holding their hit/);
  });

  it('labels the hardest bases and knows when a plan says how hard each base is', () => {
    expect([1, 2, 3, 4, 0, 1.5, undefined].map((h) => hardestLabel(h))).toEqual(['hardest', '2nd-hardest', '3rd-hardest', undefined, undefined, undefined, undefined]);
    expect(hardestLabel(5, 5)).toBe('5th-hardest');
    expect(hasBaseDifficulty([row(1), row(2, { avgPTriple: 0.61, hardness: 1 })])).toBe(true);
    expect(hasBaseDifficulty([row(1), row(2)])).toBe(false);
    expect(releaseState('2026-12-09T03:45:00.000Z', Date.parse('2026-12-08T22:45:00.000Z'))).toEqual({ releaseAt: '2026-12-09T03:45:00.000Z', released: false });
    expect(releaseState('2026-12-08T22:00:00.000Z', Date.parse('2026-12-08T22:45:00.000Z')).released).toBe(true);
    expect(releaseState('soon', 0)).toEqual({ released: false });
    expect(releaseState(undefined, 0)).toEqual({ released: false });
  });
});

describe('bonus medals', () => {
  type Candidate = BonusRecommendation['candidates'][number];
  const cand = (name: string, score: number, over: Partial<Candidate> = {}): Candidate => ({
    tag: `#${name.toUpperCase()}`,
    name,
    score,
    newStars: Math.round(score),
    attacks: 5,
    triples: 4,
    starsOverExpected: score - 12,
    missed: 0,
    recommended: false,
    reason: `${name} reason`,
    ...over,
  });
  const bonus = (over: Partial<BonusRecommendation> = {}): BonusRecommendation => ({
    season: '2026-12-01',
    count: 3,
    base: 2,
    wins: 1,
    medalsEach: 90,
    final: false,
    method: 'New stars plus stars over expected.',
    candidates: [
      cand('Delta', 11),
      cand('Alpha', 15, { recommended: true }),
      cand('Echo', 9),
      cand('Bravo', 14, { recommended: true }),
      cand('Mike', 16, { missed: 1, disqualified: 'Missed an attack' }),
      cand('Charlie', 12, { recommended: true }),
      cand('Kilo', 12, { recommended: true, disqualified: 'Left the clan' }),
    ],
    ...over,
  });

  it('splits recommended / next in line / ruled out, best score first', () => {
    const v = bonusView(bonus(), 2);
    expect(v.recommended.map((c) => c.name)).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(v.next.map((c) => c.name)).toEqual(['Delta', 'Echo']);
    // A disqualification wins over a stale "recommended".
    expect(v.disqualified.map((c) => c.name)).toEqual(['Mike', 'Kilo']);
    expect(v.cutoff).toBe(12);
    expect(v.remainingWars).toBe(2);
    expect(v.maxCount).toBe(5);
    expect(gapToCutoff(v.next[0]!, v.cutoff)).toBe(1);
    expect(gapToCutoff(cand('Zulu', 13), v.cutoff)).toBe(0);
    expect(gapToCutoff(v.next[0]!, undefined)).toBeUndefined();
  });

  it('has no upper bound once final or with no wars left', () => {
    expect(bonusView(bonus({ final: true }), 2).maxCount).toBeUndefined();
    expect(bonusView(bonus(), 0).maxCount).toBeUndefined();
    expect(bonusView(bonus()).maxCount).toBeUndefined();
    expect(bonusView(bonus({ candidates: [] })).cutoff).toBeUndefined();
  });

  it('breaks score ties by more 3★ hits, then keeps the given (core-ranked) order', () => {
    const tied = bonus({
      candidates: [
        cand('Yankee', 12, { triples: 3 }),
        cand('Xray', 12, { triples: 5 }),
        cand('Whiskey', 12, { triples: 3 }),
        cand('Victor', 13, { triples: 1 }),
      ],
    });
    expect(bonusView(tied).next.map((c) => c.name)).toEqual(['Victor', 'Xray', 'Yankee', 'Whiskey']);
  });

  it('only states the missed-attack rule when the data follows it', () => {
    expect(missRuleNeedsStating(bonus())).toBe(true);
    expect(missRuleNeedsStating(bonus({ method: 'New stars plus stars over expected; a missed attack disqualifies.' }))).toBe(false);
    expect(missesDisqualify(bonus())).toBe(true);
    expect(missesDisqualify(bonus({ candidates: [cand('Alpha', 15, { missed: 1, recommended: true })] }))).toBe(false);
    expect(missesDisqualify(bonus({ candidates: [cand('Alpha', 15)] }))).toBe(false);
  });
});
