/**
 * War plan: reservations (premium, backups, release time), attack waves, freebies and the medal tie-break.
 */
import { describe, expect, it } from 'vitest';
import type { RatingModel, WarPlan } from '../../src/core/analytics/types';
import { createBaselineModel, fitBaselineModel, type BaselineParams } from '../../src/core/model/baseline';
import { FULL_MEDAL_STARS } from '../../src/core/planner/lineup';
import {
  buildWarPlan,
  MEDAL_MAX_COST,
  MEDAL_TIE_BONUS,
  RELEASE_BEFORE_END_MS,
  RESERVE_PREMIUM,
  TOP_HITTER_XTRIPLE,
} from '../../src/core/planner/plan';
import { baseDifficulty, expectedStars, lineupSize, matchupFor } from '../../src/core/planner/state';
import { isolateName as iso } from '../../src/core/text';
import type { Attack, Tag, War, WarMember, WarSide } from '../../src/core/types';
import { loadDataset, OUR_CLAN } from '../helpers/data';

const NOW = '2026-12-08T00:00:00.000Z';
const END = '2026-12-09T01:10:14.000Z';
const THEM = '#2THEM';

const baseParams = fitBaselineModel(loadDataset().attacks, { fittedAt: NOW });
/** Real baseline model plus synthetic attackers with fixed skill shifts. */
function modelWith(deltas: Record<Tag, number>): RatingModel {
  const attackers: BaselineParams['attackers'] = { ...baseParams.attackers };
  for (const [tag, delta] of Object.entries(deltas)) attackers[tag] = { delta, sd: 0.15, n: 200, nEff: 80, th: 19 };
  return createBaselineModel({ ...baseParams, attackers });
}

function member(tag: Tag, th: number, rank: number, attacks: Omit<Attack, 'attackerTag'>[] = []): WarMember {
  return { tag, name: tag.slice(1), th, mapPosition: rank * 2, rank, attacks: attacks.map((a) => ({ ...a, attackerTag: tag })) };
}

function side(tag: Tag, members: WarMember[]): WarSide {
  const best = new Map<Tag, number>();
  for (const m of members) for (const a of m.attacks) best.set(a.defenderTag, Math.max(best.get(a.defenderTag) ?? 0, a.stars));
  const stars = [...best.values()].reduce((s, x) => s + x, 0);
  const attacksUsed = members.reduce((s, m) => s + m.attacks.length, 0);
  return { tag, name: tag === OUR_CLAN ? 'Reddit Alpha' : 'Opponent', stars, destruction: 0, attacksUsed, members };
}

function makeWar(us: WarMember[], them: WarMember[], state: War['state'], endTime: string | null = END): War {
  const war: War = {
    warTag: '#WAR2',
    season: '2026-12-01',
    round: 7,
    state,
    teamSize: Math.max(us.length, them.length),
    attacksPerMember: 1,
    sides: [side(OUR_CLAN, us), side(THEM, them)],
  };
  if (endTime) war.endTime = endTime;
  return war;
}

const hit = (defenderTag: Tag, stars: number, order: number) => ({ defenderTag, stars, destruction: stars === 3 ? 100 : 60, order, duration: 150 });

/** Baseline-model skill shift at which a synthetic attacker's rating xTriple reaches the top-hitter cut. */
function topHitterDelta(): number {
  const logit = (p: number) => Math.log(p / (1 - p));
  return logit(TOP_HITTER_XTRIPLE) - logit(baseParams.cells['0|1']![2]);
}

/** P(3★) of `attackerTag` on `defenderTag` in `war`, straight from the model (first hit). */
function p3(model: RatingModel, war: War, attackerTag: Tag, defenderTag: Tag): number {
  const size = lineupSize(war, war.sides[0], war.sides[1]);
  const a = war.sides[0].members.find((m) => m.tag === attackerTag)!;
  const d = war.sides[1].members.find((m) => m.tag === defenderTag)!;
  return model.predict(matchupFor(a, d, size, 0))[3];
}

