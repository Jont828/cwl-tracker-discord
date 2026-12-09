/**
 * Membership: players who left the clan (PlayerSummary.inClan === false) are marked "(left)" in the leaderboard,
 * player and lineup replies, and are left out of the eligible-roster defaults (leaderboard season/recent, target
 * tiers, lineup re-ranks). inClan undefined (unknown) changes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Snapshot, SnapshotPlayer } from '../../src/core/analytics/types';
import { displayWidth, escapeMarkdown, fitWithSuffix, phoneFlexWidth } from '../../src/worker/format';
import { playerChoice, searchPlayers, type PlayerLike } from '../../src/worker/handlers/autocomplete';
import { clearLiveCache } from '../../src/worker/live';
import { clearSiteJsonCache } from '../../src/worker/site-data';
import { allText, firstEmbed, opt, runChecked, snapshotCopy } from './fixtures';

beforeEach(() => {
  clearLiveCache();
  clearSiteJsonCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** The real snapshot with exactly `tags` marked as former members (everyone else in the clan). */
function withFormer(tags: string[], mutate?: (s: Snapshot) => void): Snapshot {
  const s = snapshotCopy();
  for (const p of s.players) p.inClan = !tags.includes(p.tag);
  mutate?.(s);
  return s;
}

function eligible(s: Snapshot): SnapshotPlayer[] {
  return s.players.filter((p) => p.inCurrentRoster && p.th >= s.config.eligibleMinTH).sort((a, b) => b.rating.xTriple - a.rating.xTriple);
}

const tableLines = (text: string) => text.split('```')[1]!.split('\n').filter((l) => /^\s*\d+ /.test(l));

describe('/cwl leaderboard', () => {
  it('leaves former members out of the eligible roster (the default scopes)', async () => {
    const base = snapshotCopy();
    const top = eligible(base)[0]!;
    const { payload } = await runChecked('leaderboard', [], { snapshot: withFormer([top.tag]) });
    const description = firstEmbed(payload).description!;
    expect(description).toContain(`Top 15 of ${eligible(base).length - 1} eligible`);
    expect(tableLines(description).some((l) => l.includes(top.name.slice(0, 8)))).toBe(false);
    expect(description).not.toContain('(left)');
    // Unknown membership (no inClan anywhere) keeps them.
    const unknown = snapshotCopy();
    for (const p of unknown.players) delete p.inClan;
    const all = await runChecked('leaderboard', [], { snapshot: unknown });
    expect(firstEmbed(all.payload).description).toContain(`of ${eligible(base).length} eligible`);
  });

  it('scope all lists them with "(left)", kept when a long name is shortened to the phone width', async () => {
    const top = eligible(snapshotCopy())[0]!;
    const snapshot = withFormer([top.tag], (s) => {
      s.players.find((p) => p.tag === top.tag)!.name = 'Supercalifragilistic Expialidocious';
    });
    const { payload } = await runChecked('leaderboard', [opt('scope', 'all')], { snapshot });
    const description = firstEmbed(payload).description!;
    const marked = tableLines(description).filter((l) => l.includes('(left)'));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(/ Supercal\S*… \(left\) /);
    expect(description).toContain('(left) = no longer in the clan.');
  });
});

describe('/cwl player', () => {
  it('marks a former member in the title and the roster line', async () => {
    const top = eligible(snapshotCopy())[0]!;
    const { payload } = await runChecked('player', [opt('player', top.tag)], { snapshot: withFormer([top.tag]) });
    const embed = firstEmbed(payload);
    expect(embed.title).toBe(`${top.name} (left) · TH${top.th}`);
    expect(embed.description).toContain(`${top.tag} · TH${top.th} · left the clan (last CWL ${top.lastSeason})`);
    const other = eligible(snapshotCopy())[1]!;
    const current = await runChecked('player', [opt('player', other.tag)], { snapshot: withFormer([top.tag]) });
    expect(firstEmbed(current.payload).title).toBe(`${other.name} · TH${other.th}`);
    expect(firstEmbed(current.payload).description).toContain('in the current CWL roster');
  });
});

