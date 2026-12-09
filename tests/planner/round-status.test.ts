/**
 * Round status when rounds start late (snapshot.ts inferRoundStatus): which round is on battle day / in preparation,
 * and which lineup decision comes next — with the real 2026-12-01 timings, where round 4's preparation started 107 min
 * after round 3's battle day (2026-12-05T01:10Z instead of 2026-12-04T23:23Z). The collector's current-war pointer
 * (data/meta.json) pins its round by the clock; without it, a round whose predecessor just ended (by the clock) is on
 * battle day even though the next round isn't listed yet.
 */
import { describe, expect, it } from 'vitest';
import { sidesFor } from '../../src/core/normalize';
import { inferRoundStatus } from '../../src/core/snapshot';
import type { WarPointer } from '../../src/core/sources/clashking';
import type { Season, War } from '../../src/core/types';
import { loadSeasons, OUR_CLAN } from '../helpers/data';

const stored = loadSeasons().find((s) => s.id === '2026-12-01')!;
const ourWar = (round: number) => stored.wars.find((w) => w.round === round && !!sidesFor(w, OUR_CLAN))!;

/** The season as the collector saw it: rounds 1..`listed` scheduled, wars of rounds 1..`storedThrough` stored. */
const asOf = (listed: number, storedThrough: number, extraWars: War[] = []): Season => ({
  ...stored,
  rounds: stored.rounds.map((r, i) => (i < listed ? r : { warTags: r.warTags.map(() => '#0') })),
  wars: [...stored.wars.filter((w) => w.round <= storedThrough), ...extraWars],
});

const pointerFor = (round: number, opponent: string, preparationStartTime: string): WarPointer => ({
  clan: { tag: OUR_CLAN },
  opponent: { tag: opponent },
  warTag: round <= 5 ? ourWar(round).warTag : stored.rounds[round - 1]!.warTags[0]!,
  type: 'cwl',
  preparationStartTime,
});
const opponentIn = (round: number) => sidesFor(ourWar(round), OUR_CLAN)!.them.tag;

describe('inferRoundStatus — delayed rounds', () => {
  it('real timings: round 4 started 107 min late', () => {
    expect(ourWar(3).startTime).toBe('2026-12-04T23:23:33.000Z');
    expect(ourWar(4).preparationStartTime).toBe('2026-12-05T01:10:10.000Z');
    expect(ourWar(4).startTime).toBe('2026-12-06T01:10:08.000Z');
  });

  it('(A) round 3 over and stored, round 4 still in a delayed preparation day: the pointer keeps its lineup editable', () => {
    const season = asOf(4, 3);
    const now = '2026-12-06T00:30:00.000Z';
    const pinned = inferRoundStatus(season, OUR_CLAN, now, pointerFor(4, opponentIn(4), '2026-12-05T01:10:10.000Z'));
    expect(pinned.phases[4]).toBe('preparation');
    expect(pinned).toMatchObject({ prepRound: 4, lineupRound: 4, lineupRoundStatus: 'preparation' });
    expect(pinned.liveRound).toBeUndefined();
    // An hour later its battle day has started: round 4 live, round 5 is the next lineup.
    const later = inferRoundStatus(season, OUR_CLAN, '2026-12-06T01:30:00.000Z', pointerFor(4, opponentIn(4), '2026-12-05T01:10:10.000Z'));
    expect(later).toMatchObject({ liveRound: 4, lineupRound: 5, lineupRoundStatus: 'upcoming' });
  });

  it('(B) round 3 on battle day while round 4 is not listed yet (its preparation started late)', () => {
    // 2026-12-04 23:40: round 2 ended at 23:23 (not stored yet), round 3's battle day started at 23:23.
    const season = asOf(3, 1);
    const now = '2026-12-04T23:40:00.000Z';
    const blind = inferRoundStatus(season, OUR_CLAN, now);
    expect(blind.phases).toMatchObject({ 2: 'ended', 3: 'inWar' });
    expect(blind).toMatchObject({ liveRound: 3, pendingRounds: [2], lineupRound: 4, lineupRoundStatus: 'upcoming' });
    expect(blind.prepRound).toBeUndefined();
    // With the pointer on round 3 (prepared 2026-12-03 23:23): the same.
    const pinned = inferRoundStatus(season, OUR_CLAN, now, pointerFor(3, opponentIn(3), '2026-12-03T23:23:36.000Z'));
    expect(pinned).toMatchObject({ liveRound: 3, lineupRound: 4, lineupRoundStatus: 'upcoming' });
    // Hours after round 2 should have ended, a missing round 4 means a stale schedule: keep "round 3 in preparation".
    const stale = inferRoundStatus(season, OUR_CLAN, '2026-12-08T22:45:00.000Z');
    expect(stale).toMatchObject({ liveRound: 2, prepRound: 3, lineupRound: 3 });
  });

  it('(C) all rounds listed, round 6 over, round 7 delayed: still in preparation per the pointer, lineup 7 editable', () => {
    // Round 6 stored as ended (a stand-in for our real round-6 war, timed one day after round 5).
    const r5 = ourWar(5);
    const shift = (iso: string | undefined) => (iso ? new Date(Date.parse(iso) + 86_400_000).toISOString() : iso);
    const r6: War = {
      ...r5,
      warTag: stored.rounds[5]!.warTags[0]!,
      round: 6,
      preparationStartTime: shift(r5.preparationStartTime),
      startTime: shift(r5.startTime),
      endTime: shift(r5.endTime),
    };
    const season = asOf(7, 5, [r6]);
    const now = '2026-12-09T01:40:00.000Z'; // round 6 ended at 01:10; round 7's preparation started at 02:55 the day before
    const pinned = inferRoundStatus(season, OUR_CLAN, now, pointerFor(7, '#YC820RLP', '2026-12-08T02:55:00.000Z'));
    expect(pinned.phases[7]).toBe('preparation');
    expect(pinned).toMatchObject({ prepRound: 7, lineupRound: 7, lineupRoundStatus: 'preparation' });
    expect(pinned.liveRound).toBeUndefined();
    // On time (the real pointer: prepared 01:15:45): round 7 is on battle day by 01:40 — no lineup decision left.
    const onTime = inferRoundStatus(season, OUR_CLAN, now, pointerFor(7, '#YC820RLP', '2026-12-08T01:15:45.000Z'));
    expect(onTime).toMatchObject({ liveRound: 7 });
    expect(onTime.lineupRound).toBeUndefined();
  });

  it('the pointer never overrides a war whose state we know, and is ignored outside the schedule', () => {
    const season = asOf(4, 4); // round 4 stored as ended
    const s = inferRoundStatus(season, OUR_CLAN, '2026-12-06T00:30:00.000Z', pointerFor(4, opponentIn(4), '2026-12-05T01:10:10.000Z'));
    expect(s.phases[4]).toBe('ended');
    const foreign = inferRoundStatus(asOf(4, 3), OUR_CLAN, '2026-12-06T00:30:00.000Z', { ...pointerFor(4, opponentIn(4), '2026-12-05T01:10:10.000Z'), warTag: '#2PPQLRYVG' });
    expect(foreign.phases[4]).toBe('inWar'); // no pointer: the clock alone (round 3 ended at 23:23)
  });
});