// ── Synthetic 15v15: one perfect attacker; the enemy has TH19s at #1–#12 and three TH18s at the bottom. ──
const ourTags = Array.from({ length: 15 }, (_, i) => (i === 7 ? '#PERFECT' : `#SUP${i + 1}`));
/** Support hitters span xTriple ≈ 0.5–0.72 (all below the 0.80 top-hitter cut); PERFECT is ~100%. */
const deltas: Record<Tag, number> = Object.fromEntries(ourTags.map((t, i) => [t, t === '#PERFECT' ? 9 : -0.9 + i * 0.07]));
const model = modelWith(deltas);
const enemyTH = (rank: number) => (rank >= 13 ? 18 : 19);
const enemy = () => Array.from({ length: 15 }, (_, i) => member(`#E${i + 1}`, enemyTH(i + 1), i + 1));
const ours = (attacks: Record<Tag, Omit<Attack, 'attackerTag'>[]> = {}) => ourTags.map((t, i) => member(t, 19, i + 1, attacks[t] ?? []));

describe('buildWarPlan — one perfect attacker, three enemy TH18s (preparation)', () => {
  const war = makeWar(ours(), enemy(), 'preparation');
  const plan = buildWarPlan(war, OUR_CLAN, model, { generatedAt: NOW });
  const perfect = plan.rows.find((r) => r.attackerTag === '#PERFECT')!;

  it('has only one top hitter in the lineup (sanity)', () => {
    expect(ourTags.filter((t) => model.rating(t, 19).xTriple >= TOP_HITTER_XTRIPLE)).toEqual(['#PERFECT']);
  });

  it('reserves a hard TH19 base for the perfect attacker in wave 1, first in sequence, with a named backup', () => {
    expect(perfect).toMatchObject({ sequence: 1, wave: 1, reserved: true, defenderTH: 19, slot: 1 });
    const size = lineupSize(war, war.sides[0], war.sides[1]);
    const difficulty = (d: WarMember) => baseDifficulty(model, war.sides[0].members, d, size);
    const hardestTH19 = Math.min(...war.sides[1].members.filter((d) => d.th === 19).map(difficulty));
    expect(difficulty(war.sides[1].members.find((d) => d.tag === perfect.defenderTag)!)).toBeCloseTo(hardestTH19, 12);
    expect(perfect.premium!).toBeGreaterThanOrEqual(RESERVE_PREMIUM);
    expect(perfect.backupTag).toBeDefined();
    expect(perfect.backupTag).not.toBe('#PERFECT');
    expect(perfect.backupName).toBe(perfect.backupTag!.slice(1));
    // Names inside notes are bidi-isolated (FSI … PDI); the name fields stay plain.
    expect(perfect.note).toBe(`Reserved for you until 23:10 UTC · backup: ${iso(perfect.backupName!)} — hit early`);
  });

  it('names as backup the best other (non-reserved) attacker on that base', () => {
    const others = ourTags.filter((t) => t !== '#PERFECT');
    const best = others.reduce((b, t) => (p3(model, war, t, perfect.defenderTag) > p3(model, war, b, perfect.defenderTag) ? t : b));
    expect(perfect.backupTag).toBe(best);
  });

  it('sends the three TH18 freebies to support hitters in wave 1, right after the anchor', () => {
    const th18 = plan.rows.filter((r) => r.defenderTH === 18);
    expect(th18.map((r) => r.sequence).sort((a, b) => a - b)).toEqual([2, 3, 4]);
    for (const r of th18) {
      expect(r.wave).toBe(1);
      expect(r.reserved).toBe(false);
      expect(model.rating(r.attackerTag, 19).xTriple).toBeLessThan(TOP_HITTER_XTRIPLE);
      expect(r.backupTag).toBeUndefined();
    }
    expect(
      plan.notes.some((n) => /^TH18 freebies: #13 \u2068SUP\d+\u2069, #14 \u2068SUP\d+\u2069 and #15 \u2068SUP\d+\u2069 — wave 1, so no top hitter ends up on them$/.test(n)),
    ).toBe(true);
  });

  it('puts everyone else in wave 2 on the remaining TH19s; sequence follows the waves', () => {
    expect(plan.rows.map((r) => r.sequence)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(plan.rows.slice(4, 14).every((r) => r.wave === 2 && r.defenderTH === 19 && !r.reserved)).toBe(true);
    const waves = plan.rows.map((r) => r.wave!);
    expect(waves).toEqual([...waves].sort((a, b) => a - b));
  });

  it('the named backup holds their own hit until the release time (one attack each: otherwise they could not take over)', () => {
    const own = plan.rows.find((r) => r.attackerTag === perfect.backupTag)!;
    expect(own).toMatchObject({ sequence: 15, wave: 3, reserved: false });
    expect(own.backupFor).toEqual({ defenderTag: perfect.defenderTag, defenderRank: perfect.defenderRank, attackerTag: '#PERFECT', attackerName: 'PERFECT' });
    expect(own.note).toBe(
      `Backup for #${perfect.defenderRank} (${iso('PERFECT')}): hold your hit until 23:10 UTC — if #${perfect.defenderRank} is still open then, take it; otherwise hit #${own.defenderRank}`,
    );
  });

  it('says how hard the reserved base is within their whole lineup', () => {
    expect(perfect.hardness).toBe(1);
    expect(perfect.avgPTriple!).toBeGreaterThan(0);
    expect(plan.notes.find((n) => n.startsWith('Reserved: '))).toContain(`— #${perfect.defenderRank} is their hardest base, `);
  });

  it('computes premium = own P(3★) − best other remaining attacker’s P(3★) on the same base', () => {
    for (const r of plan.rows) {
      const bestOther = Math.max(...ourTags.filter((t) => t !== r.attackerTag).map((t) => p3(model, war, t, r.defenderTag)));
      expect(r.premium).toBeCloseTo(r.pTriple - bestOther, 12);
      expect(r.reserved).toBe(r.attackerTag === '#PERFECT');
    }
  });

  it('sets releaseAt = war end − 2h and explains the hold, the reminder and the re-plan rule', () => {
    expect(plan.releaseAt).toBe('2026-12-08T23:10:14.000Z');
    expect(Date.parse(END) - Date.parse(plan.releaseAt!)).toBe(RELEASE_BEFORE_END_MS);
    const reserved = plan.notes.find((n) => n.startsWith(`Reserved: #1 for ${iso('PERFECT')}`))!;
    expect(reserved).toContain(`(backup ${iso(perfect.backupName!)})`);
    expect(reserved).toContain('Reserved bases are held until 23:10 UTC (2h before the end), then the named backup takes them');
    expect(reserved).toContain('backups hold their own hit until then');
    expect(reserved).toContain('remind anchors at 21:10 UTC');
    expect(plan.notes.some((n) => n.includes('Re-run /cwl plan after any failed hit'))).toBe(true);
    expect(plan.notes.length).toBeLessThanOrEqual(6);
  });

  it('omits releaseAt and keeps a generic hold rule when the war end is unknown', () => {
    const noEnd = buildWarPlan(makeWar(ours(), enemy(), 'preparation', null), OUR_CLAN, model, { generatedAt: NOW });
    expect(noEnd.releaseAt).toBeUndefined();
    expect(noEnd.rows.map((r) => [r.attackerTag, r.defenderTag, r.reserved])).toEqual(plan.rows.map((r) => [r.attackerTag, r.defenderTag, r.reserved]));
    expect(noEnd.notes.some((n) => n.includes('Reserved bases are held until 2h before the end, then the named backup takes them'))).toBe(true);
    expect(noEnd.rows[0]!.note).toBe(`Reserved for you · backup: ${iso(perfect.backupName!)} — hit early`);
  });

  it('does not change the assignment or the expected stars (annotations only)', () => {
    const sum = plan.rows.reduce((s, r) => s + r.expectedNewStars, 0);
    expect(plan.expectedFinalStars).toBeCloseTo(sum, 9);
  });
});

describe('buildWarPlan — several anchors', () => {
  const tags = ['#A1', '#A2', '#A3', '#S4', '#S5', '#S6', '#S7', '#S8'];
  const m = modelWith({ '#A1': 1.6, '#A2': 1.3, '#A3': 1.0, '#S4': 0.3, '#S5': 0.1, '#S6': -0.1, '#S7': -0.4, '#S8': -0.6 });
  const war = makeWar(
    tags.map((t, i) => member(t, 19, i + 1)),
    Array.from({ length: 8 }, (_, i) => member(`#E${i + 1}`, i >= 6 ? 18 : 19, i + 1)),
    'preparation',
  );
  const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });

  it('reserves every top hitter on a same-TH base, anchors first, each with a distinct non-reserved backup', () => {
    const reserved = plan.rows.filter((r) => r.reserved);
    expect(reserved.map((r) => r.attackerTag).sort()).toEqual(['#A1', '#A2', '#A3']);
    expect(plan.rows.slice(0, 3).every((r) => r.reserved && r.wave === 1)).toBe(true);
    const backups = reserved.map((r) => r.backupTag!);
    expect(new Set(backups).size).toBe(3);
    expect(backups.every((t) => t.startsWith('#S'))).toBe(true);
    // Every backup's own row waits for the release (wave 3, last, with the hold note).
    for (const r of reserved) {
      const own = plan.rows.find((x) => x.attackerTag === r.backupTag)!;
      expect(own).toMatchObject({ wave: 3, backupFor: { defenderTag: r.defenderTag, attackerTag: r.attackerTag } });
      expect(own.note!.startsWith(`Backup for #${r.defenderRank} (${iso(r.attackerName)}): hold your hit until 23:10 UTC`)).toBe(true);
    }
    expect(plan.rows.slice(-3).every((r) => r.backupFor)).toBe(true);
    // The hardest reserved base gets the best backup available for it.
    const first = reserved[0]!;
    const best = ['#S4', '#S5', '#S6', '#S7', '#S8'].reduce((b, t) => (p3(m, war, t, first.defenderTag) > p3(m, war, b, first.defenderTag) ? t : b));
    expect(first.backupTag).toBe(best);
  });

  it('lists the reservations with their backups in one note', () => {
    const note = plan.notes.find((n) => n.startsWith('Reserved: '))!;
    for (const r of plan.rows.filter((x) => x.reserved)) expect(note).toContain(`#${r.defenderRank} for ${iso(r.attackerName)} (backup ${iso(r.backupName!)})`);
  });
});

