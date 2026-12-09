import { describe, expect, it } from 'vitest';
import { Limits } from '../../src/worker/discord';
import {
  codeTable,
  DATA_CREDITS,
  dataFooter,
  discordTimestamp,
  displayWidth,
  endsIn,
  escapeMarkdown,
  fitLines,
  fitWidth,
  fixed,
  formatDuration,
  hasRtl,
  ordinal,
  pct,
  PHONE_WIDTH,
  phoneTable,
  playerLink,
  playerUrl,
  relativeTime,
  signed,
  starCount,
  stars,
  warUrl,
} from '../../src/worker/format';

describe('numbers & stars', () => {
  it('renders star glyphs, clamped and rounded', () => {
    expect(stars(0)).toBe('☆☆☆');
    expect(stars(2)).toBe('★★☆');
    expect(stars(3)).toBe('★★★');
    expect(stars(7)).toBe('★★★');
    expect(stars(-1)).toBe('☆☆☆');
    expect(stars(Number.NaN)).toBe('☆☆☆');
    expect(starCount(2)).toBe('2★');
    expect(starCount(2.456, 1)).toBe('2.5★');
  });

  it('formats percentages, signed and fixed numbers', () => {
    expect(pct(0.523)).toBe('52%');
    expect(pct(0.5234, 1)).toBe('52.3%');
    expect(pct(undefined)).toBe('–');
    expect(pct(Number.NaN)).toBe('–');
    expect(signed(1.25)).toBe('+1.3');
    expect(signed(-0.4)).toBe('-0.4');
    expect(signed(0)).toBe('0.0');
    expect(signed(-0.01)).toBe('0.0');
    expect(fixed(2.346, 2)).toBe('2.35');
    expect(fixed(undefined)).toBe('–');
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 103].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '103rd']);
  });
});

describe('links & markdown', () => {
  it('builds dashboard player links', () => {
    expect(playerUrl('https://jont828.github.io/cwl-tracker-discord/', '#JPYJVQYG')).toBe('https://jont828.github.io/cwl-tracker-discord/#/player/JPYJVQYG');
    expect(playerUrl('https://example.test/site', '#ABC')).toBe('https://example.test/site/#/player/ABC');
    expect(playerLink('Lord_Thanatos [AR]', '#JPYJVQYG', 'https://x.test/')).toBe('[Lord\\_Thanatos \\[AR\\]](https://x.test/#/player/JPYJVQYG)');
  });

  it('builds dashboard war links', () => {
    expect(warUrl('https://jont828.github.io/cwl-tracker-discord/', '2026-12-01', 5)).toBe('https://jont828.github.io/cwl-tracker-discord/#/wars/2026-12-01/5');
    expect(warUrl('https://x.test', '2025-12', 7)).toBe('https://x.test/#/wars/2025-12/7');
  });

  it('escapes markdown so names render literally', () => {
    expect(escapeMarkdown('*bold* _it_ ~~s~~ `c` |sp| > q')).toBe('\\*bold\\* \\_it\\_ \\~\\~s\\~\\~ \\`c\\` \\|sp\\| \\> q');
    expect(escapeMarkdown('# not a header\n- not a list')).toBe('\\# not a header\n\\- not a list');
  });
});

describe('codeTable', () => {
  const header = ['#', 'Player', 'TH', '3★%', 'Rating'];
  const rows = Array.from({ length: 200 }, (_, i) => [i + 1, `Player Number ${i + 1}`, 19, `${90 - (i % 50)}%`, (0.95 - i / 1000).toFixed(2)]);

  it('pads columns: numbers and number-like strings right, text left', () => {
    const out = codeTable(['#', 'Player', '3★%'], [
      [1, 'Lord Thanatos', '100%'],
      [12, 'Al', '7%'],
    ]);
    expect(out.split('\n')).toEqual([
      '```',
      ` # Player${' '.repeat(9)}3★%`,
      '─'.repeat(21),
      ' 1 Lord Thanatos 100%',
      `12 Al${' '.repeat(14)}7%`,
      '```',
    ]);
  });

  it('fits an embed field (1024) and a description (4096), reporting dropped rows', () => {
    for (const maxLength of [Limits.fieldValue, Limits.embedDescription]) {
      const out = codeTable(header, rows, { maxLength });
      expect(out.length).toBeLessThanOrEqual(maxLength);
      expect(out.startsWith('```\n')).toBe(true);
      expect(out.endsWith('\n```')).toBe(true);
      const lines = out.split('\n');
      const shown = lines.length - 5; // fences, header, rule, "more" line
      expect(lines.at(-2)).toBe(`… ${200 - shown} more`);
      expect(shown).toBeGreaterThan(maxLength === 1024 ? 15 : 70);
    }
  });

  it('respects tiny limits and per-column max widths', () => {
    for (const maxLength of [12, 60, 100]) {
      const tiny = codeTable(header, rows, { maxLength });
      expect(tiny.length).toBeLessThanOrEqual(maxLength);
      expect(tiny.split('```').length % 2).toBe(1);
    }
    const out = codeTable(['Player'], [['Supercalifragilistic']], { maxWidth: [8] });
    expect(out.split('\n')[3]).toBe('Superca…');
  });

  it('keeps cells on one line and cannot break out of the code block', () => {
    const out = codeTable(['Name'], [['evil```name\nline2']]);
    expect(out.split('```')).toHaveLength(3);
    expect(out).toContain('evilˋˋˋname line2');
  });

  it('measures wide characters as two columns', () => {
    expect(displayWidth('abc')).toBe(3);
    expect(displayWidth('漢字')).toBe(4);
    expect(displayWidth('😀')).toBe(2);
    expect(displayWidth('★')).toBe(1);
    expect(fitWidth('漢字漢字', 5)).toBe('漢字…');
    const out = codeTable(['Name', 'X'], [['漢字', 1], ['ab', 2]]);
    const [, , , first, second] = out.split('\n');
    expect(displayWidth(first ?? '')).toBe(displayWidth(second ?? ''));
  });
});

