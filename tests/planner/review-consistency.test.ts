/**
 * War review vs flags on the real history (default IRT model, as the snapshot builds them): the review's tags use the
 * same rules and thresholds as the flags, its ratings are the war season's, and "what the best plan had instead" is a
 * team-level counterfactual (distinct bases, never a 3★ hit).
 */
import { describe, expect, it } from 'vitest';
import { computeFlags } from '../../src/core/analytics/flags';
import { computePlayerSummaries } from '../../src/core/analytics/stats';
import { createModel, fitModel } from '../../src/core/model';
import { sidesFor, sortSeasonsChronologically } from '../../src/core/normalize';
import { reviewWar } from '../../src/core/planner/review';
import { isolateName as iso } from '../../src/core/text';
import type { WarReview } from '../../src/core/analytics/types';
import { loadDataset, loadSeasons, OUR_CLAN } from '../helpers/data';

const ds = loadDataset();
const model = createModel(fitModel(ds.attacks, { seasons: ds.seasons, fittedAt: '2026-12-08T00:00:00.000Z' }));
const seasons = sortSeasonsChronologically(loadSeasons());
const latest = ds.seasons.at(-1)!;
const roster = seasons.at(-1)!.clans.find((c) => c.tag === OUR_CLAN)!.roster.map((m) => m.tag);
const flags = computeFlags(ds, model, computePlayerSummaries(ds, model, { currentRoster: roster }));

const reviews: { season: string; si: number; review: WarReview }[] = [];
seasons.forEach((s, si) => {
  for (const w of [...s.wars].sort((a, b) => a.round - b.round)) {
    if (!sidesFor(w, OUR_CLAN) || (w.state !== 'warEnded' && w.state !== 'inWar')) continue;
    reviews.push({ season: s.id, si, review: reviewWar(w, OUR_CLAN, model, { seasonIndex: si }) });
  }
});
const find = (season: string, round: number) => reviews.find((r) => r.season === season && r.review.round === round)!.review;

describe('war review ↔ flags (real data)', () => {
  it("'overreach' tags in the flag window are exactly the overreach_fail flags", () => {
    const tagged = reviews
      .filter((r) => r.si >= latest.index - 2)
      .flatMap((r) => r.review.attacks.filter((a) => a.tags.includes('overreach')).map((a) => a.attackId))
      .sort();
    const flagged = flags
      .filter((f) => f.kind === 'overreach_fail')
      .map((f) => f.attackId!)
      .sort();
    expect(tagged).toEqual(flagged);
    expect(tagged.length).toBeGreaterThan(0);
  });

  it('a forced last pick is not an overreach; neither is a reach at odds the calibrated rule accepts', () => {
    // Clearly, 2026-10-02 R7: our 15th and last hit, #2 the only untouched base.
    const r7 = find('2026-10-02', 7).attacks.find((a) => a.attackId === '#8QLJGY2GR:29')!;
    expect(r7.tags).not.toContain('overreach');
    expect(r7.regret).toBe(0);
    // sonhaha, 2026-11-02 R5: #13 → #2 at 74% (the TH18 environment was 79%): not a risky pick.
    const r5 = find('2026-11-02', 5);
    expect(r5.attacks.find((a) => a.attackerName === 'sonhaha')!.tags).not.toContain('overreach');
    expect(r5.insights.some((s) => s.startsWith('Overreach without a triple: sonhaha'))).toBe(false);
  });

  it('"anchor" only at/above the top-hitter bar in that war’s season — the same rating the sentence shows', () => {
    let checked = 0;
    let anchors = 0;
    for (const { review, si } of reviews) {
      for (const line of review.insights) {
        const m = /^\u2068(.+?)\u2069 \(#\d+, (anchor|our highest-rated hitter), rated (\d+)%\)/.exec(line);
        if (!m) continue;
        const player = review.attacks.find((a) => a.attackerName === m[1]);
        if (!player) continue;
        const th = ds.attacks.find((a) => a.id === player.attackId)!.attackerTH;
        const seasonRating = model.rating(player.attackerTag, th, si).xTriple;
        checked++;
        if (m[2] === 'anchor') anchors++;
        expect(m[2] === 'anchor', line).toBe(seasonRating >= 0.8);
        expect(Number(m[3]), line).toBe(Math.round(seasonRating * 100));
        // Nobody is called an anchor below the bar, and nobody at it is left out.
        if (Number(m[3]) < 80) expect(m[2], line).toBe('our highest-rated hitter');
      }
    }
    expect(checked).toBeGreaterThan(200);
    expect(anchors).toBeGreaterThan(20);
    expect(reviews.some(({ review }) => review.insights.some((s) => /top hitter at|attacked \d+(st|nd|rd|th) of \d+|P\(3★\)|1:1/.test(s)))).toBe(false);
    // 2023-09 R1: Mattada at the 2023 environment, not today's 77%.
    expect(find('2023-09', 1).insights.some((s) => /^\u2068Mattada\u2069 \(#7, our highest-rated hitter, rated 1\d%\)/.test(s))).toBe(true);
  });

  it('"what the best plan had instead" never names a 3★ hit, never repeats a base, and stops clustering on the bottom', () => {
    let listed = 0;
    let bottom3 = 0;
    for (const { review } of reviews) {
      const line = review.insights.find((s) => s.startsWith('What the best plan had instead'));
      expect(review.insights.some((s) => s.startsWith('Costliest'))).toBe(false);
      if (!line) continue;
      const named = review.attacks.filter((a) => line.includes(`${iso(a.attackerName)} (#${a.attackerRank}) took #${a.defenderRank}`));
      expect(named.length).toBeGreaterThan(0);
      const alts = named.map((a) => a.bestAlt!.defenderRank);
      expect(new Set(alts).size).toBe(alts.length);
      for (const a of named) {
        expect(a.stars).toBeLessThan(3);
        expect(a.regret).toBeGreaterThanOrEqual(0.15);
        listed++;
        if (a.bestAlt!.defenderRank > 12) bottom3++;
      }
    }
    expect(listed).toBeGreaterThan(0);
    expect(bottom3).toBeLessThan(listed); // was 87 of 88 with the per-attacker "best base"
    // The perfect 45★ war (2026-12-01 R2) blames nobody.
    expect(find('2026-12-01', 2).insights[0]).toMatch(/^Perfect war: 15\/15 3★\./);
  });
});
