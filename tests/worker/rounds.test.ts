/**
 * Round labels from remainingOpponents[].round: "Round 6 vs Asya Hunları (live)", "Round 7 vs Dutch Loyality (prep)"
 * in /cwl war, /cwl plan and /cwl standings — and the fallbacks when the data doesn't say who plays which round.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '../../src/core/analytics/types';
import { roundLabel, snapshotView } from '../../src/worker/handlers/common';
import { clearLiveCache } from '../../src/worker/live';
import { firstEmbed, LIVE_ENV, opt, OUR_TAG, runChecked, withCurrent } from './fixtures';

beforeEach(() => {
  clearLiveCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ASYA = { tag: '#2CYQGLVQU', name: 'Asya Hunları' };
const DUTCH = { tag: '#YC820RLP', name: 'Dutch Loyality' };

/** Round 6 on battle day and round 7 in preparation, neither stored, no plans; opponents with or without rounds. */
function inProgress(placed: boolean): Snapshot {
  return withCurrent((c) => {
    c.liveRound = 6;
    c.prepRound = 7;
    delete c.battleWar;
    delete c.prepWar;
    delete c.plan;
    delete c.nextPlan;
    c.remainingOpponents = placed ? [{ ...ASYA, round: 6 }, { ...DUTCH, round: 7 }] : [ASYA, DUTCH];
  });
}

describe('roundLabel', () => {
  it('opponent from remainingOpponents[].round, phase from the round status', () => {
    const view = snapshotView(inProgress(true), OUR_TAG);
    expect(roundLabel(view, 6)).toBe('Round 6 vs Asya Hunları (live)');
    expect(roundLabel(view, 7)).toBe('Round 7 vs Dutch Loyality (prep)');
    expect(roundLabel(view, 7, {})).toBe('Round 7 vs Dutch Loyality');
    expect(roundLabel(view, 6, undefined, { bold: true })).toBe('Round 6 vs **Asya Hunları** (live)');
    expect(roundLabel(view, 5)).toBe('Round 5');
    const unplaced = snapshotView(inProgress(false), OUR_TAG);
    expect(roundLabel(unplaced, 6)).toBe('Round 6 (live)');
  });

  it('escapes markdown in names unless plain', () => {
    const s = inProgress(true);
    s.current!.remainingOpponents![0]!.name = 'Asya_Hunları*';
    const view = snapshotView(s, OUR_TAG);
    expect(roundLabel(view, 6)).toBe('Round 6 vs Asya\\_Hunları\\* (live)');
    expect(roundLabel(view, 6, undefined, { plain: true })).toBe('Round 6 vs Asya_Hunları* (live)');
  });
});

describe('/cwl war', () => {
  it('names both in-progress rounds when the data knows the opponents', async () => {
    const { payload } = await runChecked('war', [], { snapshot: inProgress(true) });
    const embed = firstEmbed(payload);
    expect(embed.description).toContain("*Round 6 vs Asya Hunları (live) · Round 7 vs Dutch Loyality (prep) — live data isn't configured (see /cwl help).*");
    expect(embed.description).toContain('*Showing round 5, the latest stored war.*');
  });

  it("falls back to the clans still to play when the rounds aren't known", async () => {
    const { payload } = await runChecked('war', [], { snapshot: inProgress(false) });
    expect(firstEmbed(payload).description).toContain(
      "*Round 6 (live) · Round 7 (prep) — live data isn't configured (see /cwl help). Still to play: Asya Hunları and Dutch Loyality.*",
    );
  });

  it("live data configured but down: says so, with the round labels", async () => {
    const { payload } = await runChecked('war', [], { snapshot: inProgress(true), env: LIVE_ENV, routes: {} });
    expect(firstEmbed(payload).description).toContain("Round 6 vs Asya Hunları (live) · Round 7 vs Dutch Loyality (prep) — live data couldn't be loaded right now");
  });

  it('a requested in-progress round that is not stored', async () => {
    const live = await runChecked('war', [opt('round', 6)], { snapshot: inProgress(true) });
    expect(firstEmbed(live.payload).title).toBe('Round 6 vs Asya Hunları (live)');
    expect(firstEmbed(live.payload).description).toMatch(/^Round 6 vs \*\*Asya Hunları\*\* is on battle day, and it isn't stored yet/);
    const prep = await runChecked('war', [opt('round', 7)], { snapshot: inProgress(false) });
    expect(firstEmbed(prep.payload).title).toBe('Round 7 (prep)');
    expect(firstEmbed(prep.payload).description).toContain('Still to play: Asya Hunları and Dutch Loyality.');
  });
});

describe('/cwl plan', () => {
  it('no plan in the data: the title and first line name the round and opponent', async () => {
    const live = await runChecked('plan', [], { snapshot: inProgress(true) });
    expect(firstEmbed(live.payload).title).toBe('Plan — Round 6 vs Asya Hunları (live)');
    expect(firstEmbed(live.payload).description).toMatch(/^Round 6 vs \*\*Asya Hunları\*\* is on battle day, but there's no plan for it in the data\./);
    const prep = await runChecked('plan', [opt('round', 7)], { snapshot: inProgress(true) });
    expect(firstEmbed(prep.payload).title).toBe('Plan — Round 7 vs Dutch Loyality (prep)');
    expect(firstEmbed(prep.payload).description).toMatch(/^Round 7 vs \*\*Dutch Loyality\*\* is in preparation/);
  });
});

describe('/cwl standings', () => {
  it('still to play: one line per opponent, with round and phase when known', async () => {
    const placed = await runChecked('standings', [], { snapshot: inProgress(true) });
    const field = firstEmbed(placed.payload).fields!.find((f) => f.name.endsWith('still to play'))!;
    expect(field.value).toBe('Round 6 vs Asya Hunları (live)\nRound 7 vs Dutch Loyality (prep)');
    const unplaced = await runChecked('standings', [], { snapshot: inProgress(false) });
    expect(firstEmbed(unplaced.payload).fields!.find((f) => f.name.endsWith('still to play'))!.value).toBe('Asya Hunları\nDutch Loyality');
    // By elimination the last round can be known before it is in preparation.
    const later = withCurrent((c) => {
      c.liveRound = 6;
      delete c.prepRound;
      c.remainingOpponents = [{ ...ASYA, round: 6 }, { ...DUTCH, round: 7 }];
    });
    const third = await runChecked('standings', [], { snapshot: later });
    expect(firstEmbed(third.payload).fields!.find((f) => f.name.endsWith('still to play'))!.value).toBe('Round 6 vs Asya Hunları (live)\nRound 7 vs Dutch Loyality');
  });
});
