/**
 * /cwl bonus — league bonus medals from snapshot.current.bonus: count (base + wins), medals each, the scoring
 * rule, recommended players, the next 3 in line and who is disqualified; "so far" vs final wording. Fabricated
 * recommendations + the real snapshot (whatever its bonus section holds) + an oversized one for the limits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BonusRecommendation, Snapshot } from '../../src/core/analytics/types';
import { CWL_COMMAND } from '../../src/worker/commands';
import { byScore, candidateStats, groupCandidates, NEXT_IN_LINE } from '../../src/worker/handlers/bonus';
import { buildHelpMessage } from '../../src/worker/handlers/help';
import { clearLiveCache } from '../../src/worker/live';
import { allText, CURRENT_SEASON, firstEmbed, minimalSnapshot, opt, realData, runChecked, runCommand, withCurrent } from './fixtures';
import { SITE } from './helpers';

beforeEach(() => {
  clearLiveCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Candidate = BonusRecommendation['candidates'][number];

function candidate(name: string, tag: string, score: number, newStars: number, starsOverExpected: number, extra: Partial<Candidate> = {}): Candidate {
  return { tag, name, score, newStars, attacks: 5, triples: 4, starsOverExpected, missed: 0, recommended: false, reason: 'Difficulty-adjusted stars', ...extra };
}

const METHOD = 'Score = stars over an average attacker on the same bases + new stars, so hard bases are never penalised; a missed attack disqualifies; one bonus each.';

/** 2 wins so far in Champion League III: 4 + 2 = 6 bonuses of 87 medals. Candidates deliberately unsorted. */
function fabricated(final = false): BonusRecommendation {
  return {
    season: CURRENT_SEASON,
    count: 6,
    base: 4,
    wins: 2,
    medalsEach: 87,
    final,
    method: METHOD,
    candidates: [
      candidate('Ciribaski', '#L2J0J28L', 22.1, 15, 4.1, { recommended: true }),
      candidate('Lord Thanatos', '#JPYJVQYG', 27.4, 21, 6.4, { recommended: true }),
      candidate('Ikkyo', '#JC9J2YVR', 19.5, 14, 2.5, { recommended: true }),
      candidate('Bench Warmer', '#LQ0GRJCU', 9.2, 8, -1.8),
      candidate('Captain_Hook*', '#9VGPL8QJ', 17.0, 13, 1.0, { recommended: true }),
      candidate('Paul', '#2Q082LLY', 21.0, 14, 3.0, { missed: 1, disqualified: 'Missed 1 attack (round 3)' }),
      candidate('Zed', '#ZZZ', 15.5, 12, 0.5, { recommended: true }),
      candidate('Yan', '#YYY', 14.9, 11, 0.9, { recommended: true }),
      candidate('Xia', '#XXX', 14.0, 10, 1.0),
      candidate('Wes', '#WWW', 13.0, 10, 0.0),
      candidate('Vic', '#VVV', 12.0, 9, -0.5),
      candidate('Uma', '#UUU', 11.0, 9, -1.0, { missed: 2, disqualified: 'Missed 2 attacks' }),
    ],
  };
}

const withBonus = (bonus: BonusRecommendation | undefined, mutate?: (s: Snapshot) => void): Snapshot =>
  withCurrent((c, s) => {
    if (bonus) c.bonus = bonus;
    else delete c.bonus;
    mutate?.(s);
  });

