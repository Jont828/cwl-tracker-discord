/**
 * /cwl plan rendering of the newer plan fields: attack waves (one embed field per wave, rows in sequence order),
 * reserved bases (🔒, skill premium, backup) and WarPlan.releaseAt (Discord timestamps), on fabricated plans —
 * plus plans without those fields (older snapshots) and an oversized plan that must still fit every limit.
 * Also: lapsed reservations re-dealt to their backups, the live plan using the pipeline's planner options, and the
 * no-plan fallback turning the opponent's TH mix into waves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanRow, WarPlan } from '../../src/core/analytics/types';
import type { RawCwlWar } from '../../src/core/coc-api-types';
import { createModel } from '../../src/core/model';
import { normalizeGroup } from '../../src/core/normalize';
import { buildWarPlan } from '../../src/core/planner/plan';
import { snapshotView } from '../../src/worker/handlers/common';
import {
  hardnessText,
  hasWaves,
  lapsedLine,
  livePlanOptions,
  opponentMix,
  parseTHCounts,
  planLiveWar,
  premiumText,
  renderPlan,
  reservationLine,
  resolveLapsedReservations,
  rowWave,
  takeoverLine,
  takeoverLines,
  waveRowText,
  type RowPredictor,
} from '../../src/worker/handlers/plan';
import { escapeMarkdown } from '../../src/worker/format';
import { clearLiveCache } from '../../src/worker/live';
import { clearSiteJsonCache } from '../../src/worker/site-data';
import {
  allText,
  CURRENT_SEASON,
  expectPhoneWidth,
  expectWithinLimits,
  fakeLiveApi,
  firstEmbed,
  LIVE_ENV,
  NOW,
  OUR_TAG,
  planRows,
  realData,
  runChecked,
  snapshotCopy,
  withCurrent,
} from './fixtures';

beforeEach(() => {
  clearLiveCache();
  clearSiteJsonCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Our round-6 war (battle day) from the fabricated official API, as the live loader normalizes it. */
function liveWar(raw: RawCwlWar) {
  const season = normalizeGroup(
    { state: 'inWar', season: '2026-12', clans: [], rounds: [{ warTags: ['#2PP'] }] },
    { source: 'official', fetchedAt: '2026-12-08T22:57:00.000Z', warsByTag: { '#2PP': raw } },
  );
  return season.wars[0]!;
}

/** War end 2026-12-09T01:10:20Z − 2h. */
const RELEASE = '2026-12-08T23:10:20.000Z';
const RELEASE_UNIX = Date.parse(RELEASE) / 1000;

type Attacker = [name: string, tag: string, rank: number];
const LORD: Attacker = ['Lord Thanatos', '#JPYJVQYG', 1];
const CIRI: Attacker = ['Ciribaski', '#L2J0J28L', 2];
const IKKYO: Attacker = ['Ikkyo', '#JC9J2YVR', 4];
const PAUL: Attacker = ['Paul', '#2Q082LLY', 14];
const SON: Attacker = ['sonhaha', '#20GVJCYPV', 15];

function row(sequence: number, [attackerName, attackerTag, attackerRank]: Attacker, defenderRank: number, defenderTH: number, pTriple: number, extra: Partial<PlanRow> = {}): PlanRow {
  return {
    attackerTag,
    attackerName,
    attackerRank,
    attackerTH: 19,
    defenderTag: `#D${defenderRank}`,
    defenderName: `Base ${defenderRank}`,
    defenderRank,
    defenderTH,
    currentStars: 0,
    pTriple,
    expectedNewStars: 2 + pTriple,
    sequence,
    ...extra,
  };
}

/** Round 6 on battle day: 9 attacks left in three waves; #1 reserved for Lord Thanatos (backup Ciribaski). */
function wavePlan(overrides: Partial<WarPlan> = {}): WarPlan {
  return {
    warTag: '#R6',
    season: CURRENT_SEASON,
    round: 6,
    state: 'inWar',
    opponent: { tag: '#2CYQGLVQU', name: 'Asya Hunları' },
    generatedAt: '2026-12-08T22:45:00.000Z',
    ourStars: 15,
    theirStars: 18,
    attacksLeft: 9,
    releaseAt: RELEASE,
    expectedFinalStars: 39.8,
    rows: [
      // Deliberately out of order: rendering sorts by wave, then sequence.
      row(4, CIRI, 4, 19, 0.81, { wave: 2, reserved: true, backupTag: IKKYO[1] }),
      row(1, LORD, 1, 19, 0.72, { wave: 1, reserved: true, backupTag: CIRI[1], backupName: CIRI[0], premium: 0.18, note: 'Top base — hit early' }),
      row(2, PAUL, 13, 18, 0.87, { wave: 1, note: 'TH18 freebie — support hitter, go early' }),
      row(3, SON, 15, 18, 0.86, { wave: 1 }),
      row(5, IKKYO, 5, 19, 0.8, { wave: 2 }),
      row(6, ['Bench Warmer', '#LQ0GRJCU', 9], 9, 19, 0.7, { wave: 3 }),
      row(7, ['Captain Hook', '#9VGPL8QJ', 10], 10, 19, 0.68, { wave: 3 }),
      row(8, ['Old Timer', '#9VGPL8QX', 11], 11, 19, 0.66, { wave: 3 }),
      row(9, ['Late Joiner', '#9VGPL8QY', 12], 12, 19, 0.64),
    ],
    openBases: [
      { defenderTag: '#D1', name: 'Base 1', rank: 1, th: 19, currentStars: 1, bestAttacker: 'Lord Thanatos', bestPTriple: 0.72 },
      { defenderTag: '#D4', name: 'Base 4', rank: 4, th: 19, currentStars: 0, bestAttacker: 'Ciribaski', bestPTriple: 0.81 },
    ],
    notes: ['Live: 15★ now, 9 attacks left, 9 bases open — expected finish ≈ 39.8★', 'Reserve #1 for Lord Thanatos until 2h before the end, then Ciribaski takes it'],
    ...overrides,
  };
}

