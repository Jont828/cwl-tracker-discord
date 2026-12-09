import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Snapshot, TargetGuidance, WarPlan } from '../../src/core/analytics/types';
import { CWL_SUBCOMMANDS } from '../../src/worker/commands';
import { DATA_CREDITS, dataFooter, escapeMarkdown } from '../../src/worker/format';
import { clearLiveCache } from '../../src/worker/live';
import { clearSiteJsonCache } from '../../src/worker/site-data';
import {
  allText,
  CURRENT_SEASON,
  diskSnapshot,
  expectPhoneWidth,
  expectWithinLimits,
  fakeLiveApi,
  firstEmbed,
  LIVE_ENV,
  minimalSnapshot,
  NOW,
  opt,
  planRows,
  realData,
  ROUND6_OUR_HITS,
  runCommand,
  snapshotCopy,
} from './fixtures';
import { SITE } from './helpers';

/** The footer every stats reply should carry for the real snapshot at NOW. */
const expectedFooter = () => dataFooter(realData().snapshot.generatedAt, NOW);

beforeEach(() => {
  clearLiveCache();
  clearSiteJsonCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Run, then assert the shared invariants: limits (unclamped), phone-width tables, credits footer, no error embed. */
async function run(sub: string, options: Parameters<typeof runCommand>[1] = [], opts: Parameters<typeof runCommand>[2] = {}) {
  const result = await runCommand(sub, options, opts);
  expect(result.raw, `/cwl ${sub} threw: ${allText(result.payload)}`).toBeDefined();
  expectWithinLimits(result.raw);
  expectWithinLimits(result.payload);
  expectPhoneWidth(result.payload);
  expect(allText(result.payload)).not.toMatch(/Something went wrong|took too long/);
  return result;
}

function withCurrent(mutate: (current: NonNullable<Snapshot['current']>, snapshot: Snapshot) => void): Snapshot {
  const s = snapshotCopy();
  mutate(s.current!, s);
  return s;
}

describe('real snapshot', () => {
  it('is the 2026-12-01 Champion League III season with 5 stored rounds', () => {
    const { snapshot } = realData();
    expect(snapshot.current?.season).toBe(CURRENT_SEASON);
    expect(snapshot.current?.wars.filter((w) => w.state === 'warEnded').map((w) => w.round)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('/cwl leaderboard', () => {
  it('defaults to recent + rating: 15 eligible roster players, inline, with credits and freshness', async () => {
    const { payload, deferred } = await run('leaderboard');
    expect(deferred).toBe(false);
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Leaderboard — Recent (last 3 seasons)');
    expect(embed.footer?.text).toBe(expectedFooter());
    expect(embed.footer?.text).toContain(DATA_CREDITS);
    const rows = embed.description!.split('```')[1]!.split('\n').filter((l) => /^\s*\d+ /.test(l));
    expect(rows).toHaveLength(15);
    // Ranked by rating among the eligible current roster, best first.
    const { snapshot } = realData();
    const expected = snapshot.players
      .filter((p) => p.inCurrentRoster && p.th >= snapshot.config.eligibleMinTH)
      .sort((a, b) => b.rating.xTriple - a.rating.xTriple)
      .slice(0, 3);
    expected.forEach((p, i) => expect(rows[i]).toContain(p.name.slice(0, 12)));
  });

  it('scope season shows "—" for players without attacks this season; scope all includes former members', async () => {
    const season = await run('leaderboard', [opt('scope', 'season'), opt('sort', 'triples')]);
    expect(firstEmbed(season.payload).title).toContain(`This season (${CURRENT_SEASON})`);
    const all = await run('leaderboard', [opt('scope', 'all'), opt('sort', 'over_expected')]);
    expect(firstEmbed(all.payload).description).toMatch(/^Top 15 of the \d+ players who have attacked for Reddit Alpha/);
    const { snapshot } = realData();
    const zero = snapshot.players.find((p) => p.inCurrentRoster && p.th >= 19 && !(p.windows?.recent?.attacks ?? 0));
    if (zero) {
      const recent = await run('leaderboard', [opt('sort', 'stars')]);
      const line = firstEmbed(recent.payload).description!.split('\n').find((l) => l.includes(zero.name.slice(0, 10)));
      if (line) expect(line).toMatch(/—/);
    }
  });

  it('sorts by every metric without exceeding limits', async () => {
    for (const sort of ['rating', 'triples', 'stars', 'over_expected']) {
      for (const scope of ['season', 'recent', 'all']) await run('leaderboard', [opt('scope', scope), opt('sort', sort)]);
    }
  });
});

describe('/cwl player', () => {
  it('shows rating ± range, form, streak, flags and the latest attacks from the detail file', async () => {
    const loads: string[] = [];
    const { payload } = await run('player', [opt('player', '#JPYJVQYG')], {
      loadSiteJson: async (_env, p) => {
        loads.push(p);
        return realData().detail(p);
      },
    });
    expect(loads).toEqual(['data/players/JPYJVQYG.json']);
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Lord Thanatos · TH19');
    expect(embed.url).toBe(`${SITE}#/player/JPYJVQYG`);
    expect(embed.description).toMatch(/\*\*Rating \d+%\*\* \(80% range \d+%–\d+%\) · high confidence, \d+ attacks/);
    expect(embed.description).toMatch(/3★ streak: \*\*\d+\*\* in a row/);
    const names = embed.fields!.map((f) => f.name);
    expect(names).toContain('Form');
    expect(names.some((n) => /^Latest \d attacks$/.test(n))).toBe(true);
    expect(embed.fields!.find((f) => f.name === 'Form')?.value).toMatch(/Season\s+\d+/);
    const history = embed.fields!.find((f) => /^Last \d seasons$/.test(f.name));
    expect(history?.value).toMatch(/26-12-01 CL3\s+19/);
  });

  it('abbreviates leagues for the per-season table', async () => {
    const { leagueAbbr } = await import('../../src/worker/handlers/player');
    expect(leagueAbbr('Champion League III')).toBe('CL3');
    expect(leagueAbbr('Master League I')).toBe('ML1');
    expect(leagueAbbr('Crystal League II')).toBe('CrL2');
    expect(leagueAbbr('Legend League')).toBe('LL');
    expect(leagueAbbr(undefined)).toBe('');
  });

  it('resolves names, and degrades gracefully when the detail file fails or hangs', async () => {
    const failing = await run('player', [opt('player', 'lord thanatos')], { loadSiteJson: async () => undefined });
    expect(allText(failing.payload)).toContain("Couldn't load the latest attacks and season history right now");
    expect(firstEmbed(failing.payload).fields!.some((f) => /^Last \d seasons$/.test(f.name))).toBe(false);
    const started = Date.now();
    const hanging = await run('player', [opt('player', 'Ikkyo')], { loadSiteJson: () => new Promise(() => {}) });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(firstEmbed(hanging.payload).title).toBe('Ikkyo · TH19');
    expect(allText(hanging.payload)).toContain("Couldn't load the latest attacks");
  }, 10_000);

  it('answers an unknown player with a friendly, non-error message, only to the caller', async () => {
    const { payload, raw } = await runCommand('player', [opt('player', 'nobody at all')]);
    expect(raw).toBeUndefined();
    expect(firstEmbed(payload).description).toMatch(/^No player matches `nobody at all`/);
    expect(firstEmbed(payload).title).toBeUndefined();
    // A problem the user can fix is answered privately (inline replies only).
    expect(payload.flags).toBe(64);
  });
});

describe('/cwl flags', () => {
  it('season scope: sections by severity, one line per player', async () => {
    const { payload } = await run('flags');
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Flags — this season');
    const names = embed.fields!.map((f) => f.name);
    expect(names[0]).toBe('Talk to first');
    expect(names).not.toContain('Bench / talk to');
    expect(names).toContain('Shoutouts');
    // Flags start a conversation; they don't decide anything.
    expect(embed.description).toMatch(/^This season \(2026-12-01\): \*\*\d+\*\* to talk to first · /);
    expect(embed.description).toContain('\nA flag is a prompt for a conversation, not a verdict.\n');
    const talk = embed.fields![0]!.value.split('\n');
    const players = talk.map((l) => l.match(/^\*\*(.+?)\*\* — /)?.[1]);
    expect(new Set(players).size).toBe(players.length);
    const { snapshot } = realData();
    for (const f of snapshot.flags.filter((x) => x.season === CURRENT_SEASON && x.severity === 'high')) {
      expect(embed.fields![0]!.value).toContain(f.playerName.replace(/[\\*_~`|>[\]()]/g, '\\$&'));
    }
    expect(allText(payload)).not.toContain('2026-11-02 R2'); // last season's misses are not "this season"
  });

  it('recent scope includes earlier seasons; player filter lists the evidence', async () => {
    const recent = await run('flags', [opt('scope', 'recent')]);
    const { snapshot } = realData();
    const missed = snapshot.flags.find((f) => f.kind === 'missed_attack');
    if (missed) expect(allText(recent.payload)).toContain(missed.playerName);
    const sonhaha = await run('flags', [opt('player', 'sonhaha'), opt('scope', 'recent')]);
    const embed = firstEmbed(sonhaha.payload);
    expect(embed.title).toBe('Flags — sonhaha');
    expect(embed.url).toBe(`${SITE}#/player/20GVJCYPV`);
    const own = snapshot.flags.filter((f) => f.playerTag === '#20GVJCYPV');
    expect(embed.description).toContain(`${own.length} flag`);
  });

  it('unknown player filter → friendly message', async () => {
    const { payload, raw } = await runCommand('flags', [opt('player', 'zzzz')]);
    expect(raw).toBeUndefined();
    expect(firstEmbed(payload).description).toContain('No player matches');
  });
});

describe('/cwl war', () => {
  it('without live data: says which round is live and shows the latest stored war', async () => {
    const snapshot = withCurrent((c) => {
      c.liveRound = 6;
      c.prepRound = 7;
      c.remainingOpponents = [
        { tag: '#2CYQGLVQU', name: 'Asya Hunları', round: 6 },
        { tag: '#YC820RLP', name: 'Dutch Loyality', round: 7 },
      ];
      delete c.battleWar;
    });
    const { payload } = await run('war', [], { snapshot });
    const embed = firstEmbed(payload);
    expect(embed.description).toContain("*Round 6 vs Asya Hunları (live) · Round 7 vs Dutch Loyality (prep) — live data isn't configured (see /cwl help).*");
    expect(embed.description).not.toContain('Still to play');
    expect(embed.description).toContain('Showing round 5, the latest stored war.');
    expect(embed.title).toMatch(/^R5 vs ZONA D GUERRA!! — Won 42–38$/);
    expect(embed.url).toBe(`${SITE}#/wars/${CURRENT_SEASON}/5`);
    const table = embed.fields!.find((f) => f.name.startsWith('Our attacks'))!;
    expect(table.name).toBe('Our attacks (15)');
    expect(table.value.split('\n').filter((l) => /^\s*\d+ /.test(l))).toHaveLength(15);
  });

  it('a stored round by number (no live call), and a past season via its detail file', async () => {
    const r3 = await run('war', [opt('round', 3)], { env: LIVE_ENV });
    expect(firstEmbed(r3.payload).title).toBe('R3 vs SÓ os top — Lost 38–42');
    expect(r3.calls.filter((c) => c.url.startsWith('https://coc.example'))).toHaveLength(0);
    const past = await run('war', [opt('round', 2), opt('season', '2026-11')]);
    const embed = firstEmbed(past.payload);
    expect(embed.title).toMatch(/^R2 vs Les Minipatiks — /);
    expect(embed.url).toBe(`${SITE}#/wars/2026-11-02/2`);
    expect(embed.fields!.some((f) => f.name.startsWith('Missed'))).toBe(true);
  });

  it('live: the battle-day war from the official API, with who is yet to attack', async () => {
    const live = fakeLiveApi();
    const { payload, calls } = await run('war', [], { env: LIVE_ENV, routes: live.routes });
    expect(calls.some((c) => c.url.includes('/currentwar/leaguegroup') && c.headers.authorization === 'Bearer test-token')).toBe(true);
    const embed = firstEmbed(payload);
    const ours = ROUND6_OUR_HITS.reduce((s, h) => s + h[2], 0);
    expect(embed.title).toBe(`R6 vs Asya Hunları — In progress ${ours}–18`);
    expect(embed.description).toContain('Battle day — ends <t:1796778620:R> (2h 13m left)');
    expect(embed.description).toContain('Live from the Clash of Clans API.');
    expect(embed.fields!.find((f) => f.name === `Our attacks (${ROUND6_OUR_HITS.length})`)).toBeDefined();
    expect(embed.fields!.find((f) => f.name === `Yet to attack (${15 - ROUND6_OUR_HITS.length})`)?.value).toContain('#1 ');
    expect(embed.footer?.text).toBe(dataFooter(realData().snapshot.generatedAt, NOW, { live: true }));
  });

  it('live: the round in preparation', async () => {
    const live = fakeLiveApi();
    const { payload } = await run('war', [opt('round', 7)], { env: LIVE_ENV, routes: live.routes });
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('R7 vs Dutch Loyality — Preparation day');
    expect(embed.description).toContain('/cwl plan round:7');
  });

  it('a round that is live but not stored, without live data', async () => {
    const snapshot = withCurrent((c) => {
      c.liveRound = 6;
      delete c.battleWar;
    });
    const { payload } = await run('war', [opt('round', 6)], { snapshot });
    expect(firstEmbed(payload).description).toContain("isn't stored yet");
    expect(firstEmbed(payload).description).toContain('/cwl help');
  });
});

describe('/cwl plan', () => {
  it('live battle day: re-plans the remaining attackers, hardest bases first, rows like "1. Name (#1) → #3 TH19 · 86% · +2.8★"', async () => {
    const live = fakeLiveApi();
    const { payload } = await run('plan', [], { env: LIVE_ENV, routes: live.routes });
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Plan — R6 vs Asya Hunları');
    expect(embed.url).toBe(`${SITE}#/wars/${CURRENT_SEASON}/6`);
    const rows = planRows(embed);
    const left = 15 - ROUND6_OUR_HITS.length;
    expect(rows).toHaveLength(left);
    rows.forEach((row, i) => expect(row).toMatch(new RegExp(`^${i + 1}\\. \\*\\*.+\\*\\* \\(#\\d+\\) → #\\d+ TH1[89] · \\d+% · \\+\\d\\.\\d★`)));
    // Nobody who already attacked is planned again.
    const attacked = new Set(ROUND6_OUR_HITS.map(([rank]) => live.ourRound6Lineup[rank - 1]!.name));
    for (const row of rows) expect(attacked.has(row.match(/\*\*(.+?)\*\*/)![1]!)).toBe(false);
    // The war leader (#1, strongest) gets a TH19 base and goes early.
    const lord = rows.findIndex((r) => r.includes('**Lord Thanatos** (#1)'));
    expect(lord).toBeGreaterThanOrEqual(0);
    expect(lord).toBeLessThan(4);
    expect(rows[lord]).toMatch(/→ #\d+ TH19/);
    const waves = embed.fields!.filter((f) => f.name.startsWith('Wave '));
    if (waves.length) {
      // Waves: grouped in order, the war leader anchors wave 1 (support hitters take the lower-TH freebies early).
      expect(waves.map((f) => f.name.split(' (')[0])).toEqual(['Wave 1 — go early', 'Wave 2', 'Wave 3'].filter((n) => waves.some((f) => f.name.startsWith(n))));
      expect(waves[0]!.name).toMatch(/^Wave 1 — go early \(\d+\)$/);
      expect(waves[0]!.value).toContain('**Lord Thanatos** (#1)');
    } else {
      // Older planner, one list: hardest first, every TH18 base after the TH19 bases.
      const th = rows.map((r) => Number(r.match(/ TH(\d+) /)![1]));
      expect(th.indexOf(18) === -1 || th.slice(th.indexOf(18)).every((t) => t === 18)).toBe(true);
    }
    expect(embed.fields!.map((f) => f.name)).toEqual(expect.arrayContaining(['Notes', expect.stringMatching(/^Open bases \(\d+\)$/)]));
    expect(embed.footer?.text).toContain('Live war data');
  });

  it('live preparation: a full plan from both lineups', async () => {
    const live = fakeLiveApi();
    const { payload } = await run('plan', [opt('round', 7)], { env: LIVE_ENV, routes: live.routes });
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Plan — R7 vs Dutch Loyality');
    expect(embed.description).toContain('Preparation day');
    expect(planRows(embed)).toHaveLength(15);
    expect(planRows(embed).map((r) => Number.parseInt(r, 10))).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
  });

  it("without live data: the snapshot's plan when it has one", async () => {
    const withPlan = withCurrent((c) => {
      c.plan = {
        warTag: '#X',
        season: CURRENT_SEASON,
        round: 6,
        state: 'inWar',
        opponent: { tag: '#2CYQGLVQU', name: 'Asya Hunları' },
        generatedAt: '2026-12-08T22:45:00.000Z',
        ourStars: 15,
        theirStars: 18,
        attacksLeft: 9,
        expectedFinalStars: 39.8,
        rows: [
          { attackerTag: '#JPYJVQYG', attackerName: 'Lord Thanatos', attackerRank: 1, attackerTH: 19, defenderTag: '#A', defenderName: 'A', defenderRank: 1, defenderTH: 19, currentStars: 1, pTriple: 0.86, expectedNewStars: 1.8, sequence: 1, note: 'Cleanup: #1 is at 1★ — go for the triple' },
        ],
        openBases: [{ defenderTag: '#A', name: 'A', rank: 1, th: 19, currentStars: 1, bestAttacker: 'Lord Thanatos', bestPTriple: 0.86 }],
        notes: ['Live: 15★ now'],
      } satisfies WarPlan;
    });
    const { payload } = await run('plan', [], { snapshot: withPlan });
    const embed = firstEmbed(payload);
    expect(embed.description).toContain('Plan from the last data update — live re-plans need `COC_API_TOKEN` (see /cwl help).');
    expect(embed.description).toContain('1. **Lord Thanatos** (#1) → #1 TH19 · 86% · +1.8★ — *Cleanup: #1 is at 1★ — go for the triple*');
  });

  it('without live data or a snapshot plan: explains how to enable it, how to split the bases, and who is who', async () => {
    const snapshot = withCurrent((c) => {
      c.liveRound = 6;
      delete c.plan;
      delete c.nextPlan;
      c.remainingOpponents = (c.remainingOpponents ?? []).map(({ round: _round, ...o }) => o);
    });
    const { payload } = await run('plan', [], { snapshot });
    expect(firstEmbed(payload).title).toBe('Plan — Round 6 (live)');
    const text = firstEmbed(payload).description!;
    expect(text).toContain("Round 6 is on battle day, but there's no plan for it in the data.");
    expect(text).toContain('COC_API_TOKEN');
    expect(text).toContain('**How to split the bases**\n• Round 6: their TH mix isn\'t in the data yet — count their bases below TH19 in-game.');
    expect(text).toContain("**Who's who**");
    // "Hardest" is the model's: the lowest 3★ odds for an average attacker, not "the top of their lineup".
    expect(text).toMatch(
      /\*\*Anchors\*\* — hit early, on the hardest bases \(the bases with the lowest 3★ odds for an average attacker\): .*Lord Thanatos \d+%.* \(3★ odds on a top-3 base\)/,
    );
    expect(text).not.toMatch(/top of their lineup|top bases|top base fails/);
  });

  it('uses snapshot targetGuidance tiers when present', async () => {
    const tg: TargetGuidance[] = [
      { tag: '#JPYJVQYG', name: 'Lord Thanatos', th: 19, tier: 'anchor', pSameTH: 0.86, pTop3: 0.84, pBottom3: 0.89, pLowerTH: 0.95, pLeagueAvg: 0.68, advice: 'Take one of their hardest bases early.' },
      { tag: '#2Q082LLY', name: 'Paul', th: 19, tier: 'support', pSameTH: 0.4, pTop3: 0.37, pBottom3: 0.45, pLowerTH: 0.62, pLeagueAvg: 0.68, advice: 'Support: take a TH18 or a bottom-3 base.' },
    ];
    const snapshot = withCurrent((c, s) => {
      delete c.plan;
      delete c.nextPlan;
      s.strategy.targetGuidance = tg;
    });
    const plan = await run('plan', [], { snapshot });
    const text = firstEmbed(plan.payload).description!;
    // Every percentage says what it is for: anchors on a top-3 base, support on a base one TH lower.
    expect(text).toContain('**Anchors** — hit early, on the hardest bases (the bases with the lowest 3★ odds for an average attacker): Lord Thanatos 84% (3★ odds on a top-3 base)');
    expect(text).toContain('**Support** — lower-TH bases (e.g. TH18s) and the bottom of their lineup, weakest first: Paul 62% (3★ odds on a TH18)');
    expect(text).not.toContain('estimated from player ratings');
    const strategy = await run('strategy', [], { snapshot });
    const fields = firstEmbed(strategy.payload).fields!;
    expect(fields.map((f) => f.name)).toEqual(['Anchors (1)', 'Support (1)']);
    expect(fields[1]!.value).toContain('3★ odds on a TH18:\nPaul 62%');
    expect(fields[1]!.value).not.toContain('TH-1');
    const player = await run('player', [opt('player', '#JPYJVQYG')], { snapshot });
    expect(firstEmbed(player.payload).description).toContain(
      '**Anchor** — Take one of their hardest bases early. (3★ odds from their usual lineup spot: top-3 84% · mid 86% · bottom-3 89% · a TH18 95%)',
    );
    // Without the pipeline's advice the tier's own line uses the same meaning of "hardest".
    tg[0] = { ...tg[0]!, advice: undefined as unknown as string };
    const fallbackAdvice = await run('player', [opt('player', '#JPYJVQYG')], { snapshot });
    expect(firstEmbed(fallbackAdvice.payload).description).toContain(
      '**Anchor** — Anchor: take one of their hardest bases early — the bases with the lowest 3★ odds for an average attacker. (3★ odds from their usual lineup spot:',
    );
    expect(allText(fallbackAdvice.payload)).not.toContain('take a top-3 base');
    const anchors = firstEmbed(strategy.payload).fields![0]!.value;
    expect(anchors).toContain('Trusted on the hardest bases (the lowest 3★ odds for an average attacker — 🔒 in /cwl plan): send them early.');
    expect(anchors).not.toContain('reserve the top bases');
  });
});

describe('/cwl lineup', () => {
  it("shows the snapshot's recommendation with IN / bench lists and the why", async () => {
    const { snapshot } = realData();
    const rec = snapshot.current!.lineup!;
    const { payload } = await run('lineup');
    const embed = firstEmbed(payload);
    expect(embed.title).toBe(`Lineup — Round ${rec.round} (${rec.mode})`);
    expect(embed.description).toContain(rec.why.slice(0, 40));
    const playing = embed.fields!.filter((f) => f.name.startsWith('Playing')).flatMap((f) => f.value.split('\n'));
    expect(playing.filter((l) => /^\d+\. \*\*/.test(l))).toHaveLength(rec.candidates.filter((c) => c.selected).length);
    expect(embed.fields!.some((f) => f.name.startsWith('Bench'))).toBe(true);
  });

  it('re-ranks the candidates for another mode, mirroring planner/lineup.ts', async () => {
    const { snapshot } = realData();
    const rec = snapshot.current!.lineup!;
    const fewestWars = Math.min(...rec.candidates.map((c) => c.warsThisSeason));
    const other = (['strongest', 'rotation', 'balanced'] as const).filter((m) => m !== rec.mode);
    for (const mode of other) {
      const { payload } = await run('lineup', [opt('mode', mode)]);
      const embed = firstEmbed(payload);
      expect(embed.title).toBe(`Lineup — Round ${rec.round} (${mode})`);
      expect(embed.description).toContain(`*Re-ranked for ${mode}. The recommended mode right now is ${rec.mode}`);
      const playing = embed.fields!.filter((f) => f.name.startsWith('Playing')).flatMap((f) => f.value.split('\n')).filter((l) => /^\d+\. /.test(l));
      expect(playing).toHaveLength(Math.min(rec.size, rec.candidates.length));
      if (mode === 'rotation') {
        // Everyone with the fewest wars this season plays.
        for (const c of rec.candidates.filter((x) => x.warsThisSeason === fewestWars).slice(0, rec.size)) {
          expect(playing.some((l) => l.includes(`**${c.name.replace(/[\\*_~`|>[\]()]/g, '\\$&')}**`))).toBe(true);
        }
      }
    }
  });

  it('recomputes strength like planner/lineup.ts when the snapshot omits it', async () => {
    const { candidateStrength } = await import('../../src/worker/handlers/lineup');
    const { snapshot } = realData();
    let checked = 0;
    for (const c of snapshot.current!.lineup!.candidates) {
      const player = snapshot.players.find((p) => p.tag === c.tag);
      const { strength, ...withoutStrength } = c;
      const shown = c.reason.match(/Bench: (?:strength )?(\d+)%/);
      const expected = strength ?? (shown ? Number(shown[1]) / 100 : undefined);
      if (expected === undefined || !player?.rating?.xTripleLow) continue;
      expect(Math.abs(candidateStrength(withoutStrength, player) - expected), c.name).toBeLessThan(0.006);
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('balanced re-rank gives priority to players a war behind and short of full medals, not to reserves', async () => {
    const snapshot = withCurrent((c) => {
      c.lineup = { ...c.lineup!, mode: 'strongest' };
    });
    const rec = snapshot.current!.lineup!;
    const { payload } = await run('lineup', [opt('mode', 'balanced')], { snapshot });
    const embed = firstEmbed(payload);
    const playing = embed.fields!.filter((f) => f.name.startsWith('Playing')).flatMap((f) => f.value.split('\n'));
    const bench = embed.fields!.filter((f) => f.name.startsWith('Bench')).flatMap((f) => f.value.split('\n'));
    const knownRounds = new Set(snapshot.current!.wars.filter((w) => w.round < rec.round).map((w) => w.round)).size;
    if (knownRounds >= 2) {
      for (const c of rec.candidates.filter((x) => x.warsThisSeason === 0 && !x.inCurrentLineup)) {
        const line = [...playing, ...bench].find((l) => l.includes(`**${c.name.replace(/[\\*_~`|>[\]()]/g, '\\$&')}**`));
        if (line && bench.includes(line)) expect(line).toContain('Reserve: no war this season');
      }
    }
    expect(playing.filter((l) => /Behind on rotation|Short of full medals/.test(l)).length).toBeGreaterThan(0);
    expect(embed.description).toMatch(/^Balanced: /m);
  });
});

describe('/cwl standings', () => {
  it('8 rows, our clan marked, promotion/demotion chances and the outlook', async () => {
    const { payload } = await run('standings');
    const embed = firstEmbed(payload);
    expect(embed.title).toBe(`Standings — Champion League III (${CURRENT_SEASON})`);
    const table = embed.fields![0]!.value;
    const rows = table.split('\n').filter((l) => /^‎?\s*>?\d+ /.test(l));
    expect(rows).toHaveLength(8);
    expect(rows.find((r) => r.includes('>'))).toMatch(/^\s*>4 Reddit Alpha/);
    expect(table.split('\n')[1]).toMatch(/Up%\s+Dn%$/);
    expect(embed.description).toContain(escapeMarkdown(realData().snapshot.current!.standings.outlook));
  });
});

describe('/cwl review', () => {
  it('defaults to the latest finished war: actual vs expected vs optimal, insights, tagged hits', async () => {
    const { payload } = await run('review');
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Review — R5 vs ZONA D GUERRA!! — Won 42–38');
    expect(embed.description).toMatch(/^\*\*42★\*\* actual · \d+\.\d★ expected from the targets chosen · \d+\.\d★ from the best plan at war start \(one base each\)/);
    // The pipeline's first insight repeats those three numbers: it isn't shown again.
    const review = realData().snapshot.current!.reviews.find((r) => r.round === 5)!;
    const repeated = review.insights.filter((i) => i.includes(`${review.ourStars}★`) && i.includes(`${review.expectedGivenChoices.toFixed(1)}★`) && i.includes(`${review.optimalExpected.toFixed(1)}★`));
    for (const i of repeated) expect(embed.description).not.toContain(escapeMarkdown(i));
    expect(embed.description).not.toContain('1:1');
    expect(embed.fields!.find((f) => f.name.startsWith('Hits worth a look'))?.value).toMatch(/`\d+→\d+` \*\*.+\*\* \d★ \d+% · /);
  });

  it('a chosen round, a past season (detail file), and rounds that cannot be reviewed yet', async () => {
    const r3 = await run('review', [opt('round', 3)]);
    expect(firstEmbed(r3.payload).title).toBe('Review — R3 vs SÓ os top — Lost 38–42');
    const past = await run('review', [opt('round', 4), opt('season', '2026-11-02')]);
    expect(firstEmbed(past.payload).title).toMatch(/^Review — R4 vs UKRAINE DEAF 1 — /);
    expect(firstEmbed(past.payload).url).toBe(`${SITE}#/wars/2026-11-02/4`);
    const snapshot = withCurrent((c) => {
      c.liveRound = 6;
    });
    const live = await runCommand('review', [opt('round', 6)], { snapshot });
    expect(firstEmbed(live.payload).description).toContain('Round 6 is still on battle day');
    const unknownSeason = await runCommand('review', [opt('season', '1999-01')]);
    expect(firstEmbed(unknownSeason.payload).description).toContain('No stored season `1999-01`');
  });
});

describe('/cwl strategy', () => {
  it('recommendations plus tiers (estimated from ratings when the snapshot has no targetGuidance)', async () => {
    const snapshot = snapshotCopy();
    delete snapshot.strategy.targetGuidance;
    const { payload } = await run('strategy', [], { snapshot });
    const embed = firstEmbed(payload);
    expect(embed.title).toBe('Targeting strategy');
    expect(embed.description!.split('\n').filter((l) => l.startsWith('• '))).toHaveLength(Math.min(snapshot.strategy.recommendations.length, 12));
    const names = embed.fields!.map((f) => f.name);
    expect(names[0]).toMatch(/^Anchors \(\d+\)$/);
    expect(embed.fields![0]!.value).toContain('Lord Thanatos');
    expect(names.at(-1)).toBe('About these tiers');
  });
});

describe('/cwl help', () => {
  it('lists every subcommand with options and says whether live data is on', async () => {
    const off = await run('help');
    const text = firstEmbed(off.payload).description!;
    for (const sub of CWL_SUBCOMMANDS.filter((s) => s !== 'help')) expect(text).toContain(`**/cwl ${sub}**`);
    expect(text).toContain('**/cwl player** <player>');
    expect(text).toContain('**/cwl war** [round] [season]');
    expect(text).toContain('**Live data: off**');
    const on = await run('help', [], { env: LIVE_ENV });
    expect(firstEmbed(on.payload).description).toContain('**Live data: on**');
  });
});

describe('degraded data', () => {
  it('every subcommand answers a minimal snapshot (no current, strategy, flags, seasons or model) without errors', async () => {
    const snapshot = minimalSnapshot();
    for (const sub of CWL_SUBCOMMANDS) {
      const options = sub === 'player' ? [opt('player', 'Lord Thanatos')] : [];
      const { payload } = await run(sub, options, { snapshot, loadSiteJson: async () => undefined });
      expect(payload.embeds?.length, sub).toBeGreaterThan(0);
    }
    const plan = await run('plan', [], { snapshot });
    expect(allText(plan.payload)).toContain("**Who's who**");
    const lineup = await run('lineup', [], { snapshot });
    expect(allText(lineup.payload)).toContain('No lineup recommendation right now');
  });

  it('no snapshot at all → a friendly message, not an error', async () => {
    for (const sub of CWL_SUBCOMMANDS.filter((s) => s !== 'help')) {
      const options = sub === 'player' ? [opt('player', 'x')] : [];
      const { payload } = await runCommand(sub, options, { snapshot: null });
      expect(firstEmbed(payload).description, sub).toContain('Stats are unavailable right now');
    }
  });

  it('live data configured but the API is down → stored data with a notice', async () => {
    const snapshot = withCurrent((c) => {
      c.liveRound = 6;
      delete c.battleWar;
    });
    const { payload } = await run('war', [], { snapshot, env: LIVE_ENV, routes: {} });
    expect(firstEmbed(payload).description).toContain("live data couldn't be loaded right now");
    expect(firstEmbed(payload).title).toMatch(/^R5 /);
  });
});

describe('every subcommand on the real snapshot', () => {
  it('stays within Discord limits, with phone-width tables and the data footer', async () => {
    for (const sub of CWL_SUBCOMMANDS) {
      const options = sub === 'player' ? [opt('player', '#JPYJVQYG')] : [];
      const { payload } = await run(sub, options);
      const embed = firstEmbed(payload);
      if (sub !== 'help') expect(embed.footer?.text, sub).toBe(expectedFooter());
    }
  });

  it('the dashboard snapshot on disk, whatever round it is in (e.g. the last round on battle day: no lineup left), answers every subcommand', async () => {
    const disk = diskSnapshot();
    if (!disk) return; // CI: no generated site data
    const generated = Date.parse(disk.snapshot.generatedAt);
    const now = new Date((Number.isFinite(generated) ? generated : NOW.getTime()) + 12 * 60_000);
    for (const sub of CWL_SUBCOMMANDS) {
      const options = sub === 'player' ? [opt('player', '#JPYJVQYG')] : [];
      const { payload } = await run(sub, options, { snapshot: structuredClone(disk.snapshot), loadSiteJson: async () => undefined, now });
      expect(payload.embeds?.length, sub).toBeGreaterThan(0);
    }
  });

  it('every player of the snapshot renders within limits', async () => {
    const { snapshot } = realData();
    for (const p of snapshot.players) await run('player', [opt('player', p.tag)]);
  });
});

describe('wording the war leader acts on', () => {
  it('leaderboard: statistically tied leaders, the form cue, what Rtg is (and that it ignores the scope)', async () => {
    const { payload } = await run('leaderboard');
    const description = firstEmbed(payload).description!;
    const { snapshot } = realData();
    const eligible = snapshot.players
      .filter((p) => p.inCurrentRoster && p.inClan !== false && p.th >= snapshot.config.eligibleMinTH)
      .sort((a, b) => b.rating.xTriple - a.rating.xTriple);
    const lead = eligible[0]!.rating;
    const tied = [eligible[0]!];
    for (const p of eligible.slice(1)) {
      if (Math.abs(lead.skill - p.rating.skill) >= Math.max(lead.skillSd, p.rating.skillSd)) break;
      tied.push(p);
    }
    if (tied.length > 1) {
      expect(description).toContain(`**#1–${tied.length} ≈ tied:** `);
      for (const p of tied) expect(description.split('≈ tied:')[1]!.split('\n')[0]).toContain(escapeMarkdown(p.name));
    } else {
      expect(description).not.toContain('≈ tied');
    }
    const hot = eligible.slice(0, 15).filter((p) => p.streaks.currentTriple >= 10);
    if (hot.length) expect(description).toContain('🔥 **3★ streaks now:** ');
    expect(description).not.toContain('the number to pick hitters by');
    expect(description).toContain('**Rtg** = career rating: 3★ odds vs a same-TH base at a mirror spot');
    expect(description).toContain('±★/a');
    expect(description.split('```')[1]).toContain('±★/a');
    // 24 of 27 eligible have CWL hits: the others are mentioned, not silently missing.
    const withoutHits = snapshot.current!.lineup!.candidates.filter((c) => !(snapshot.players.find((p) => p.tag === c.tag)?.rating?.n ?? 0)).length;
    if (withoutHits) expect(description).toContain(`${withoutHits} more eligible player${withoutHits === 1 ? ' has' : 's have'} no CWL hits yet.`);
    const season = await run('leaderboard', [opt('scope', 'season')]);
    expect(firstEmbed(season.payload).description).toContain('Order = career rating, the same in every scope');
    expect(firstEmbed(payload).description).not.toContain('Order = career rating');
  });

  it('flags: an info-level warning (top hitter goes late) is a note, never a shoutout', async () => {
    const snapshot = snapshotCopy();
    const player = snapshot.players.find((p) => p.inCurrentRoster)!;
    snapshot.flags = [
      { id: 'late', kind: 'late_top_hitter', severity: 'low', playerTag: player.tag, playerName: player.name, season: CURRENT_SEASON, title: 'Opportunity cost: top hitter usually goes late (75% through our order)', detail: 'x' },
      { id: 'praise', kind: 'shoutout', severity: 'info', playerTag: player.tag, playerName: player.name, season: CURRENT_SEASON, title: 'Perfect so far', detail: 'y' },
    ];
    const { payload } = await run('flags', [], { snapshot });
    const fields = firstEmbed(payload).fields!;
    expect(fields.find((f) => f.name === 'Notes')?.value).toContain('Opportunity cost');
    expect(fields.find((f) => f.name === 'Shoutouts')?.value).not.toContain('Opportunity cost');
    expect(firstEmbed(payload).description).toContain('**1** with notes · **1** shoutouts');
    // The older pipeline sent it as 'info' — a note too.
    snapshot.flags[0] = { ...snapshot.flags[0]!, severity: 'info' };
    const info = await run('flags', [], { snapshot });
    expect(firstEmbed(info.payload).fields!.find((f) => f.name === 'Notes')?.value).toContain('Opportunity cost');
    expect(firstEmbed(info.payload).fields!.find((f) => f.name === 'Shoutouts')?.value).not.toContain('Opportunity cost');
    snapshot.flags[0] = { ...snapshot.flags[0]!, severity: 'low' };
    const own = await run('player', [opt('player', player.tag)], { snapshot, loadSiteJson: async () => undefined });
    const activeField = firstEmbed(own.payload).fields!.find((f) => f.name.startsWith('Active flags'))!;
    // The window is stated.
    expect(activeField.name).toBe('Active flags, last 3 seasons (2)');
    const active = activeField.value;
    expect(active).toContain('**Notes** · Opportunity cost');
    expect(active).toContain('**Shoutouts** · Perfect so far');
  });

  it('player: one rating, labelled; tier odds from their usual spot; no "vs top bases"; ±★ explained', async () => {
    const { payload } = await run('player', [opt('player', '#JPYJVQYG')]);
    const embed = firstEmbed(payload);
    expect(embed.description).toContain('Career rating: 3★ odds vs a same-TH base at a mirror spot');
    expect(allText(payload)).not.toContain('vs top bases');
    expect(embed.description).toMatch(/\(3★ odds from their usual lineup spot: top-3 \d+% · mid \d+% · bottom-3 \d+% · a TH18 \d+%\)/);
    expect(embed.description).toContain('*±★ = stars above (+) or below (−) an average attacker on the same bases.*');
    expect(embed.fields!.find((f) => f.name === 'Form')!.value.split('\n')[1]).toMatch(/±★$/);
    expect(allText(payload)).not.toMatch(/\bSoE\b/);
  });

  it('lineup: the rating and the cautious rating for everyone, in every mode', async () => {
    for (const mode of ['auto', 'strongest'] as const) {
      const { payload } = await run('lineup', [opt('mode', mode)]);
      const text = allText(payload);
      expect(text, mode).not.toContain('vs top bases');
      expect(text).not.toMatch(/Bench: strength/);
      expect(text).toMatch(/(Top-3 hitter|Strong pick): rating \d+% \\?\(cautious \d+%\\?\)/);
    }
    const strongest = await run('lineup', [opt('mode', 'strongest')]);
    expect(firstEmbed(strongest.payload).description).toMatch(/Fielding the strongest 15 of \d+ eligible \(TH19\+(, \d+ of them with CWL hits)?\) by cautious rating/);
  });

  it('lineup rotation: says who gets the first spots instead of "reserves (no rotation priority)"', async () => {
    const snapshot = snapshotCopy();
    snapshot.current!.lineup = { ...snapshot.current!.lineup!, mode: 'balanced' };
    const { payload } = await run('lineup', [opt('mode', 'rotation')], { snapshot });
    const description = firstEmbed(payload).description!;
    expect(description).not.toContain('no rotation priority');
    const rec = snapshot.current!.lineup!;
    const noWar = rec.candidates.filter((c) => c.warsThisSeason === 0 && snapshot.players.find((p) => p.tag === c.tag)?.inClan !== false);
    if (noWar.length) {
      const never = noWar.filter((c) => !(snapshot.players.find((p) => p.tag === c.tag)?.rating?.n ?? 0)).length;
      expect(description).toContain(`Rotation counts everyone: ${noWar.length} player${noWar.length === 1 ? '' : 's'} with no war yet`);
      if (never) expect(description).toContain(`(${never} ${never === 1 ? 'has' : 'have'} never attacked in CWL)`);
    }
    // Balanced still explains its reserves.
    const balanced = await run('lineup', [opt('mode', 'balanced')], { snapshot: { ...snapshot, current: { ...snapshot.current!, lineup: { ...rec, mode: 'strongest' } } } });
    if (noWar.length) expect(firstEmbed(balanced.payload).description).toContain('(no rotation priority)');
  });

  it('review and strategy speak plainly: no regret/P(3★)/1:1/TH-1 jargon of our own', async () => {
    const alt = (defenderRank: number) => ({ defenderTag: `#ALT${defenderRank}`, defenderName: 'Alt', defenderRank, expectedNewStars: 2.9, pTriple: 0.9 });
    const snapshot = withCurrent((c) => {
      const review = c.reviews.find((r) => r.round === 5)!;
      const attacks = [...review.attacks].sort((a, b) => a.order - b.order);
      for (const a of attacks) {
        a.regret = 0;
        delete a.bestAlt;
        delete a.planOnTarget;
        a.tags = a.tags.filter((t) => t === 'cleanup');
      }
      // A 1★ overreach whose choice cost the team 0.29★: the best plan had them on #15 and Ciribaski on their base.
      Object.assign(attacks[0]!, { stars: 1, pTriple: 0.55, priorStars: 0, tags: ['overreach', 'low_star'], regret: 0.29, bestAlt: alt(15) });
      attacks[0]!.planOnTarget = { attackerTag: '#L2J0J28L', attackerName: 'Ciribaski', attackerRank: 2 };
      // Under the 0.15★ cut: only a short mention on its tagged line.
      Object.assign(attacks[1]!, { stars: 2, tags: ['late'], regret: 0.1, bestAlt: alt(12) });
      // A 3★ hit is never second-guessed, whatever the regret.
      Object.assign(attacks[2]!, { stars: 3, tags: ['clutch'], regret: 0.4, bestAlt: alt(11) });
      // Older snapshot: no planOnTarget.
      Object.assign(attacks[3]!, { stars: 2, regret: 0.16, bestAlt: alt(10) });
    });
    const review = snapshot.current!.reviews.find((r) => r.round === 5)!;
    const [first, second, third, fourth] = [...review.attacks].sort((a, b) => a.order - b.order);
    const { payload } = await run('review', [], { snapshot });
    const text = allText(payload);
    expect(text).not.toMatch(/regret \d/);
    expect(text).not.toContain('1:1');
    expect(text).not.toContain('Better targets were open');
    const fields = firstEmbed(payload).fields!;
    const best = fields.find((f) => f.name === 'What the best plan had instead')!.value.split('\n');
    // Highest team cost first; the 3★ hit is left out.
    expect(best).toEqual([
      `**${escapeMarkdown(first!.attackerName)}** (#${first!.attackerRank}) took #${first!.defenderRank} for 1★ (55% 3★ odds); the best plan had them on #15 (and Ciribaski on #${first!.defenderRank}), about +0.3★ for the team`,
      expect.stringMatching(new RegExp(`took #${fourth!.defenderRank} for 2★ \\(\\d+% 3★ odds\\); the best plan had them on #10, about \\+0\\.2★ for the team$`)),
    ]);
    const tagged = fields.find((f) => f.name.startsWith('Hits worth a look'))!.value.split('\n');
    // Listed above: no second mention. Under the cut: the short form. 3★: nothing.
    expect(tagged.find((l) => l.includes(`**${escapeMarkdown(first!.attackerName)}**`))).not.toContain('best plan');
    expect(tagged.find((l) => l.includes(`**${escapeMarkdown(second!.attackerName)}**`))).toMatch(
      new RegExp(`· late \\(hit #2 of our 15\\) · best plan had them on #12 \\(about \\+0\\.1★ for the team\\)$`),
    );
    expect(tagged.find((l) => l.includes(`**${escapeMarkdown(third!.attackerName)}**`))).toMatch(/· clutch$/);
    const strategy = await run('strategy');
    expect(allText(strategy.payload)).not.toContain('TH-1');
    const support = firstEmbed(strategy.payload).fields!.find((f) => f.name.startsWith('Support'))!;
    expect(support.value).toContain('3★ odds on a TH18:');
    // Support hitters weakest first (the same order /cwl strategy's TH-gap advice uses).
    const odds = support.value.split('\n')[1]!.split(' · ').map((x) => x.replace(/ \d+%$/, ''));
    const weakest = (realData().snapshot.strategy.targetGuidance ?? []).filter((g) => g.tier === 'support').sort((a, b) => a.pSameTH - b.pSameTH || a.tag.localeCompare(b.tag));
    expect(odds.slice(0, 3)).toEqual(weakest.slice(0, 3).map((g) => escapeMarkdown(g.name)));
  });

  it('repeatsHeader / regretText', async () => {
    const { NOTABLE_REGRET, repeatsHeader, regretText } = await import('../../src/worker/handlers/review');
    const review = { ourStars: 38, expectedGivenChoices: 39.4, optimalExpected: 40.04 };
    expect(repeatsHeader('Lost 38–42: 38★ vs 39.4★ expected from the targets chosen; the best plan projected 40.0★.', review)).toBe(true);
    expect(repeatsHeader('Ikkyo attacked late for 38★ total', review)).toBe(false);
    const bestAlt = { defenderTag: '#X', defenderName: 'x', defenderRank: 15, expectedNewStars: 2.9, pTriple: 0.9 };
    expect(regretText({ regret: 0.29, bestAlt })).toBe('best plan had them on #15 (about +0.3★ for the team)');
    expect(regretText({ regret: 0.29, bestAlt, stars: 3 })).toBeUndefined();
    expect(regretText({ regret: 0.04 })).toBeUndefined();
    expect(regretText({ regret: Number.NaN })).toBeUndefined();
    expect(regretText({ regret: 0.2, defenderRank: 4 })).toBe('best plan had someone else on #4 (about +0.2★ for the team)');
    // Team-level regret is small (p99 ≈ 0.12★ over 281 wars): 0.15★ is the cut for the "What the best plan had instead" field.
    expect(NOTABLE_REGRET).toBe(0.15);
  });
});
