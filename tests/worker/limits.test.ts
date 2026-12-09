/**
 * "Limits never exceeded": every subcommand on an adversarial snapshot — very long names (Arabic, CJK, emoji,
 * markdown characters), hundreds of flags, long reasons/insights/recommendations, former members, a bonus
 * recommendation for the whole roster, a wave plan with every row reserved — must produce payloads that
 * already fit Discord's limits BEFORE the router clamps them, with phone-width tables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Flag, Snapshot, TargetGuidance } from '../../src/core/analytics/types';
import { CWL_SUBCOMMANDS } from '../../src/worker/commands';
import { clearLiveCache } from '../../src/worker/live';
import { expectPhoneWidth, expectWithinLimits, fakeLiveApi, LIVE_ENV, opt, runCommand, snapshotCopy } from './fixtures';

beforeEach(() => {
  clearLiveCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NAMES = ['عاشق بلا حبيب الحرب', '漢字の名前のプレイヤー王様', '🔥🔥 Fire _*Lord*_ [AR] 🔥🔥', 'x'.repeat(15), '`code` ~~strike~~ ||spoiler||'];
const long = (base: string, n: number) => `${base} ${'and much more detail '.repeat(n)}`.trim();

function adversarial(): Snapshot {
  const s = snapshotCopy();
  s.players.forEach((p, i) => (p.name = `${NAMES[i % NAMES.length]} ${i}`));
  const byTag = new Map(s.players.map((p) => [p.tag, p.name]));
  const flags: Flag[] = [];
  for (let k = 0; k < 6; k++) {
    for (const f of s.flags) flags.push({ ...f, id: `${f.id}:${k}`, playerName: byTag.get(f.playerTag) ?? f.playerName, title: long(f.title, 3), detail: long(f.detail, 12), attackId: f.attackId ? `${f.attackId}:${k}` : undefined });
  }
  s.flags = flags;
  s.strategy.recommendations = Array.from({ length: 20 }, (_, i) => long(`Recommendation ${i}:`, 25));
  s.strategy.targetGuidance = s.players
    .filter((p) => p.inCurrentRoster)
    .map(
      (p, i): TargetGuidance => ({
        tag: p.tag,
        name: p.name,
        th: p.th,
        tier: (['anchor', 'flex', 'support', 'unproven'] as const)[i % 4]!,
        pSameTH: 0.7,
        pTop3: 0.68,
        pBottom3: 0.75,
        pLowerTH: 0.85,
        pLeagueAvg: 0.68,
        advice: long('Advice:', 10),
      }),
    );
  // Every third player left the clan ("(left)" markers next to long names in tables and lists).
  s.players.forEach((p, i) => (p.inClan = i % 3 !== 0));
  const c = s.current!;
  c.liveRound = 6;
  c.prepRound = 7;
  c.remainingOpponents = [{ tag: '#A', name: NAMES[0]! }, { tag: '#B', name: NAMES[2]! }];
  // Bonus medals: every roster player a candidate with long reasons; a third disqualified.
  const roster = s.players.filter((p) => p.inCurrentRoster);
  c.bonus = {
    season: c.season,
    count: 12,
    base: 4,
    wins: 8,
    medalsEach: 87,
    final: false,
    method: long('Score = stars over expected + new stars;', 20),
    candidates: roster.map((p, i) => ({
      tag: p.tag,
      name: p.name,
      score: 40 - i,
      newStars: 21,
      attacks: 7,
      triples: 6,
      starsOverExpected: 9.99,
      missed: i % 3 === 2 ? 2 : 0,
      recommended: i < 12 && i % 3 !== 2,
      ...(i % 3 === 2 ? { disqualified: long('Missed 2 attacks', 6) } : {}),
      reason: long('Reason', 10),
    })),
  };
  // A battle-day plan in the snapshot with every newer field (waves, reservations, premium, backups, releaseAt).
  c.plan = {
    warTag: '#R6',
    season: c.season,
    round: 6,
    state: 'inWar',
    opponent: { tag: '#A', name: NAMES[0]! },
    generatedAt: s.generatedAt,
    ourStars: 20,
    theirStars: 25,
    attacksLeft: 15,
    releaseAt: '2026-12-08T23:10:20.000Z',
    expectedFinalStars: 41.5,
    rows: s.players.slice(0, 15).map((p, i) => ({
      attackerTag: p.tag,
      attackerName: p.name,
      attackerRank: i + 1,
      attackerTH: 19,
      defenderTag: `#D${i}`,
      defenderName: NAMES[i % NAMES.length]!,
      defenderRank: 15 - i,
      defenderTH: i < 11 ? 19 : 18,
      currentStars: 1,
      pTriple: 0.75,
      expectedNewStars: 1.9,
      sequence: i + 1,
      wave: ((i % 3) + 1) as 1 | 2 | 3,
      reserved: i % 2 === 0,
      backupTag: s.players[i + 1]!.tag,
      backupName: long(s.players[i + 1]!.name, 2),
      premium: 0.2,
      note: long('Note:', 6),
    })),
    openBases: s.players.slice(0, 15).map((p, i) => ({ defenderTag: `#D${i}`, name: p.name, rank: i + 1, th: 19, currentStars: 1, bestAttacker: p.name, bestPTriple: 0.7 })),
    notes: Array.from({ length: 8 }, (_, i) => long(`Plan note ${i}:`, 12)),
  };
  c.standings.rows.forEach((r, i) => (r.name = `${NAMES[i % NAMES.length]} clan ${i}`));
  c.standings.outlook = long(c.standings.outlook, 20);
  for (const r of c.reviews) {
    r.insights = Array.from({ length: 12 }, (_, i) => long(`Insight ${i}:`, 15));
    r.attacks.forEach((a, i) => {
      a.attackerName = `${NAMES[i % NAMES.length]} ${i}`;
      a.tags = ['overreach', 'low_star', 'zero_value', 'late', 'top_hitter_on_easy', 'clutch'];
      a.regret = 0.9;
      a.bestAlt = { defenderTag: '#X', defenderName: NAMES[1]!, defenderRank: 1, expectedNewStars: 2.9, pTriple: 0.9 };
    });
    r.missed = r.attacks.map((a) => ({ playerTag: a.attackerTag, playerName: a.attackerName, rank: a.attackerRank }));
  }
  if (c.lineup) {
    c.lineup.why = long(c.lineup.why, 30);
    c.lineup.candidates.forEach((x) => {
      x.name = byTag.get(x.tag) ?? x.name;
      x.reason = long(x.reason, 6);
    });
  }
  return s;
}

describe('adversarial snapshot', () => {
  it('every subcommand and option combination stays within every limit', async () => {
    const snapshot = adversarial();
    const runs: [string, ReturnType<typeof opt>[]][] = [
      ...CWL_SUBCOMMANDS.map((sub): [string, ReturnType<typeof opt>[]] => [sub, sub === 'player' ? [opt('player', snapshot.players[2]!.tag)] : []]),
      ['leaderboard', [opt('scope', 'all'), opt('sort', 'over_expected')]],
      ['flags', [opt('scope', 'recent')]],
      ['flags', [opt('player', snapshot.players[0]!.tag), opt('scope', 'recent')]],
      ['war', [opt('round', 3)]],
      ['review', [opt('round', 4)]],
      ['lineup', [opt('mode', 'rotation')]],
      ['lineup', [opt('mode', 'strongest')]],
      ['lineup', [opt('mode', 'balanced')]],
      ['leaderboard', [opt('scope', 'all')]],
      ['plan', [opt('round', 6)]],
      ['war', [opt('round', 6)]],
    ];
    for (const [sub, options] of runs) {
      const { raw, payload } = await runCommand(sub, options, { snapshot });
      expect(raw, `/cwl ${sub} ${JSON.stringify(options)} threw`).toBeDefined();
      expectWithinLimits(raw);
      expectPhoneWidth(payload);
      // The new layouts are really exercised (not a "no data" notice).
      if (sub === 'bonus') expect(raw!.embeds![0]!.fields![0]!.name).toMatch(/^Recommended so far \(\d+\)$/);
      if (sub === 'plan') expect(raw!.embeds![0]!.fields![0]!.name).toMatch(/^Wave 1 — go early \(\d+\)$/);
      if (sub === 'leaderboard' && options.some((o) => o.value === 'all')) expect(raw!.embeds![0]!.description).toContain('(left)');
    }
  });

  it('round labels with long opponent names, and the snapshot wave plan with lapsed reservations', async () => {
    const snapshot = adversarial();
    snapshot.current!.remainingOpponents = [
      { tag: '#A', name: long(NAMES[0]!, 3), round: 6 },
      { tag: '#B', name: long(NAMES[2]!, 3), round: 7 },
    ];
    delete snapshot.current!.plan;
    for (const [sub, options] of [['war', []], ['war', [opt('round', 7)]], ['plan', [opt('round', 7)]], ['standings', []]] as const) {
      const { raw, payload } = await runCommand(sub, [...options], { snapshot });
      expect(raw, `/cwl ${sub} threw`).toBeDefined();
      expectWithinLimits(raw);
      expectPhoneWidth(payload);
    }
    const lapsed = adversarial();
    const { raw } = await runCommand('plan', [], { snapshot: lapsed, now: new Date('2026-12-09T00:30:00.000Z') });
    expectWithinLimits(raw);
    // A plan made before the release still has 🔒 rows: re-dealt, one 🔓 line per base that was held.
    expect(raw!.embeds![0]!.description).toMatch(/^🔓 .+ \(held for .+ until \d\d:\d\d UTC\)$/m);
    expect(raw!.embeds![0]!.description).not.toContain('🔒');
  });

  it('the live war and live plan too', async () => {
    const snapshot = adversarial();
    for (const [sub, options] of [['war', []], ['plan', []], ['plan', [opt('round', 7)]]] as const) {
      clearLiveCache();
      const { raw, payload } = await runCommand(sub, [...options], { snapshot, env: LIVE_ENV, routes: fakeLiveApi().routes });
      expect(raw).toBeDefined();
      expectWithinLimits(raw);
      expectPhoneWidth(payload);
    }
  });
});
