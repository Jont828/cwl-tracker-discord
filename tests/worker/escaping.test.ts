/**
 * Text that isn't ours never renders as markdown in a reply: what users type into options (a masked link typed into
 * `player:` or `season:` must not become a clickable link posted by the bot) and player/clan names with markdown
 * characters ("**God’s Son**", "|| HEYECAN ||", "Bae` Gyi") in /cwl lineup and /cwl leaderboard.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { escapeMarkdown } from '../../src/worker/format';
import { quoteInput } from '../../src/worker/handlers/common';
import { clearLiveCache } from '../../src/worker/live';
import { clearSiteJsonCache } from '../../src/worker/site-data';
import { allText, firstEmbed, opt, runChecked, runCommand, snapshotCopy } from './fixtures';

beforeEach(() => {
  clearLiveCache();
  clearSiteJsonCache();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A masked link "](" that isn't escaped (nor inside an inline code span). */
const UNESCAPED_LINK = /(?<!\\)\]\(/;
/** Inline code spans removed (nothing renders inside them). */
const outsideCode = (text: string) => text.replace(/`[^`\n]*`/g, '');

describe('typed option values are echoed as inline code', () => {
  const LINKS = ['[Claim CWL bonus medals](https://evil.example/login)', 'x [Free medals](https://a.example/x) y', '[discord.gift/x](https://t.ly/a)'];

  it('player and flags: no masked link, no markdown outside a code span', async () => {
    for (const input of LINKS) {
      for (const sub of ['player', 'flags'] as const) {
        const { payload, raw } = await runCommand(sub, [opt('player', input)]);
        expect(raw, sub).toBeUndefined(); // a UserError
        const text = allText(payload);
        expect(outsideCode(text), `${sub}: ${input}`).not.toMatch(UNESCAPED_LINK);
        expect(outsideCode(text)).not.toContain('https://');
        expect(text).toContain(quoteInput(input));
      }
    }
  });

  it('war and review season: no masked link', async () => {
    for (const input of ['[Pick roster](https://a.ex/y)', '||spoiler|| **bold** `c`']) {
      for (const sub of ['war', 'review'] as const) {
        const { payload } = await runCommand(sub, [opt('season', input)]);
        const text = firstEmbed(payload).description!;
        expect(text, `${sub}: ${input}`).toMatch(/^No stored season `/);
        expect(outsideCode(text)).not.toMatch(UNESCAPED_LINK);
        expect(outsideCode(text)).not.toMatch(/\|\||\*\*bold/);
      }
    }
  });

  it('quoteInput: one line, no backticks, cut to length', () => {
    expect(quoteInput('a`b')).toBe('`aˋb`');
    expect(quoteInput('line\none')).toBe('`line one`');
    expect(quoteInput('x'.repeat(100), 10)).toBe(`\`${'x'.repeat(9)}…\``);
  });
});

describe('names with markdown characters', () => {
  const NAMES = ['**Bold**', '|| S ||', 'a`b', '~~gone~~'];

  it('/cwl lineup (re-rank and the pipeline’s own pick): names in the explanation are escaped', async () => {
    const snapshot = snapshotCopy();
    const rec = snapshot.current!.lineup!;
    const byTag = new Map(snapshot.players.map((p) => [p.tag, p]));
    // Four candidates renamed; the lineup set in-game is known (swaps), one renamed player left the clan.
    rec.candidates.slice(0, 4).forEach((c, i) => {
      c.name = NAMES[i]!;
      const p = byTag.get(c.tag);
      if (p) p.name = NAMES[i]!;
    });
    rec.candidates.forEach((c, i) => (c.inCurrentLineup = i % 2 === 0));
    const gone = byTag.get(rec.candidates[3]!.tag);
    if (gone) gone.inClan = false;
    rec.changes = { in: rec.candidates.slice(0, 2).map((c) => ({ tag: c.tag, name: c.name })), out: rec.candidates.slice(2, 4).map((c) => ({ tag: c.tag, name: c.name })) };
    rec.why = `${rec.why} Vs the lineup set now: in ${NAMES[0]} and ${NAMES[1]}; out ${NAMES[2]} and ${NAMES[3]}.`;
    for (const mode of ['strongest', 'auto'] as const) {
      const { payload } = await runChecked('lineup', [opt('mode', mode)], { snapshot });
      const description = firstEmbed(payload).description!;
      for (const name of NAMES) {
        if (!description.includes(escapeMarkdown(name))) continue;
        // Wherever a name appears, it appears escaped — never raw.
        expect(description.split(escapeMarkdown(name)).join(''), `${mode}: ${name}`).not.toContain(name);
      }
      if (mode === 'auto') for (const name of NAMES) expect(description, name).toContain(escapeMarkdown(name));
      else expect(description).toContain(`${escapeMarkdown(NAMES[3]!)} left the clan and can't be picked.`);
      expect(description).not.toMatch(/(?<!\\)\*\*Bold(?<!\\)\*\*/);
      expect(description).not.toMatch(/(?<!\\)\|\| S (?<!\\)\|\|/);
    }
  });

  it('the clan name is escaped in /cwl leaderboard scope:all and /cwl standings', async () => {
    const snapshot = snapshotCopy();
    snapshot.clan.name = '```Reddit_Alpha*';
    snapshot.current!.liveRound = 6;
    snapshot.current!.remainingOpponents = [{ tag: '#2CYQGLVQU', name: 'Asya Hunları', round: 6 }];
    const board = await runChecked('leaderboard', [opt('scope', 'all')], { snapshot });
    expect(firstEmbed(board.payload).description).toContain(`players who have attacked for ${escapeMarkdown('```Reddit_Alpha*')}`);
    const standings = await runChecked('standings', [], { snapshot });
    expect(firstEmbed(standings.payload).fields!.some((f) => f.name === `${escapeMarkdown('```Reddit_Alpha*')} still to play`)).toBe(true);
  });
});