describe('/cwl bonus (fabricated)', () => {
  it('so far: count from base + wins, medals each, the rule, recommended by score, next 3 in line, disqualified with reasons', async () => {
    const { payload, deferred } = await runChecked('bonus', [], { snapshot: withBonus(fabricated()) });
    expect(deferred).toBe(false);
    const embed = firstEmbed(payload);
    expect(embed.title).toBe(`Bonus medals — ${CURRENT_SEASON} (so far)`);
    expect(embed.url).toBe(`${SITE}#/bonus`);
    const lines = embed.description!.split('\n');
    expect(lines[0]).toBe('**6 bonuses so far** · 87 medals each');
    expect(lines[1]).toMatch(/^Champion League III gives 4, plus 1 per war win \(2 so far\)\. (Each win in the \d wars left adds one more\.|A win in the last war adds one more\.)$/);
    expect(lines[2]).toBe(`**How it's scored:** ${METHOD}`);
    expect(embed.fields!.map((f) => f.name)).toEqual(['Recommended so far (6)', 'Next in line', 'Disqualified (2)']);
    expect(embed.fields![0]!.value.split('\n')).toEqual([
      '1. **Lord Thanatos** — score 27.4 · 21 new★ · +6.4 vs expected · 0 missed',
      '2. **Ciribaski** — score 22.1 · 15 new★ · +4.1 vs expected · 0 missed',
      '3. **Ikkyo** — score 19.5 · 14 new★ · +2.5 vs expected · 0 missed',
      '4. **Captain\\_Hook\\*** — score 17.0 · 13 new★ · +1.0 vs expected · 0 missed',
      '5. **Zed** — score 15.5 · 12 new★ · +0.5 vs expected · 0 missed',
      '6. **Yan** — score 14.9 · 11 new★ · +0.9 vs expected · 0 missed',
    ]);
    // Next in line: the best eligible players without a bonus (Paul scores higher but is disqualified).
    expect(embed.fields![1]!.value.split('\n')).toEqual([
      '• **Xia** — score 14.0 · 10 new★ · +1.0 vs expected · 0 missed',
      '• **Wes** — score 13.0 · 10 new★ · 0.0 vs expected · 0 missed',
      '• **Vic** — score 12.0 · 9 new★ · -0.5 vs expected · 0 missed',
    ]);
    // Reasons are markdown-escaped (Discord renders "\(" as "(").
    expect(embed.fields![2]!.value.split('\n')).toEqual(['• **Paul** — Missed 1 attack \\(round 3\\)', '• **Uma** — Missed 2 attacks']);
  });

  it('final: no "so far", says the season is over', async () => {
    const snapshot = withBonus(fabricated(true), (s) => (s.current!.state = 'ended'));
    const { payload } = await runChecked('bonus', [], { snapshot });
    const embed = firstEmbed(payload);
    expect(embed.title).toBe(`Bonus medals — ${CURRENT_SEASON}`);
    expect(embed.description).toContain('**6 bonuses** · 87 medals each');
    expect(embed.description).toContain('Champion League III gives 4, plus 1 per war win (2 wins). Final — the season is over.');
    expect(embed.fields![0]!.name).toBe('Recommended (6)');
    expect(allText(payload)).not.toContain('so far');
  });

  it('marks a recommended player who left the clan, and says when there are fewer eligible players than bonuses', async () => {
    const bonus = fabricated();
    bonus.count = 9;
    const snapshot = withBonus(bonus, (s) => {
      const lord = s.players.find((p) => p.tag === '#JPYJVQYG');
      if (lord) lord.inClan = false;
    });
    const embed = firstEmbed((await runChecked('bonus', [], { snapshot })).payload);
    expect(embed.fields![0]!.value).toContain('1. **Lord Thanatos (left)** — score 27.4');
    expect(embed.description).toContain('Only 6 eligible players for 9 bonuses.');
  });

  it('private: True replies ephemerally', async () => {
    const { response } = await runChecked('bonus', [opt('private', true)], { snapshot: withBonus(fabricated()) });
    expect(response.type).toBe(4);
    expect((response as { data: { flags?: number } }).data.flags).toBe(64);
  });

  it('without a recommendation in the data (older snapshot, no season): a friendly notice', async () => {
    const none = await runChecked('bonus', [], { snapshot: withBonus(undefined) });
    expect(firstEmbed(none.payload).title).toBe('Bonus medals');
    expect(firstEmbed(none.payload).description).toContain("There's no bonus-medal recommendation in the data yet");
    const minimal = await runChecked('bonus', [], { snapshot: minimalSnapshot() });
    expect(firstEmbed(minimal.payload).description).toBe('No CWL season is in the data yet.');
    const unavailable = await runCommand('bonus', [], { snapshot: null });
    expect(firstEmbed(unavailable.payload).description).toContain('Stats are unavailable right now');
  });

  it('nobody eligible / no bonuses', async () => {
    const empty = { ...fabricated(), candidates: [] };
    expect(allText((await runChecked('bonus', [], { snapshot: withBonus(empty) })).payload)).toContain('Nobody is eligible yet.');
    const zero = { ...fabricated(), count: 0, base: 0, wins: 0, candidates: [] };
    expect(allText((await runChecked('bonus', [], { snapshot: withBonus(zero) })).payload)).toContain('No bonuses to hand out.');
  });
});