const render = (plan: WarPlan, now: Date = NOW) =>
  renderPlan(plan, { siteUrl: 'https://example.test/cwl/', linkSeason: CURRENT_SEASON, footerText: 'Updated 12m ago · Data: ClashKing + CoC API', sourceLine: 'Plan from the last data update.', now });

describe('plan with waves and reservations', () => {
  it('groups rows by wave in sequence order, one field per wave, then notes and open bases', () => {
    const payload = render(wavePlan());
    expectWithinLimits(payload);
    expectPhoneWidth(payload);
    const embed = firstEmbed(payload);
    expect(embed.fields!.map((f) => f.name)).toEqual(['Wave 1 — go early (3)', 'Wave 2 (2)', 'Wave 3 (4)', 'Notes', 'Open bases (2)']);
    const seqs = (name: string) =>
      embed.fields!.find((f) => f.name.startsWith(name))!.value.split('\n').filter((l) => /^\d+\\\. /.test(l)).map((l) => Number.parseInt(l, 10));
    expect(seqs('Wave 1')).toEqual([1, 2, 3]);
    expect(seqs('Wave 2')).toEqual([4, 5]);
    // A row without a wave in a plan that has waves counts as wave 3.
    expect(seqs('Wave 3')).toEqual([6, 7, 8, 9]);
    // The rows aren't in the description any more; every row is shown exactly once.
    expect(embed.description).not.toMatch(/^\d+\\?\. /m);
    expect(planRows(embed).map((r) => Number.parseInt(r, 10))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(embed.fields!.find((f) => f.name === 'Notes')!.value).toContain('• Reserve #1 for Lord Thanatos');
  });

  it('marks a reserved base with 🔒, its skill premium and backup; escapes the number so Discord keeps it', () => {
    const embed = firstEmbed(render(wavePlan()));
    const wave1 = embed.fields!.find((f) => f.name.startsWith('Wave 1'))!.value.split('\n');
    // The structured premium/backup (and the release time in the description) replace the planner's note.
    expect(wave1[0]).toBe('1\\. 🔒 **Lord Thanatos** (#1) → #1 TH19 · 72% · +2.7★');
    expect(wave1[1]).toBe('↳ 18 points better than anyone else · backup: **Ciribaski**');
    expect(wave1[2]).toBe('2\\. **Paul** (#14) → #13 TH18 · 87% · +2.9★ — *TH18 freebie — support hitter, go early*');
    // Backup given by tag only: the name comes from the plan's rows; no premium → just the backup.
    const wave2 = embed.fields!.find((f) => f.name.startsWith('Wave 2'))!.value.split('\n');
    expect(wave2[0]).toMatch(/^4\\\. 🔒 \*\*Ciribaski\*\* \(#2\) → #4 TH19/);
    expect(wave2[1]).toBe('↳ backup: **Ikkyo**');
  });

  it('says until when reservations hold (clock time + relative), and that they lapsed once past', () => {
    const before = firstEmbed(render(wavePlan())).description!;
    expect(before).toContain(`🔒 = base held for that hitter until <t:${RELEASE_UNIX}:t> (<t:${RELEASE_UNIX}:R>); if it's still open then, the backup takes it.`);
    expect(before).toContain('Expected finish ≈ **39.8★**');
    // Once past, a plan made before the release is re-dealt (see 'lapsed reservations' below) and says to whom. Lord
    // Thanatos's backup is Ciribaski, who held a base herself: #1 is open to anyone; Ikkyo takes Ciribaski's #4.
    const afterEmbed = firstEmbed(render(wavePlan(), new Date('2026-12-08T23:30:00.000Z')));
    const after = afterEmbed.description!;
    expect(after).toContain('🔓 #1 is open to anyone now (held for Lord Thanatos until 23:10 UTC)\n🔓 **Ikkyo** takes #4 now (held for Ciribaski until 23:10 UTC)');
    expect(after).not.toContain('🔒');
    // The plan's "Reserve #1 … until 2h before the end" note is out of date by then.
    expect(afterEmbed.fields!.find((f) => f.name === 'Notes')!.value).not.toContain('Reserve #1');
    expect(reservationLine(RELEASE, new Date('2026-12-08T23:30:00.000Z'))).toBe(
      `🔓 Reservations lapsed <t:${RELEASE_UNIX}:R>: a 🔒 base that is still open goes to its backup now.`,
    );
    // No releaseAt: the legend still explains 🔒; no reserved row: no legend at all.
    expect(firstEmbed(render(wavePlan({ releaseAt: undefined }))).description).toContain("🔒 = base held for that hitter; if they can't make it, the backup takes it.");
    const unreserved = wavePlan();
    unreserved.rows = unreserved.rows.map(({ reserved: _r, ...r }) => r);
    expect(firstEmbed(render(unreserved)).description).not.toContain('🔒');
  });

  it('a preparation-day plan has waves but no open-bases field', () => {
    const embed = firstEmbed(render(wavePlan({ state: 'preparation', ourStars: 0, theirStars: 0, attacksLeft: 15 })));
    expect(embed.description).toContain('Preparation day');
    expect(embed.fields!.map((f) => f.name)).toEqual(['Wave 1 — go early (3)', 'Wave 2 (2)', 'Wave 3 (4)', 'Notes']);
  });

  it('through /cwl plan: the snapshot plan renders with waves and reservations', async () => {
    const snapshot = withCurrent((c) => {
      c.plan = wavePlan();
    });
    const { payload } = await runChecked('plan', [], { snapshot });
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Plan — R6 vs Asya Hunları');
    expect(embed.description).toContain('Plan from the last data update — live re-plans need `COC_API_TOKEN`');
    expect(embed.description).toContain(`<t:${RELEASE_UNIX}:t>`);
    expect(embed.fields![0]!.name).toBe('Wave 1 — go early (3)');
    expect(allText(payload)).toContain('↳ 18 points better than anyone else · backup: **Ciribaski**');
  });
});

describe('plans without the newer fields (older snapshots)', () => {
  it('render as one ordered list in the description, without wave fields or a 🔒 legend', () => {
    const old = wavePlan({ releaseAt: undefined });
    old.rows = old.rows.map(({ wave: _w, reserved: _r, backupTag: _bt, backupName: _bn, premium: _p, ...r }) => r).sort((a, b) => a.sequence - b.sequence);
    expect(hasWaves(old)).toBe(false);
    const embed = firstEmbed(render(old));
    expect(embed.fields!.map((f) => f.name)).toEqual(['Notes', 'Open bases (2)']);
    const rows = embed.description!.split('\n').filter((l) => /^\d+\. /.test(l));
    expect(rows).toHaveLength(9);
    // Older plans keep the planner's note on every row.
    expect(rows[0]).toBe('1. **Lord Thanatos** (#1) → #1 TH19 · 72% · +2.7★ — *Top base — hit early*');
    expect(embed.description).not.toContain('🔒');
  });

  it('tolerates missing arrays and a missing opponent', () => {
    const broken = { ...wavePlan(), rows: undefined, notes: undefined, openBases: undefined, opponent: undefined } as unknown as WarPlan;
    const payload = render(broken);
    expectWithinLimits(payload);
    expect(firstEmbed(payload).title).toBe('Plan — R6 vs unknown opponent');
  });
});

describe('helpers', () => {
  it('premiumText: positive percentage points vs the next-best attacker only, in plain words', () => {
    expect(premiumText(0.18)).toBe('18 points better than anyone else');
    expect(premiumText(0.01)).toBe('1 point better than anyone else');
    // A top hitter can be reserved where someone else is about as good: no premium to show.
    expect(premiumText(0.004)).toBeUndefined();
    expect(premiumText(-0.05)).toBeUndefined();
    expect(premiumText(undefined)).toBeUndefined();
    expect(premiumText(Number.NaN)).toBeUndefined();
  });

  it('rowWave / waveRowText / reservationLine', () => {
    expect(rowWave({ wave: 1 })).toBe(1);
    expect(rowWave({ wave: 2 })).toBe(2);
    expect(rowWave({})).toBe(3);
    const r = row(3, LORD, 1, 19, 0.9, { reserved: true, note: 'Reserved for you until 23:10 UTC · backup: X — hit early' });
    // Nothing structured to show: the planner's note stays.
    expect(waveRowText(r)).toBe('3\\. 🔒 **Lord Thanatos** (#1) → #1 TH19 · 90% · +2.9★ — *Reserved for you until 23:10 UTC · backup: X — hit early*');
    // Backup by tag (name from the plan's rows, markdown-escaped) replaces the note.
    expect(waveRowText({ ...r, backupTag: '#X' }, { names: new Map([['#X', 'Name_with*marks']]) })).toBe(
      '3\\. 🔒 **Lord Thanatos** (#1) → #1 TH19 · 90% · +2.9★\n↳ backup: **Name\\_with\\*marks**',
    );
    // A reserved cleanup keeps its "go for the triple" hint.
    expect(waveRowText({ ...r, currentStars: 1, premium: 0.12 }, { releaseAt: RELEASE })).toBe(
      '3\\. 🔒 **Lord Thanatos** (#1) → #1 TH19 · 90% · +2.9★\n↳ 12 points better than anyone else · #1 is at 1★, go for the triple',
    );
    expect(waveRowText({ ...r, reserved: false })).toContain('— *Reserved for you');
    expect(reservationLine('not a date')).toContain("if they can't make it");
  });

  it('a 🔒 row says how hard the base is: its rank over their whole lineup and an average hitter’s 3★ odds', () => {
    expect(hardnessText({ hardness: 1, avgPTriple: 0.612 })).toBe('their hardest base (3★ odds for an average hitter: 61%)');
    expect(hardnessText({ hardness: 4, avgPTriple: 0.7 })).toBe('their 4th-hardest base (3★ odds for an average hitter: 70%)');
    expect(hardnessText({ avgPTriple: 0.55 })).toBe('3★ odds for an average hitter: 55%');
    expect(hardnessText({ hardness: 2 })).toBeUndefined();
    expect(hardnessText({ hardness: 2, avgPTriple: Number.NaN })).toBeUndefined();
    const plan = wavePlan();
    plan.rows = plan.rows.map((x) => (x.attackerName === 'Lord Thanatos' ? { ...x, hardness: 1, avgPTriple: 0.61 } : { ...x, hardness: 9, avgPTriple: 0.8 }));
    const embed = firstEmbed(render(plan));
    const wave1 = embed.fields!.find((f) => f.name.startsWith('Wave 1'))!.value.split('\n');
    expect(wave1[1]).toBe('↳ their hardest base (3★ odds for an average hitter: 61%) · 18 points better than anyone else · backup: **Ciribaski**');
    // Only 🔒 rows get it (Lord Thanatos's and Ciribaski's here).
    expect(allText(render(plan)).match(/↳ their [\w-]+ base/g)).toHaveLength(plan.rows.filter((x) => x.reserved).length);
    expect(embed.fields!.find((f) => f.name.startsWith('Wave 2'))!.value).toContain('↳ their 9th-hardest base (3★ odds for an average hitter: 80%) · backup: **Ikkyo**');
  });
});

describe('limits', () => {
  it('an oversized wave plan (long names and notes, every row reserved) still fits every Discord limit', () => {
    const names = ['عاشق بلا حبيب الحرب', '漢字の名前のプレイヤー王様', '🔥🔥 Fire _*Lord*_ [AR] 🔥🔥', 'x'.repeat(40), '`code` ~~strike~~ ||spoiler||'];
    const long = (base: string, n: number) => `${base} ${'and much more detail '.repeat(n)}`.trim();
    const plan = wavePlan({
      attacksLeft: 15,
      rows: Array.from({ length: 15 }, (_, i) =>
        row(i + 1, [`${names[i % names.length]} ${i}`, `#P${i}`, i + 1], i + 1, i < 11 ? 19 : 18, 0.5 + i / 40, {
          wave: ((i % 3) + 1) as 1 | 2 | 3,
          reserved: true,
          backupTag: `#P${(i + 1) % 15}`,
          backupName: long(names[(i + 2) % names.length]!, 3),
          premium: 0.3 - i / 50,
          note: long('Note:', 8),
        }),
      ),
      notes: Array.from({ length: 12 }, (_, i) => long(`Plan note ${i}:`, 10)),
      openBases: Array.from({ length: 15 }, (_, i) => ({ defenderTag: `#D${i}`, name: names[i % names.length]!, rank: i + 1, th: 19, currentStars: 1, bestAttacker: long(names[i % names.length]!, 2), bestPTriple: 0.7 })),
    });
    for (const p of [plan, { ...plan, state: 'preparation' as const }]) {
      const payload = render(p);
      expectWithinLimits(payload);
      expectPhoneWidth(payload);
      const embed = firstEmbed(payload);
      expect(embed.fields![0]!.name).toMatch(/^Wave 1 — go early \(5\)$/);
      expect(embed.fields!.length).toBeLessThanOrEqual(25);
    }
  });
});

describe('lapsed reservations (now ≥ releaseAt on battle day)', () => {
  const TYLER: Attacker = ['Tyler', '#TYLER', 7];
  const ANDREW: Attacker = ['Andrew', '#ANDREW', 12];
  const AFTER = new Date('2026-12-08T23:58:00.000Z');

  /** Lord Thanatos holds #9 (backup Tyler, planned on #8); Ciribaski holds #5 (backup Andrew, planned on #6). */
  function lapsePlan(): WarPlan {
    return wavePlan({
      attacksLeft: 6,
      rows: [
        row(1, LORD, 9, 19, 0.77, { wave: 1, reserved: true, backupTag: TYLER[1], backupName: TYLER[0], note: 'Reserved for you until 23:10 UTC (lapsed) · backup: Tyler — hit early' }),
        row(2, CIRI, 5, 19, 0.8, { wave: 1, reserved: true, backupTag: ANDREW[1], backupName: ANDREW[0], premium: 0.03 }),
        row(3, PAUL, 13, 18, 0.87, { wave: 1 }),
        row(4, TYLER, 8, 19, 0.72, { wave: 2, note: 'Top base — go at the start of wave 2' }),
        row(5, ANDREW, 6, 19, 0.7, { wave: 2 }),
        row(6, SON, 15, 18, 0.86, { wave: 2 }),
      ],
    });
  }
  const predict: RowPredictor = (a, b) => ({ pTriple: 0.5 + b.defenderRank / 100, expectedNewStars: 2 + a.attackerRank / 100 });

  it('gives the reserved base to its backup now and the waiting anchor the backup’s old base — nobody on two rows', () => {
    const plan = lapsePlan();
    const { plan: dealt, lapsed } = resolveLapsedReservations(plan, AFTER, predict);
    expect(lapsed).toEqual([
      { defenderRank: 9, heldFor: 'Lord Thanatos', takenBy: 'Tyler' },
      { defenderRank: 5, heldFor: 'Ciribaski', takenBy: 'Andrew' },
    ]);
    const rows = [...dealt.rows].sort((a, b) => a.sequence - b.sequence);
    expect(rows.some((r) => r.reserved)).toBe(false);
    // Every attacker and every base exactly once.
    expect(new Set(rows.map((r) => r.attackerTag)).size).toBe(rows.length);
    expect(new Set(rows.map((r) => r.defenderRank)).size).toBe(rows.length);
    expect(rows.map((r) => r.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    // The backups go first, in wave 1, with the reason; the anchors keep a base if they still attack.
    expect(rows[0]).toMatchObject({ attackerName: 'Tyler', defenderRank: 9, wave: 1, note: 'Take it now — it was held for Lord Thanatos until 23:10 UTC' });
    expect(rows[1]).toMatchObject({ attackerName: 'Andrew', defenderRank: 5, wave: 1 });
    const lord = rows.find((r) => r.attackerName === 'Lord Thanatos')!;
    expect(lord).toMatchObject({ defenderRank: 8, note: 'If Lord Thanatos still attacks: Tyler took #9, so take #8' });
    expect(rows.find((r) => r.attackerName === 'Ciribaski')!.defenderRank).toBe(6);
    // Re-dealt rows carry the model's odds; the expected finish moves by the difference.
    expect(rows[0]!.pTriple).toBeCloseTo(0.59);
    const before = plan.rows.reduce((t, r) => t + r.expectedNewStars, 0);
    const after = dealt.rows.reduce((t, r) => t + r.expectedNewStars, 0);
    expect(dealt.expectedFinalStars).toBeCloseTo(plan.expectedFinalStars + after - before);
    // The input plan is untouched.
    expect(plan.rows[0]!.reserved).toBe(true);
  });

  it('renders without 🔒, saying who takes which base now', () => {
    const payload = renderPlan(lapsePlan(), {
      siteUrl: 'https://example.test/cwl/',
      linkSeason: CURRENT_SEASON,
      footerText: 'x',
      sourceLine: 'Live re-plan from the current war state.',
      now: AFTER,
    });
    expectWithinLimits(payload);
    const embed = firstEmbed(payload);
    expect(allText(payload)).not.toContain('🔒');
    expect(embed.description).toContain('🔓 **Tyler** takes #9 now (held for Lord Thanatos until 23:10 UTC)\n🔓 **Andrew** takes #5 now (held for Ciribaski until 23:10 UTC)');
    const wave1 = embed.fields!.find((f) => f.name.startsWith('Wave 1'))!.value.split('\n');
    // Without a model the re-dealt rows show no odds rather than the anchor's.
    expect(wave1[0]).toBe('1\\. **Tyler** (#7) → #9 TH19 — *Take it now — it was held for Lord Thanatos until 23:10 UTC*');
    const names = planRows(embed).map((r) => r.match(/\*\*(.+?)\*\*/)![1]);
    expect(new Set(names).size).toBe(names.length);
  });

  it('a reserved base whose backup is not free stays with its anchor, open to anyone; before the release nothing changes', () => {
    const plan = lapsePlan();
    plan.rows[1] = { ...plan.rows[1]!, backupTag: TYLER[1], backupName: TYLER[0] }; // both name Tyler
    const { plan: dealt, lapsed } = resolveLapsedReservations(plan, AFTER);
    expect(lapsed[1]).toEqual({ defenderRank: 5, heldFor: 'Ciribaski' });
    const ciri = dealt.rows.find((r) => r.defenderRank === 5)!;
    expect(ciri).toMatchObject({ attackerName: 'Ciribaski', reserved: false, note: 'Was held for Ciribaski until 23:10 UTC — open to anyone free now' });
    expect(lapsedLine(lapsed, plan.releaseAt)).toBe(
      '🔓 **Tyler** takes #9 now (held for Lord Thanatos until 23:10 UTC)\n🔓 #5 is open to anyone now (held for Ciribaski until 23:10 UTC)',
    );
    expect(resolveLapsedReservations(plan, NOW).plan).toBe(plan);
    expect(resolveLapsedReservations({ ...plan, state: 'preparation' }, AFTER).lapsed).toEqual([]);
    // A backup who is a late anchor themselves is never handed another base.
    const chained = lapsePlan();
    chained.rows[0] = { ...chained.rows[0]!, backupTag: CIRI[1], backupName: CIRI[0] };
    const second = resolveLapsedReservations(chained, AFTER);
    expect(second.lapsed).toEqual([
      { defenderRank: 9, heldFor: 'Lord Thanatos' },
      { defenderRank: 5, heldFor: 'Ciribaski', takenBy: 'Andrew' },
    ]);
    const names = second.plan.rows.map((r) => r.attackerTag);
    expect(new Set(names).size).toBe(names.length);
  });

  it('through /cwl plan with live data after the release: nobody twice, no 🔒', async () => {
    const { payload } = await runChecked('plan', [], { env: LIVE_ENV, routes: fakeLiveApi().routes, now: AFTER });
    const embed = firstEmbed(payload);
    expect(allText(payload)).not.toContain('🔒');
    const names = planRows(embed).map((r) => r.match(/\*\*(.+?)\*\*/)![1]);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  /** What the planner itself returns once the release has passed: no 🔒; whoever takes a held base says from whom. */
  function resolvedPlan(): WarPlan {
    return wavePlan({
      attacksLeft: 4,
      rows: [
        row(1, TYLER, 9, 19, 0.74, { wave: 1, takesOverFrom: { attackerTag: LORD[1], attackerName: LORD[0] }, note: 'Take #9 now — it was held for Lord Thanatos until 23:10 UTC' }),
        row(2, ANDREW, 5, 19, 0.7, { wave: 1, takesOverFrom: { attackerTag: CIRI[1], attackerName: CIRI[0] } }),
        row(3, PAUL, 13, 18, 0.87, { wave: 1 }),
        row(4, LORD, 8, 19, 0.8, { wave: 3, note: 'Your hold on #9 lapsed at 23:10 UTC — Tyler takes it now; if you still attack, take #8 instead' }),
      ],
      notes: ['Live: 15★ now', 'Reservations lapsed at 23:10 UTC (2h before the end): the named backups take the held bases now.'],
    });
  }

  it("a plan the planner re-solved after the release (takesOverFrom) is shown as it is, with one 🔓 line per takeover", () => {
    const plan = resolvedPlan();
    const payload = renderPlan(plan, { siteUrl: 'https://example.test/cwl/', linkSeason: CURRENT_SEASON, footerText: 'x', sourceLine: 'Live re-plan from the current war state.', now: AFTER });
    expectWithinLimits(payload);
    const embed = firstEmbed(payload);
    expect(embed.description).toContain('🔓 **Tyler** takes #9 now (held for Lord Thanatos until 23:10 UTC)\n🔓 **Andrew** takes #5 now (held for Ciribaski until 23:10 UTC)');
    // Not re-dealt: the rows are the planner's, in its order, with its notes.
    expect(planRows(embed).map((r) => r.match(/\*\*(.+?)\*\*/)![1])).toEqual(['Tyler', 'Andrew', 'Paul', 'Lord Thanatos']);
    expect(allText(payload)).toContain('Your hold on #9 lapsed at 23:10 UTC — Tyler takes it now; if you still attack, take #8 instead');
    // The 🔓 lines replace the planner's own "Reservations lapsed …" note.
    expect(embed.fields!.find((f) => f.name === 'Notes')!.value).toBe('• Live: 15★ now');
    expect(resolveLapsedReservations(plan, AFTER).plan).toBe(plan);
    // Even a stray reserved row is left alone once the planner has dealt with the lapse.
    const stray = { ...plan, rows: plan.rows.map((r, i) => (i === 2 ? { ...r, reserved: true } : r)) };
    expect(resolveLapsedReservations(stray, AFTER).plan).toBe(stray);
  });

  it('takeoverLine / takeoverLines: markdown-safe names, the release time when known, at most 5 lines', () => {
    expect(takeoverLine('Ty_ler', 9, 'Lord*Thanatos', RELEASE)).toBe('🔓 **Ty\\_ler** takes #9 now (held for Lord\\*Thanatos until 23:10 UTC)');
    expect(takeoverLine(undefined, 5, 'Ciribaski', undefined)).toBe('🔓 #5 is open to anyone now (held for Ciribaski)');
    expect(takeoverLines(wavePlan())).toEqual([]);
    expect(takeoverLines(resolvedPlan(), 1)).toEqual(['🔓 **Tyler** takes #9 now (held for Lord Thanatos until 23:10 UTC)', '🔓 … +1 more (see the plan rows)']);
  });

  it('the real planner after the release: every takeover it makes is one 🔓 line, nothing re-dealt', () => {
    const view = snapshotView(snapshotCopy(), OUR_TAG);
    const war = liveWar(fakeLiveApi().round6);
    const before = planLiveWar(view, war, NOW, { seasonId: CURRENT_SEASON })!;
    const plan = planLiveWar(view, war, AFTER, { seasonId: CURRENT_SEASON })!;
    expect(plan.rows.some((r) => r.reserved)).toBe(false);
    const embed = firstEmbed(renderPlan(plan, { siteUrl: 'https://example.test/cwl/', linkSeason: CURRENT_SEASON, footerText: 'x', sourceLine: 'Live re-plan.', now: AFTER }));
    const takeovers = plan.rows.filter((r) => r.takesOverFrom).sort((a, b) => a.sequence - b.sequence);
    // The fixture's war reserves bases for its anchors before the release, so some are taken over after it.
    expect(before.rows.some((r) => r.reserved)).toBe(true);
    expect(takeovers.length).toBeGreaterThan(0);
    const lines = embed.description!.split('\n').filter((l) => l.startsWith('🔓'));
    expect(lines).toEqual(
      takeovers.slice(0, 5).map((r) => `🔓 **${escapeMarkdown(r.attackerName)}** takes #${r.defenderRank} now (held for ${escapeMarkdown(r.takesOverFrom!.attackerName)} until 23:10 UTC)`),
    );
    // Rows as planned (sequence order), nobody twice.
    const names = planRows(embed).map((r) => r.match(/\*\*(.+?)\*\*/)![1]);
    expect(names).toEqual([...plan.rows].sort((a, b) => a.sequence - b.sequence).map((r) => escapeMarkdown(r.attackerName)));
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('live plan options (same as the data pipeline)', () => {
  it('passes starsThisSeason, the season index and the top-hitter cut for the current season only', () => {
    const snapshot = snapshotCopy();
    const view = snapshotView(snapshot, OUR_TAG);
    const opts = livePlanOptions(view, NOW, CURRENT_SEASON);
    expect(opts.generatedAt).toBe(NOW.toISOString());
    expect(opts.topHitterXTriple).toBe(snapshot.config.thresholds.topHitterXTriple);
    expect(opts.seasonIndex).toBe(snapshot.seasons.findIndex((s) => s.id === CURRENT_SEASON));
    expect(opts.starsThisSeason).toEqual(
      Object.fromEntries(snapshot.players.filter((p) => typeof p.starsThisSeason === 'number').map((p) => [p.tag, p.starsThisSeason])),
    );
    // Another season's war (e.g. a new CWL the snapshot doesn't have yet) must not use this season's stars.
    const other = livePlanOptions(view, NOW, '2027-01');
    expect(other.starsThisSeason).toBeUndefined();
    expect(other.seasonIndex).toBeUndefined();
  });

  it('planLiveWar builds exactly the plan the pipeline would (medal tie-break included)', () => {
    const snapshot = snapshotCopy();
    const war = liveWar(fakeLiveApi().round6);
    const model = createModel(snapshot.model);
    const base = { generatedAt: NOW.toISOString(), topHitterXTriple: snapshot.config.thresholds.topHitterXTriple };
    const key = (p: WarPlan) => p.rows.map((r) => `${r.attackerTag}>${r.defenderTag}`).join(',');
    // Find a star record that changes the assignment through the medal tie-break (support hitter short of 8★).
    const plain = buildWarPlan(war, OUR_TAG, model, base);
    const ours = war.sides.find((x) => x.tag === OUR_TAG)!.members.map((m) => m.tag);
    let stars: Record<string, number> | undefined;
    for (const tag of ours) {
      const candidate = Object.fromEntries(ours.map((t) => [t, t === tag ? 0 : 20]));
      if (key(buildWarPlan(war, OUR_TAG, model, { ...base, starsThisSeason: candidate })) !== key(plain)) {
        stars = candidate;
        break;
      }
    }
    if (stars) for (const p of snapshot.players) if (p.tag in stars) p.starsThisSeason = stars[p.tag]!;
    const view = snapshotView(snapshot, OUR_TAG);
    const opts = livePlanOptions(view, NOW, CURRENT_SEASON);
    const plan = planLiveWar(view, war, NOW, { seasonId: CURRENT_SEASON })!;
    expect(plan.rows).toEqual(buildWarPlan(war, OUR_TAG, model, opts).rows);
    if (stars) expect(key(plan)).not.toBe(key(plain));
    // Without a known season: no medal tie-break, as before.
    expect(planLiveWar(view, war, NOW)!.rows).toEqual(plain.rows);
  });
});

describe('no plan in the data: the opponent’s TH mix turned into waves', () => {
  const ASYA = { tag: '#2CYQGLVQU', name: 'Asya Hunları' };
  const DUTCH = { tag: '#YC820RLP', name: 'Dutch Loyality' };

  function noPlans(thCounts: { asya?: unknown; dutch?: unknown; from?: string } = {}) {
    return withCurrent((c) => {
      c.liveRound = 6;
      c.prepRound = 7;
      delete c.battleWar;
      delete c.prepWar;
      delete c.plan;
      delete c.nextPlan;
      c.remainingOpponents = [
        { ...ASYA, round: 6, ...(thCounts.asya ? { thCounts: thCounts.asya, thCountsFrom: thCounts.from ?? 'war' } : {}) },
        { ...DUTCH, round: 7, ...(thCounts.dutch ? { thCounts: thCounts.dutch, thCountsFrom: thCounts.from ?? 'war' } : {}) },
      ] as NonNullable<typeof c.remainingOpponents>;
    });
  }

  /** Support hitters weakest first, like /cwl strategy. */
  function weakestSupport(n: number): string[] {
    return (realData().snapshot.strategy.targetGuidance ?? [])
      .filter((g) => g.tier === 'support' && g.tag)
      .sort((a, b) => a.pSameTH - b.pSameTH || a.tag.localeCompare(b.tag))
      .slice(0, n)
      .map((g) => g.name);
  }

  it('R6 vs a lineup with TH18s: support hitters (weakest first) on them in wave 1, anchors on the hardest TH19s; R7 with none differs', async () => {
    const snapshot = noPlans({ asya: { 19: 12, 18: 3 }, dutch: { 19: 15 } });
    const r6 = await runChecked('plan', [], { snapshot });
    const text6 = firstEmbed(r6.payload).description!;
    expect(text6).toContain('**How to split the bases**');
    expect(text6).toContain(
      '• Round 6 vs Asya Hunları: 12 TH19 · 3 TH18 (their lineup in their latest war) — 3 freebies for support hitters (the TH18s, usually #13–#15); anchors take the hardest.',
    );
    const anchors = (realData().snapshot.strategy.targetGuidance ?? []).filter((g) => g.tier === 'anchor').map((g) => g.name);
    const [a, b, c] = weakestSupport(3);
    expect(text6).toContain(`on the 3 bases below TH19: ${a}, ${b} and ${c} (whoever of them is in this war).`);
    for (const name of anchors) expect(text6.split('**Wave 1')[1]!.split('\n')[0]).toContain(name);
    expect(text6).toContain('**Nobody waits:** once the TH19s are gone, a late hit finds only lower-TH leftovers');
    // The odds say what they are for, support listed weakest first.
    expect(text6).toMatch(new RegExp(`\\*\\*Support\\*\\* — .*weakest first: ${a} \\d+%, ${b} \\d+%.* \\(3★ odds on a TH18\\)`));

    const r7 = await runChecked('plan', [{ name: 'round', type: 4, value: 7 }], { snapshot });
    const text7 = firstEmbed(r7.payload).description!;
    expect(text7).toContain('• Round 7 vs Dutch Loyality: 15 TH19 (their lineup in their latest war) — no freebies; anchors take the hardest.');
    expect(text7).toContain(`on the bottom 3: ${a}, ${b} and ${c}`);
    expect(text7).toContain('their hardest bases;');
    expect(text7).not.toMatch(/top bases|top base fails/);
    expect(text7.split('**Who')[0]).not.toBe(text6.split('**Who')[0]);
  });

  it('a league roster (sign-up THs, more players than the war size) gives a range; no mix in the data says so', async () => {
    const roster = await runChecked('plan', [], { snapshot: noPlans({ asya: { 19: 11, 18: 4, 16: 1 }, from: 'roster' }) });
    expect(firstEmbed(roster.payload).description).toContain(
      '• Round 6 vs Asya Hunları: 11 TH19 · 4 TH18 · 1 TH16 on their league roster (sign-up THs) — about 4–5 freebies for support hitters (below TH19, usually at the bottom once they pick their 15); anchors take the hardest.',
    );
    const unknown = await runChecked('plan', [], { snapshot: noPlans() });
    expect(firstEmbed(unknown.payload).description).toContain("• Round 6 vs Asya Hunları: their TH mix isn't in the data yet — count their bases below TH19 in-game.");
  });

  it('without a source for the mix, the line is just the round, the counts and the verdict', async () => {
    const snapshot = noPlans({ asya: { 19: 14, 18: 1 }, dutch: { 19: 15 } });
    for (const o of snapshot.current!.remainingOpponents!) delete (o as { thCountsFrom?: unknown }).thCountsFrom;
    const r7 = await runChecked('plan', [{ name: 'round', type: 4, value: 7 }], { snapshot });
    expect(firstEmbed(r7.payload).description).toContain('• Round 7 vs Dutch Loyality: 15 TH19 — no freebies; anchors take the hardest.');
    const r6 = await runChecked('plan', [], { snapshot });
    expect(firstEmbed(r6.payload).description).toContain('• Round 6 vs Asya Hunları: 14 TH19 · 1 TH18 — 1 freebie for support hitters (the TH18, usually #15); anchors take the hardest.');
  });

  it('parses TH counts defensively', () => {
    expect(parseTHCounts({ 19: 12, 18: 3 })).toEqual(new Map([[19, 12], [18, 3]]));
    expect(parseTHCounts({ '19': 12, '18': 3 })).toEqual(new Map([[19, 12], [18, 3]]));
    expect(parseTHCounts([{ th: 19, count: 15 }])).toEqual(new Map([[19, 15]]));
    for (const bad of [undefined, null, 'x', 12, {}, [], { 19: -1 }, { x: 3 }, { 19: 1.5 }, { 19: 100 }, [{ th: 'a', count: 2 }]]) {
      expect(parseTHCounts(bad), JSON.stringify(bad)).toBeUndefined();
    }
    const view = snapshotView(noPlans({ asya: { 19: 'many' } }), OUR_TAG);
    expect(opponentMix(view, 6)).toBeUndefined();
    expect(opponentMix(snapshotView(noPlans({ dutch: { 19: 15 } }), OUR_TAG), 7)).toEqual({ counts: new Map([[19, 15]]), from: 'war' });
  });
});