describe('/cwl lineup', () => {
  it("the pipeline's pick: a selected former member is marked and called out", async () => {
    const rec = snapshotCopy().current!.lineup!;
    const gone = rec.candidates.find((c) => c.selected)!;
    const { payload } = await runChecked('lineup', [], { snapshot: withFormer([gone.tag]) });
    const embed = firstEmbed(payload);
    const playing = embed.fields!.filter((f) => f.name.startsWith('Playing')).map((f) => f.value).join('\n');
    expect(playing).toContain(`**${escapeMarkdown(gone.name)} (left)** — `);
    expect(embed.description).toContain(`**${escapeMarkdown(gone.name)}** left the clan — field the strongest player on the bench instead.`);
  });

  it('a re-rank never picks a former member: benched as "Left the clan", out of the fair share', async () => {
    const rec = snapshotCopy().current!.lineup!;
    const gone = rec.candidates.find((c) => c.selected)!;
    const snapshot = withFormer([gone.tag]);
    for (const mode of (['strongest', 'rotation', 'balanced'] as const).filter((m) => m !== rec.mode)) {
      const { payload } = await runChecked('lineup', [opt('mode', mode)], { snapshot });
      const embed = firstEmbed(payload);
      const playing = embed.fields!.filter((f) => f.name.startsWith('Playing')).flatMap((f) => f.value.split('\n'));
      const bench = embed.fields!.filter((f) => f.name.startsWith('Bench')).flatMap((f) => f.value.split('\n'));
      expect(playing.some((l) => l.includes(`**${escapeMarkdown(gone.name)}`)), mode).toBe(false);
      expect(playing.filter((l) => /^\d+\. /.test(l))).toHaveLength(Math.min(rec.size, rec.candidates.length - 1));
      expect(bench).toContain(`• **${escapeMarkdown(gone.name)} (left)** — Left the clan, can't be fielded`);
      expect(embed.description).toContain(`${gone.name} left the clan and can't be picked.`);
    }
  });
});

describe('target tiers (strategy, plan guidance)', () => {
  it("drop former members, from the snapshot's guidance and from the estimate alike", async () => {
    const top = eligible(snapshotCopy())[0]!;
    const given = withFormer([top.tag]);
    expect(given.strategy.targetGuidance?.some((g) => g.tag === top.tag)).toBe(true);
    const derived = withFormer([top.tag], (s) => delete s.strategy.targetGuidance);
    for (const snapshot of [given, derived]) {
      const { payload } = await runChecked('strategy', [], { snapshot });
      const tiers = firstEmbed(payload).fields!.filter((f) => f.name !== 'About these tiers').map((f) => f.value).join('\n');
      expect(tiers).not.toContain(escapeMarkdown(top.name));
      expect(tiers.length).toBeGreaterThan(0);
    }
  });
});

describe('autocomplete', () => {
  it('labels former members and lists them after current members', () => {
    const players: PlayerLike[] = [
      { tag: '#OLD', name: 'Hook', th: 19, inCurrentRoster: true, inClan: false, rating: { xTriple: 0.9 } },
      { tag: '#NEW', name: 'Hook Jr', th: 19, inCurrentRoster: true, inClan: true, rating: { xTriple: 0.5 } },
    ];
    expect(playerChoice(players[0]!)).toEqual({ name: 'Hook (left) · TH19 · #OLD', value: '#OLD' });
    expect(searchPlayers(players, 'hoo').map((p) => p.tag)).toEqual(['#NEW', '#OLD']);
    expect(searchPlayers(players, '').map((p) => p.tag)).toEqual(['#NEW', '#OLD']);
  });
});

describe('format helpers', () => {
  it('fitWithSuffix keeps the suffix and shortens the text', () => {
    expect(fitWithSuffix('Paul', '(left)', 15)).toBe('Paul (left)');
    expect(fitWithSuffix('Lord Thanatos', '(left)', 12)).toBe('Lord… (left)');
    expect(displayWidth(fitWithSuffix('漢字の名前のプレイヤー', '(left)', 12))).toBeLessThanOrEqual(12);
    expect(fitWithSuffix('Lord Thanatos', '(left)', 5)).toBe('Lord…');
  });

  it('phoneFlexWidth is the room the flex column gets', () => {
    expect(phoneFlexWidth(['#', 'Player', 'Rtg'], [[1, 'x', '86%']], { flex: 1 })).toBe(38 - 1 - 3 - 2);
  });

  it('unknown membership is never marked', async () => {
    const s = snapshotCopy();
    for (const p of s.players) delete p.inClan;
    const { payload } = await runChecked('leaderboard', [opt('scope', 'all')], { snapshot: s });
    expect(allText(payload)).not.toContain('(left)');
  });
});
