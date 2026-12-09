/**
 * Merging season records (stored ClashKing history, the official API's live copy) and the coverage check
 * (missingWars) that decides whether an ended season is final.
 */
import { describe, expect, it } from 'vitest';
import { mergeSeasons, missingWars, roundRobinRounds } from '../src/core/normalize';
import { mergeLive } from '../src/core/snapshot';
import type { Season, War } from '../src/core/types';
import { loadSeasons, OUR_CLAN } from './helpers/data';

const stored = loadSeasons().find((s) => s.id === '2026-12-01')!;

/** The same war with a renamed member on our side (a content difference at equal progress). */
function renamed(w: War, name: string): War {
  const sides = w.sides.map((side) =>
    side.tag === OUR_CLAN ? { ...side, members: side.members.map((m, i) => (i === 0 ? { ...m, name } : m)) } : side,
  ) as War['sides'];
  return { ...w, sides };
}

/** The stored season as the official API would have it: a different roster for one clan, another fetch time. */
function officialCopy(): Season {
  return {
    ...stored,
    source: 'official',
    fetchedAt: '2026-12-08T20:00:00.000Z',
    clans: stored.clans.map((c) => (c.tag === OUR_CLAN ? { ...c, roster: c.roster.slice(0, 30) } : c)),
    wars: stored.wars.map((w) => renamed(w, 'Official Name')),
  };
}

/** ClashKing's copy: its frozen start-of-season group (full roster) and its own member names. */
function clashkingCopy(fetchedAt = '2026-12-08T21:00:00.000Z'): Season {
  return { ...stored, source: 'clashking', fetchedAt, wars: stored.wars.map((w) => renamed(w, 'ClashKing Name')) };
}

/** Our first member's name in each of our wars. */
const firstName = (s: Season) => s.wars.flatMap((w) => w.sides.filter((x) => x.tag === OUR_CLAN).map((x) => x.members[0]!.name));
const roster = (s: Season) => s.clans.find((c) => c.tag === OUR_CLAN)!.roster.length;

describe('mergeSeasons — a ClashKing copy over official data', () => {
  it('keeps the official clans list and, at equal progress, the official wars', () => {
    const merged = mergeSeasons(officialCopy(), clashkingCopy());
    expect(roster(merged)).toBe(30);
    expect(new Set(firstName(merged))).toEqual(new Set(['Official Name']));
    expect(merged.source).toBe('merged');
    // The newer fetch still decides the state and fetchedAt.
    expect(merged.fetchedAt).toBe('2026-12-08T21:00:00.000Z');
  });

  it('does the same over a record that is already "merged" (it holds official data)', () => {
    const base = { ...officialCopy(), source: 'merged' as const };
    const merged = mergeSeasons(base, clashkingCopy());
    expect(roster(merged)).toBe(30);
    expect(new Set(firstName(merged))).toEqual(new Set(['Official Name']));
  });

  it('is stable: a failing official fetch (ClashKing only, run after run) changes nothing', () => {
    const once = mergeSeasons(officialCopy(), clashkingCopy());
    const twice = mergeSeasons(once, clashkingCopy('2026-12-08T22:00:00.000Z'));
    expect({ ...twice, fetchedAt: '' }).toEqual({ ...once, fetchedAt: '' });
  });

  it('still takes a ClashKing war that is further along (more attacks or a later state)', () => {
    const official = officialCopy();
    const r5 = official.wars.find((w) => w.round === 5 && w.sides.some((x) => x.tag === OUR_CLAN))!;
    const inWar: War = { ...r5, state: 'inWar' };
    const base = { ...official, wars: official.wars.map((w) => (w.warTag === r5.warTag ? inWar : w)) };
    const merged = mergeSeasons(base, clashkingCopy());
    const got = merged.wars.find((w) => w.warTag === r5.warTag)!;
    expect(got.state).toBe('warEnded');
    expect(got.sides.find((x) => x.tag === OUR_CLAN)!.members[0]!.name).toBe('ClashKing Name');
  });

  it('keeps the old rule otherwise: official over ClashKing wins ties and brings its clans', () => {
    const merged = mergeSeasons(clashkingCopy(), officialCopy());
    expect(roster(merged)).toBe(30);
    expect(new Set(firstName(merged))).toEqual(new Set(['Official Name']));
    // ClashKing over ClashKing: the newer copy wins ties.
    const ck = mergeSeasons(clashkingCopy(), { ...clashkingCopy(), wars: stored.wars.map((w) => renamed(w, 'Newer')) });
    expect(new Set(firstName(ck))).toEqual(new Set(['Newer']));
    expect(ck.source).toBe('clashking');
  });

  it('mergeLive (the official live copy over the stored season) is unchanged: live data wins ties', () => {
    const live = { ...officialCopy(), id: '2026-12' };
    const merged = mergeLive([clashkingCopy()], live)[0]!;
    expect(merged.id).toBe('2026-12-01');
    expect(new Set(firstName(merged))).toEqual(new Set(['Official Name']));
  });
});

describe('missingWars (core)', () => {
  it('counts scheduled wars that are not stored, unscheduled slots, and rounds missing from a short schedule', () => {
    expect(roundRobinRounds(8)).toBe(7);
    expect(roundRobinRounds(7)).toBe(7);
    expect(roundRobinRounds(1)).toBe(0);
    // The current season: rounds 6 and 7 are scheduled (4 wars each) but not stored.
    expect(missingWars(stored)).toEqual({ count: 8, rounds: [6, 7] });
    const nov = loadSeasons().find((s) => s.id === '2026-11-02')!;
    expect(missingWars(nov)).toEqual({ count: 0, rounds: [] });
    // A placeholder slot counts; so does a whole round the schedule doesn't list.
    const placeholder = { ...nov, rounds: nov.rounds.map((r, i) => (i === 6 ? { warTags: ['#0', ...r.warTags.slice(1)] } : r)) };
    expect(missingWars(placeholder)).toEqual({ count: 1, rounds: [7] });
    expect(missingWars({ ...nov, rounds: nov.rounds.slice(0, 6) })).toEqual({ count: 4, rounds: [7] });
  });
});