describe('phoneTable', () => {
  const header = ['#', 'Player', 'Rtg', '3★%', 'SoE/a', 'Att'];
  const rows = [
    [1, 'Lord Thanatos', '84%', '100%', '+0.18', 8],
    [2, 'A very long player name that would never fit on a phone', '88%', '78%', '+0.04', 150],
    [3, '漢字の名前のプレイヤー', '70%', '—', '—', 0],
  ];

  it('shrinks the flex column so every line fits 38 columns', () => {
    const out = phoneTable(header, rows, { flex: 1 });
    const lines = out.split('\n').slice(1, -1);
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(PHONE_WIDTH);
    expect(out).toContain('Lord Thanatos');
    expect(out).toMatch(/A very long[^\n]*…/);
  });

  it('leaves narrow tables alone and honours a custom width', () => {
    expect(phoneTable(['a', 'b'], [['x', 1]])).toBe(codeTable(['a', 'b'], [['x', 1]]));
    for (const line of phoneTable(header, rows, { flex: 1, width: 30 }).split('\n')) expect(displayWidth(line)).toBeLessThanOrEqual(30);
  });

  it('keeps right-to-left names from reordering the row (zero-width marks)', () => {
    expect(hasRtl('عاشق بلا حبيب')).toBe(true);
    expect(hasRtl('Reddit Alpha')).toBe(false);
    const out = codeTable(['#', 'Clan', '★'], [[7, 'عاشق بلا حبيب', 175], [8, 'Reddit Alpha', 173]]);
    const [, , , rtl, ltr] = out.split('\n');
    expect(rtl!.startsWith('\u200E')).toBe(true);
    expect(rtl).toContain('حبيب\u200E');
    expect(ltr!.startsWith('\u200E')).toBe(false);
    expect(displayWidth(rtl!)).toBe(displayWidth(ltr!));
  });
});

describe('fitLines', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${'x'.repeat(30)}`);

  it('keeps whole lines within the limit and says how many were dropped', () => {
    const out = fitLines(lines, 300);
    expect(out.length).toBeLessThanOrEqual(300);
    const kept = out.split('\n');
    expect(kept.at(-1)).toBe(`… +${50 - (kept.length - 1)} more`);
    expect(kept.slice(0, -1).every((l, i) => l === lines[i])).toBe(true);
  });

  it('returns everything when it fits, and cuts a single huge line', () => {
    expect(fitLines(['a', 'b'], 10)).toBe('a\nb');
    expect(fitLines(['y'.repeat(50)], 10)).toHaveLength(10);
    expect(fitLines(lines, 300, (n) => `(${n} hidden)`).endsWith('hidden)')).toBe(true);
  });
});

describe('time', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');

  it('formats durations compactly', () => {
    expect(formatDuration(30_000)).toBe('<1m');
    expect(formatDuration(45 * 60_000)).toBe('45m');
    expect(formatDuration((3 * 60 + 12) * 60_000 + 59_000)).toBe('3h 12m');
    expect(formatDuration(2 * 3600_000)).toBe('2h');
    expect(formatDuration((2 * 24 + 4) * 3600_000)).toBe('2d 4h');
  });

  it('phrases relative times and war clocks', () => {
    const end = new Date(now + (3 * 60 + 12) * 60_000).toISOString();
    expect(endsIn(end, now)).toBe('ends in 3h 12m');
    expect(endsIn(now - 2 * 3600_000, new Date(now))).toBe('ended 2h ago');
    expect(endsIn('garbage', now)).toBe('');
    expect(relativeTime(now + 90 * 60_000, now)).toBe('in 1h 30m');
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(relativeTime(now + 10_000, now)).toBe('in <1m');
    expect(relativeTime(now - 10_000, now)).toBe('just now');
  });

  it('emits Discord timestamp markup', () => {
    expect(discordTimestamp('2026-12-08T12:00:00Z')).toBe('<t:1796731200:R>');
    expect(discordTimestamp(now, 'f')).toBe('<t:1796731200:f>');
    expect(discordTimestamp('nope')).toBe('–');
  });

  it('builds the data footer: freshness first, then credits', () => {
    const credits = 'Data: ClashKing + CoC API';
    expect(DATA_CREDITS).toBe(credits);
    expect(dataFooter('2026-12-08T11:48:00Z', now)).toBe(`Updated 12m ago · ${credits}`);
    expect(dataFooter(now + 5_000, now)).toBe(`Updated just now · ${credits}`);
    expect(dataFooter(undefined, now)).toBe(credits);
    expect(dataFooter('garbage', now)).toBe(credits);
    expect(dataFooter('2026-12-08T11:48:00Z', now, { live: true })).toBe(`Live war data · snapshot updated 12m ago · ${credits}`);
    expect(dataFooter(undefined, now, { live: true })).toBe(`Live war data · ${credits}`);
    // Live data that is no longer fresh (a refresh failed; the last good data is shown) says how old it is.
    expect(dataFooter('2026-12-08T11:48:00Z', now, { live: true, liveAgeMs: 30_000 })).toBe(`Live war data · snapshot updated 12m ago · ${credits}`);
    expect(dataFooter('2026-12-08T11:48:00Z', now, { live: true, liveAgeMs: 3 * 60_000 + 5_000 })).toBe(
      `Live war data from 3m ago · snapshot updated 12m ago · ${credits}`,
    );
  });
});