describe('buildWarPlan — live re-plan keeps reservations only for remaining attackers', () => {
  const strongDeltas = { ...deltas, '#SUP15': 1.2 }; // a second top hitter
  const m = modelWith(strongDeltas);

  it('keeps the perfect attacker’s reservation while they still have an attack; backups are remaining attackers', () => {
    const war = makeWar(ours({ '#SUP1': [hit('#E13', 3, 1)], '#SUP2': [hit('#E6', 2, 2)] }), enemy(), 'inWar');
    const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });
    const remaining = new Set(ourTags.filter((t) => t !== '#SUP1' && t !== '#SUP2'));
    expect(plan.rows).toHaveLength(13);
    expect(plan.rows.every((r) => remaining.has(r.attackerTag))).toBe(true);
    expect(plan.rows[0]).toMatchObject({ attackerTag: '#PERFECT', reserved: true, wave: 1 });
    const reserved = plan.rows.filter((r) => r.reserved);
    expect(reserved.map((r) => r.attackerTag).sort()).toEqual(['#PERFECT', '#SUP15']);
    for (const r of reserved) expect(remaining.has(r.backupTag!)).toBe(true);
    // The 2★ base is a cleanup: wave 3 unless a reserved anchor holds it.
    for (const r of plan.rows.filter((x) => x.currentStars > 0 && !x.reserved)) expect(r.wave).toBe(3);
  });

  it('drops the reservation once the anchor has attacked; nobody gone is named as a backup', () => {
    const war = makeWar(ours({ '#PERFECT': [hit('#E1', 3, 1)] }), enemy(), 'inWar');
    const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });
    expect(plan.rows.some((r) => r.attackerTag === '#PERFECT' || r.backupTag === '#PERFECT')).toBe(false);
    const reserved = plan.rows.filter((r) => r.reserved);
    expect(reserved.map((r) => r.attackerTag)).toEqual(['#SUP15']);
    expect(reserved[0]!.sequence).toBe(1);
    expect(reserved[0]!.backupTag).not.toBe('#SUP15');
    expect(plan.notes.some((n) => n.startsWith('Reserved: ') && n.includes('SUP15') && !n.includes('PERFECT'))).toBe(true);
  });

  it('once the release time has passed: each held base goes to its named backup now, the anchor takes the backup’s base', () => {
    const war = makeWar(ours({ '#SUP1': [hit('#E13', 3, 1)] }), enemy(), 'inWar');
    const before = buildWarPlan(war, OUR_CLAN, m, { generatedAt: '2026-12-08T12:00:00.000Z' });
    const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: '2026-12-08T23:45:00.000Z' });
    expect(plan.releaseAt).toBe('2026-12-08T23:10:14.000Z');
    const held = before.rows.filter((r) => r.reserved);
    expect(held.map((r) => r.attackerTag).sort()).toEqual(['#PERFECT', '#SUP15']);
    // No reservations, backups or "hit early"; nobody on two rows; every attacker and every open base exactly once.
    expect(plan.rows.some((r) => r.reserved || r.backupTag || r.backupFor)).toBe(false);
    expect(plan.rows.some((r) => /hit early/.test(r.note ?? ''))).toBe(false);
    expect(plan.rows).toHaveLength(before.rows.length);
    expect(new Set(plan.rows.map((r) => r.attackerTag)).size).toBe(plan.rows.length);
    expect(new Set(plan.rows.map((r) => r.defenderTag)).size).toBe(plan.rows.length);
    for (const h of held) {
      // The named backup takes the held base now, first ("take #X now")…
      const taker = plan.rows.find((r) => r.defenderTag === h.defenderTag)!;
      expect(taker.attackerTag).toBe(h.backupTag);
      expect(taker).toMatchObject({ wave: 1, takesOverFrom: { attackerTag: h.attackerTag, attackerName: h.attackerName } });
      expect(taker.note).toBe(`Take #${h.defenderRank} now — it was held for ${iso(h.attackerName)} until 23:10 UTC`);
      // …and the anchor, if they still attack, takes the backup's own base: a swap.
      const backupOwn = before.rows.find((r) => r.attackerTag === h.backupTag)!;
      const anchor = plan.rows.find((r) => r.attackerTag === h.attackerTag)!;
      expect(anchor.defenderTag).toBe(backupOwn.defenderTag);
      expect(anchor.note).toBe(
        `Your hold on #${h.defenderRank} lapsed at 23:10 UTC — ${iso(h.backupName!)} takes it now; if you still attack, take #${anchor.defenderRank} instead`,
      );
      expect(anchor.wave).toBe(3);
    }
    // Everyone else keeps their base.
    const moved = new Set(held.flatMap((h) => [h.attackerTag, h.backupTag!]));
    for (const r of before.rows.filter((x) => !moved.has(x.attackerTag))) {
      expect(plan.rows.find((x) => x.attackerTag === r.attackerTag)!.defenderTag, r.attackerName).toBe(r.defenderTag);
    }
    expect(plan.rows.slice(0, 2).every((r) => r.takesOverFrom)).toBe(true);
    expect(plan.rows.slice(-2).map((r) => r.attackerTag).sort()).toEqual(['#PERFECT', '#SUP15']);
    expect(plan.notes.some((n) => n.startsWith('Reservations lapsed at 23:10 UTC (2h before the end): the named backups take the held bases now — #'))).toBe(true);
    expect(plan.rows.reduce((s, r) => s + r.expectedNewStars, 0) + 3).toBeCloseTo(plan.expectedFinalStars, 9);
  });

  it('after the release, the plan has the same rows the bot gets by re-dealing the plan from before it', async () => {
    const { resolveLapsedReservations } = await import('../../src/worker/handlers/plan');
    const war = makeWar(ours({ '#SUP1': [hit('#E13', 3, 1)] }), enemy(), 'inWar');
    const before = buildWarPlan(war, OUR_CLAN, m, { generatedAt: '2026-12-08T12:00:00.000Z' });
    const after = buildWarPlan(war, OUR_CLAN, m, { generatedAt: '2026-12-08T23:45:00.000Z' });
    const redealt = resolveLapsedReservations(before, new Date('2026-12-08T23:45:00.000Z')).plan;
    const pairs = (p: WarPlan) => p.rows.map((r) => `${r.attackerTag}→${r.defenderTag}`).sort();
    expect(pairs(after)).toEqual(pairs(redealt));
    // The bot leaves a plan made after the release as it is (nothing reserved any more).
    expect(resolveLapsedReservations(after, new Date('2026-12-08T23:50:00.000Z')).plan).toBe(after);
  });

  it('a held base whose backup is not free stays with its anchor: hit it now, anyone free may take it', () => {
    // Two attackers left, both anchors, on the two TH19s left (#1, #2): each one's backup is the other anchor, so
    // nobody is free to take over.
    const others = ourTags.filter((t) => t !== '#PERFECT' && t !== '#SUP15');
    const war = makeWar(ours(Object.fromEntries(others.map((t, i) => [t, [hit(`#E${i + 3}`, 3, i + 1)]]))), enemy(), 'inWar');
    const before = buildWarPlan(war, OUR_CLAN, m, { generatedAt: '2026-12-08T12:00:00.000Z' });
    expect(before.rows.filter((r) => r.reserved).map((r) => r.attackerTag).sort()).toEqual(['#PERFECT', '#SUP15']);
    const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: '2026-12-08T23:45:00.000Z' });
    expect(plan.rows.map((r) => `${r.attackerTag}→${r.defenderTag}`).sort()).toEqual(before.rows.map((r) => `${r.attackerTag}→${r.defenderTag}`).sort());
    expect(plan.rows.every((r) => !r.reserved && !r.takesOverFrom && r.wave === 1)).toBe(true);
    for (const r of plan.rows) expect(r.note).toBe(`Your hold on #${r.defenderRank} lapsed at 23:10 UTC — no backup is free for it: hit it now (anyone free may take it)`);
    expect(plan.notes.find((n) => n.startsWith('Reservations lapsed'))).toMatch(/: no backup is free for #\d+ \(.+\) and #\d+ \(.+\), so they are open to anyone free\.$/);
  });

  it('reminds the anchors to hit now once the reminder time (end − 4h) has passed', () => {
    const war = makeWar(ours({ '#SUP1': [hit('#E13', 3, 1)] }), enemy(), 'inWar');
    const plan = buildWarPlan(war, OUR_CLAN, m, { generatedAt: '2026-12-08T21:30:00.000Z' });
    const reserved = plan.rows.filter((r) => r.reserved);
    expect(reserved.length).toBe(2);
    for (const r of reserved) expect(r.note).toMatch(/ — hit now$/);
  });

  it('leaves a top hitter on a freebie only when nothing harder is open — in wave 3, unreserved', () => {
    // Three TH19s already tripled; only the three TH18s are open for a top hitter and two near-equal support hitters.
    const cut = topHitterDelta();
    const m3 = modelWith({ '#T': cut + 0.17, '#S1': cut - 0.13, '#S2': cut - 0.18, '#D1': 0, '#D2': 0, '#D3': 0 });
    const us = [
      member('#T', 19, 1),
      member('#S1', 19, 2),
      member('#S2', 19, 3),
      member('#D1', 19, 4, [hit('#E1', 3, 1)]),
      member('#D2', 19, 5, [hit('#E2', 3, 2)]),
      member('#D3', 19, 6, [hit('#E3', 3, 3)]),
    ];
    const war = makeWar(us, Array.from({ length: 6 }, (_, i) => member(`#E${i + 1}`, i >= 3 ? 18 : 19, i + 1)), 'inWar');
    const plan = buildWarPlan(war, OUR_CLAN, m3, { generatedAt: NOW });
    expect(m3.rating('#T', 19).xTriple).toBeGreaterThanOrEqual(TOP_HITTER_XTRIPLE);
    expect(plan.rows.map((r) => r.defenderTH)).toEqual([18, 18, 18]);
    const top = plan.rows.find((r) => r.attackerTag === '#T')!;
    expect(top.premium!).toBeLessThan(RESERVE_PREMIUM);
    expect(top).toMatchObject({ wave: 3, reserved: false, sequence: 3 });
    expect(plan.rows.filter((r) => r.attackerTag !== '#T').every((r) => r.wave === 1 && !r.reserved)).toBe(true);
    expect(plan.notes.some((n) => n.includes(`${iso('T')} (top hitter) only in wave 3, once nothing harder is open`))).toBe(true);
  });

  it('still reserves a freebie for an attacker far better there than anyone else (premium ≥ 0.08)', () => {
    const done = Object.fromEntries(
      ourTags.filter((t) => !['#PERFECT', '#SUP3', '#SUP4'].includes(t)).map((t, i) => [t, [hit(`#E${i + 1}`, 3, i + 1)]]),
    );
    const plan = buildWarPlan(makeWar(ours(done), enemy(), 'inWar'), OUR_CLAN, m, { generatedAt: NOW });
    const top = plan.rows.find((r) => r.attackerTag === '#PERFECT')!;
    expect(top.defenderTH).toBe(18);
    expect(top.premium!).toBeGreaterThanOrEqual(RESERVE_PREMIUM);
    expect(top).toMatchObject({ reserved: true, wave: 1, sequence: 1 });
  });
});