describe('/cwl bonus (real snapshot)', () => {
  it("renders the snapshot's own recommendation when it has one", async () => {
    const bonus = realData().snapshot.current?.bonus;
    const { payload } = await runChecked('bonus');
    const embed = firstEmbed(payload);
    if (!bonus) {
      // Snapshot from before the bonus section existed.
      expect(embed.description).toContain("There's no bonus-medal recommendation in the data yet");
      return;
    }
    const { recommended, next, disqualified } = groupCandidates(bonus);
    expect(embed.title).toBe(`Bonus medals — ${bonus.season}${bonus.final ? '' : ' (so far)'}`);
    expect(embed.description).toContain(`**${bonus.count} bonus${bonus.count === 1 ? '' : 'es'}${bonus.final ? '' : ' so far'}**`);
    expect(embed.description).toContain(`gives ${bonus.base}, plus 1 per war win`);
    const text = allText(payload);
    for (const c of recommended) expect(text).toContain(candidateStats(c));
    for (const c of next) expect(text).toContain(candidateStats(c));
    if (disqualified.length) expect(embed.fields!.some((f) => f.name === `Disqualified (${disqualified.length})`)).toBe(true);
    expect(recommended.length).toBeLessThanOrEqual(bonus.count);
  });

  it('with a fabricated recommendation for the real roster', async () => {
    const { snapshot } = realData();
    const roster = snapshot.players.filter((p) => p.inCurrentRoster).slice(0, 20);
    const bonus: BonusRecommendation = {
      ...fabricated(),
      candidates: roster.map((p, i) =>
        candidate(p.name, p.tag, 30 - i, p.starsThisSeason ?? 0, 3 - i / 4, { recommended: i < 6, ...(i === 7 ? { missed: 1, disqualified: 'Missed an attack' } : {}) }),
      ),
    };
    const embed = firstEmbed((await runChecked('bonus', [], { snapshot: withBonus(bonus) })).payload);
    expect(embed.fields![0]!.value.split('\n')).toHaveLength(6);
    expect(embed.fields![1]!.value.split('\n')).toHaveLength(NEXT_IN_LINE);
  });
});

describe('/cwl bonus limits and wiring', () => {
  it('an oversized recommendation (many long names and reasons) fits every limit', async () => {
    const names = ['عاشق بلا حبيب الحرب', '漢字の名前のプレイヤー王様', '🔥🔥 Fire _*Lord*_ [AR] 🔥🔥', 'x'.repeat(60), '`code` ~~strike~~ ||spoiler||'];
    const bonus: BonusRecommendation = {
      ...fabricated(),
      count: 30,
      method: `${METHOD} ${'More explanation. '.repeat(400)}`,
      candidates: Array.from({ length: 60 }, (_, i) =>
        candidate(`${names[i % names.length]} ${i}`, `#P${i}`, 100 - i, 30, 9.99, {
          recommended: i < 30,
          ...(i >= 45 ? { missed: 3, disqualified: `Missed ${'many attacks and more '.repeat(10)}` } : {}),
        }),
      ),
    };
    const { raw } = await runChecked('bonus', [], { snapshot: withBonus(bonus) });
    expect(firstEmbed(raw).fields![0]!.name).toBe('Recommended so far (30)');
  });

  it('is a registered subcommand with private:, listed in /cwl help', () => {
    const sub = CWL_COMMAND.options!.find((o) => o.name === 'bonus')!;
    expect(sub.description.length).toBeLessThanOrEqual(100);
    expect(sub.options?.map((o) => o.name)).toEqual(['private']);
    expect(buildHelpMessage('https://example.test/').embeds![0]!.description).toContain(`**/cwl bonus** — ${sub.description}`);
  });

  it("orders by score; ties keep the pipeline's order (its own tie-break)", () => {
    const a = candidate('A', '#A', 10, 5, 0);
    const b = candidate('B', '#B', 10, 6, 0);
    const c = candidate('C', '#C', 11, 1, 0);
    expect([a, b, c].sort(byScore).map((x) => x.name)).toEqual(['C', 'A', 'B']);
    expect([b, a, c].sort(byScore).map((x) => x.name)).toEqual(['C', 'B', 'A']);
    const tied = { ...fabricated(), candidates: [b, a].map((x) => ({ ...x, recommended: true })) };
    expect(groupCandidates(tied).recommended.map((x) => x.name)).toEqual(['B', 'A']);
  });
});