// ── Medal tie-break ──

/** Seeded PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function permutations(n: number): number[][] {
  if (n === 0) return [[]];
  return permutations(n - 1).flatMap((p) => Array.from({ length: n }, (_, i) => [...p.slice(0, i), n - 1, ...p.slice(i)]));
}

const freebieHolder = (plan: WarPlan) => plan.rows.find((r) => r.defenderTH === 18)!.attackerTag;

describe('buildWarPlan — medal tie-break on freebies', () => {
  // 5v5: one top hitter, four support hitters; the enemy has four TH19s and one TH18 (#5).
  const tags = ['#T', '#S1', '#S2', '#S3', '#S4'];
  const them = Array.from({ length: 5 }, (_, i) => member(`#F${i + 1}`, i === 4 ? 18 : 19, i + 1));
  const war = makeWar(tags.map((t, i) => member(t, 19, i + 1)), them, 'preparation');
  const size = lineupSize(war, war.sides[0], war.sides[1]);
  const perms = permutations(5);

  it('gives a near-tied freebie (within 0.02 expected stars) to the player short of 8★', () => {
    const m = modelWith({ '#T': 2.5, '#S1': 0.2, '#S2': -0.3, '#S3': -0.6, '#S4': -0.6005 });
    const plain = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });
    const holder = freebieHolder(plain);
    expect(['#S3', '#S4']).toContain(holder);
    const other = holder === '#S3' ? '#S4' : '#S3';
    // Holder already has full medals, the near-identical other player doesn't → they swap.
    const stars = { '#T': 2, '#S1': 12, '#S2': 12, [holder]: 10, [other]: 3 };
    const medal = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW, starsThisSeason: stars });
    expect(freebieHolder(medal)).toBe(other);
    expect(Math.abs(plain.expectedFinalStars - medal.expectedFinalStars)).toBeLessThanOrEqual(MEDAL_TIE_BONUS);
    // Reported numbers stay the model's: pTriple/expected stars of each row are unbonused.
    for (const r of medal.rows) expect(r.pTriple).toBeCloseTo(p3(m, war, r.attackerTag, r.defenderTag), 12);
    // If the holder is the one short of medals, nothing changes.
    const same = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW, starsThisSeason: { ...stars, [holder]: 3, [other]: 10 } });
    expect(same.rows).toEqual(plain.rows);
  });

  it('matches brute force: flips exactly when a short-of-8★ support hitter on the freebie costs < 0.02 expected stars', () => {
    const rand = rng(7);
    let flipped = 0;
    let kept = 0;
    for (let trial = 0; trial < 40; trial++) {
      const d: Record<Tag, number> = { '#T': 2.5 };
      for (const t of tags.slice(1)) d[t] = -1 + rand() * 1.3;
      const m = modelWith(d);
      const stars: Record<Tag, number> = Object.fromEntries(tags.map((t) => [t, rand() < 0.5 ? 3 : 11]));
      const ev = tags.map((t) => them.map((f) => expectedStars(m.predict(matchupFor(war.sides[0].members.find((x) => x.tag === t)!, f, size, 0)))));
      const isShort = (a: number) => a > 0 && stars[tags[a]!]! < FULL_MEDAL_STARS && m.rating(tags[a]!, 19).xTriple < TOP_HITTER_XTRIPLE;
      let best = -Infinity;
      let bestShort = -Infinity;
      for (const p of perms) {
        // p[a] = base index of attacker a; base 4 is the freebie.
        const v = p.reduce((s, b, a) => s + ev[a]![b]!, 0);
        best = Math.max(best, v);
        if (isShort(p.indexOf(4))) bestShort = Math.max(bestShort, v);
      }
      const medal = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW, starsThisSeason: stars });
      const gap = best - bestShort;
      if (Math.abs(gap - MEDAL_TIE_BONUS) < 1e-5 || !Number.isFinite(gap) || gap < 1e-9) continue; // boundary, impossible, or already a tie
      if (gap < MEDAL_TIE_BONUS) {
        flipped++;
        expect(isShort(tags.indexOf(freebieHolder(medal)))).toBe(true);
        expect(medal.expectedFinalStars).toBeCloseTo(bestShort, 6);
      } else {
        kept++;
        expect(medal.expectedFinalStars).toBeCloseTo(best, 6);
      }
    }
    expect(flipped).toBeGreaterThan(0);
    expect(kept).toBeGreaterThan(0);
  });

  it('never gives the medal bonus to a top hitter (near-equal lineup straddling the top-hitter cut)', () => {
    const cut = topHitterDelta();
    const m = modelWith({ '#T': cut + 0.004, '#S1': cut - 0.004, '#S2': cut - 0.005, '#S3': cut - 0.006, '#S4': cut - 0.007 });
    expect(m.rating('#T', 19).xTriple).toBeGreaterThanOrEqual(TOP_HITTER_XTRIPLE);
    expect(m.rating('#S1', 19).xTriple).toBeLessThan(TOP_HITTER_XTRIPLE);
    const plain = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW });
    const holder = freebieHolder(plain);
    expect(holder).not.toBe('#T');
    // Only the top hitter is short of 8★: no bonus applies, the plan is unchanged.
    const full = { '#T': 0, '#S1': 20, '#S2': 20, '#S3': 20, '#S4': 20 };
    expect(buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW, starsThisSeason: full }).rows).toEqual(plain.rows);
    // Control: a short support hitter does take the (near-tied) freebie.
    const short = holder === '#S1' ? '#S2' : '#S1';
    const medal = buildWarPlan(war, OUR_CLAN, m, { generatedAt: NOW, starsThisSeason: { ...full, [short]: 0 } });
    expect(freebieHolder(medal)).toBe(short);
  });

  it('never costs more than 0.05 expected stars (random wars, many freebies, backup slots)', () => {
    const rand = rng(2026);
    for (let trial = 0; trial < 30; trial++) {
      const multiSlot = trial % 3 === 2;
      const nUs = multiSlot ? 4 + Math.floor(rand() * 4) : 15;
      const nThem = multiSlot ? 2 + Math.floor(rand() * 2) : 15;
      const nFree = multiSlot ? 1 : 2 + Math.floor(rand() * 4);
      const us = Array.from({ length: nUs }, (_, i) => `#R${i + 1}`);
      const m = modelWith(Object.fromEntries(us.map((t) => [t, -1.2 + rand() * 2.2])));
      const w = makeWar(
        us.map((t, i) => member(t, 19, i + 1)),
        Array.from({ length: nThem }, (_, i) => member(`#X${i + 1}`, i >= nThem - nFree ? 18 : 19, i + 1)),
        multiSlot ? 'inWar' : 'preparation',
      );
      const stars = Object.fromEntries(us.map((t) => [t, Math.floor(rand() * 14)]));
      const plain = buildWarPlan(w, OUR_CLAN, m, { generatedAt: NOW });
      const medal = buildWarPlan(w, OUR_CLAN, m, { generatedAt: NOW, starsThisSeason: stars });
      expect(plain.expectedFinalStars - medal.expectedFinalStars).toBeLessThanOrEqual(MEDAL_MAX_COST + 1e-9);
      expect(medal.rows).toHaveLength(plain.rows.length);
      const sum = medal.rows.reduce((s, r) => s + r.expectedNewStars, 0);
      expect(medal.expectedFinalStars).toBeCloseTo(sum, 9);
    }
  });
});
