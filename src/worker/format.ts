/**
 * Formatting helpers shared by the /cwl handlers: stars, percentages, monospace tables for code blocks
 * (always within Discord's 1024/4096 limits, and {@link PHONE_WIDTH} columns wide via {@link phoneTable}),
 * relative times, dashboard links and the data footer.
 */
import { Limits, truncate, truncateMarkdown } from './discord';

/** Embed colors. */
export const COLORS = {
  brand: 0xf0b232,
  good: 0x2ecc71,
  warn: 0xe67e22,
  bad: 0xe74c3c,
  info: 0x5865f2,
  neutral: 0x99aab5,
} as const;

const DASH = '–';
/** Placeholder for "no data" cells (e.g. a 3★ rate with 0 attacks). */
export const NONE = '—';

// ───────────────────────────── Numbers & stars ─────────────────────────────

/** Star glyphs: `stars(2)` → "★★☆". Values are rounded and clamped to 0..max. */
export function stars(n: number, max = 3): string {
  const filled = Number.isFinite(n) ? Math.min(max, Math.max(0, Math.round(n))) : 0;
  return '★'.repeat(filled) + '☆'.repeat(Math.max(0, max - filled));
}

/** Compact star count: `starCount(2)` → "2★", `starCount(2.456, 1)` → "2.5★". */
export function starCount(n: number, digits = 0): string {
  return Number.isFinite(n) ? `${n.toFixed(digits)}★` : DASH;
}

/** Ratio as a percentage: `pct(0.523)` → "52%", `pct(0.5234, 1)` → "52.3%". Non-finite → "–". */
export function pct(ratio: number | null | undefined, digits = 0): string {
  return typeof ratio === 'number' && Number.isFinite(ratio) ? `${(ratio * 100).toFixed(digits)}%` : DASH;
}

/** Fixed decimals; non-finite → "–". */
export function fixed(n: number | null | undefined, digits = 1): string {
  return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits) : DASH;
}

/** Always-signed number: `signed(1.25)` → "+1.3", `signed(-0.4)` → "-0.4", `signed(0)` → "0.0". */
export function signed(n: number | null | undefined, digits = 1): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return DASH;
  const text = n.toFixed(digits);
  return n > 0 && Number(text) !== 0 ? `+${text}` : text.replace(/^-(0\.?0*)$/, '$1');
}

/** "TH19". */
export function thLabel(th: number): string {
  return `TH${th}`;
}

/** Lineup position label: "#2". */
export function rankLabel(rank: number): string {
  return `#${rank}`;
}

/** 1 → "1st", 2 → "2nd", 11 → "11th". */
export function ordinal(n: number): string {
  const mod100 = Math.abs(n) % 100;
  const suffix = mod100 >= 11 && mod100 <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][Math.abs(n) % 10] ?? 'th');
  return `${n}${suffix}`;
}

// ───────────────────────────── Text & links ─────────────────────────────

/** True for absolute http(s) URLs (Discord rejects embeds whose url is anything else). */
export function isHttpUrl(url: string | undefined): url is string {
  return !!url && /^https?:\/\/\S+$/.test(url);
}

/** Escape Discord markdown so a player name renders literally (outside code blocks). */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|>[\]()])/g, '\\$1').replace(/^([#-])/gm, '\\$1');
}

/** Dashboard page of a player: `${siteUrl}#/player/<tag without #>`. */
export function playerUrl(siteUrl: string, tag: string): string {
  const base = siteUrl.replace(/\/*$/, '/');
  return `${base}#/player/${encodeURIComponent(tag.replace(/^#/, ''))}`;
}

/** Markdown link to a player's dashboard page (usable in descriptions and field values, not titles). */
export function playerLink(name: string, tag: string, siteUrl: string): string {
  return `[${escapeMarkdown(name)}](${playerUrl(siteUrl, tag)})`;
}

/** Dashboard page of the bonus-medal recommendation: `${siteUrl}#/bonus`. */
export function bonusUrl(siteUrl: string): string {
  return `${siteUrl.replace(/\/*$/, '/')}#/bonus`;
}

/** Dashboard page of one of our wars: `${siteUrl}#/wars/<season>/<round>`. */
export function warUrl(siteUrl: string, season: string, round: number): string {
  const base = siteUrl.replace(/\/*$/, '/');
  return `${base}#/wars/${encodeURIComponent(season)}/${round}`;
}

/**
 * Join `lines` with newlines in at most `max` characters. Lines that don't fit are replaced by a final
 * "… +N more" line (never cut mid-line unless even the first line is too long).
 */
export function fitLines(lines: readonly string[], max: number, more: (omitted: number) => string = (n) => `… +${n} more`): string {
  const all = lines.join('\n');
  if (all.length <= max) return all;
  const kept: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const sep = kept.length ? 1 : 0;
    const remaining = lines.length - i - 1;
    const tail = remaining > 0 ? more(remaining).length + 1 : 0;
    if (used + sep + line.length + tail > max) break;
    kept.push(line);
    used += sep + line.length;
  }
  if (!kept.length) return truncate(lines[0] ?? '', max);
  const omitted = lines.length - kept.length;
  return omitted > 0 ? `${kept.join('\n')}\n${more(omitted)}` : kept.join('\n');
}

// ───────────────────────────── Monospace tables ─────────────────────────────

/** True for code points a monospace font renders double-width (CJK, Hangul, fullwidth forms, emoji). */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** True for code points that take no column (combining marks, variation selectors, zero-width and bidi marks). */
function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x300 && cp <= 0x36f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  );
}

/** Left-to-right mark: keeps a right-to-left name from reordering the rest of a table row. */
const LRM = '‎';
const RTL = /[֐-ࣿיִ-﷿ﹰ-﻿]/;

/** True when `text` contains Hebrew/Arabic script (rendered right-to-left). */
export function hasRtl(text: string): boolean {
  return RTL.test(text);
}

/** Approximate monospace column width of `text`. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!isZeroWidth(cp)) width += isWide(cp) ? 2 : 1;
  }
  return width;
}

/** Cut `text` to at most `width` columns, ending with "…" when shortened. */
export function fitWidth(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  if (width <= 0) return '';
  let out = '';
  let used = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const w = isZeroWidth(cp) ? 0 : isWide(cp) ? 2 : 1;
    if (used + w > width - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

export type Cell = string | number;
export type Align = 'left' | 'right';

export interface TableOptions {
  /** Per-column alignment. Default: right for columns whose body cells are all numbers, else left. */
  align?: Array<Align | undefined>;
  /** Per-column maximum width in columns; longer cells end with "…". */
  maxWidth?: Array<number | undefined>;
  /** Max characters of the whole block including the ``` fences. Default 1024 (an embed field value). */
  maxLength?: number;
  /** Text between columns. Default one space. */
  gap?: string;
  /** Draw a "─" rule under the header. Default true. */
  rule?: boolean;
  /** Line shown when rows are dropped to fit. Default: n => `… ${n} more`. */
  more?: (omitted: number) => string;
}

/** Make a cell safe inside a code block: single line, no backticks (they could close the block). */
function cellText(cell: Cell): string {
  return String(cell).replace(/[\r\n\t]+/g, ' ').replaceAll('`', 'ˋ');
}

/** Numbers and number-like strings ("93%", "+1.2", "2.5★") are right-aligned by default. */
function looksNumeric(cell: Cell): boolean {
  return typeof cell === 'number' || /^[+-]?\d[\d.,]*\s?[%★x]?$/.test(cell.trim());
}

function pad(text: string, width: number, align: Align): string {
  const fill = ' '.repeat(Math.max(0, width - displayWidth(text)));
  return align === 'right' ? fill + text : text + fill;
}

/**
 * Render rows as a padded monospace table inside a ``` code block. Rows that don't fit in
 * `maxLength` (default 1024; use `Limits.embedDescription` for a description) are replaced by a
 * "… N more" line, so the result can be used as-is in an embed.
 * @example codeTable(['#', 'Player', '3★%'], [[1, 'Lord Thanatos', '93%']])
 */
export function codeTable(header: Cell[] | undefined, rows: Cell[][], opts: TableOptions = {}): string {
  const maxLength = opts.maxLength ?? Limits.fieldValue;
  const gap = opts.gap ?? ' ';
  const more = opts.more ?? ((n: number) => `… ${n} more`);
  const columns = rows.reduce((max, r) => Math.max(max, r.length), header?.length ?? 0);
  const align: Align[] = Array.from({ length: columns }, (_, c) => {
    const explicit = opts.align?.[c];
    if (explicit) return explicit;
    const body = rows.map((r) => r[c]).filter((v): v is Cell => v !== undefined && v !== '' && v !== DASH);
    return body.length > 0 && body.every(looksNumeric) ? 'right' : 'left';
  });
  const headCells = header?.map(cellText);
  const bodyCells = rows.map((r) => Array.from({ length: columns }, (_, c) => cellText(r[c] ?? '')));

  const render = (included: string[][]): string[] => {
    const widths = Array.from({ length: columns }, (_, c) => {
      const natural = included.reduce((max, r) => Math.max(max, displayWidth(r[c] ?? '')), displayWidth(headCells?.[c] ?? ''));
      const cap = opts.maxWidth?.[c];
      return cap !== undefined ? Math.min(cap, natural) : natural;
    });
    // Right-to-left names (Arabic, Hebrew) get a left-to-right mark after them and at the start of the
    // line, so the bidi algorithm can't reorder the row's columns. The marks take no column.
    const line = (cells: string[]) => {
      let rtl = false;
      const text = cells
        .map((cell, c) => {
          const fitted = fitWidth(cell, widths[c] ?? 0);
          if (!hasRtl(fitted)) return pad(fitted, widths[c] ?? 0, align[c] ?? 'left');
          rtl = true;
          return pad(fitted + LRM, widths[c] ?? 0, align[c] ?? 'left');
        })
        .join(gap)
        .trimEnd();
      return rtl ? LRM + text : text;
    };
    const lines: string[] = [];
    if (headCells) {
      lines.push(line(Array.from({ length: columns }, (_, c) => headCells[c] ?? '')));
      if (opts.rule ?? true) lines.push('─'.repeat(widths.reduce((s, w) => s + w, 0) + gap.length * Math.max(0, columns - 1)));
    }
    for (const r of included) lines.push(line(r));
    return lines;
  };
  const block = (lines: string[]) => `\`\`\`\n${lines.join('\n')}\n\`\`\``;

  // Widths only shrink when rows are removed, so the row count found with all-row widths stays valid.
  const all = render(bodyCells);
  const headLines = all.length - bodyCells.length;
  let used = block(all.slice(0, headLines)).length;
  let fit = 0;
  for (; fit < bodyCells.length; fit++) {
    const remaining = bodyCells.length - fit - 1;
    const overflow = remaining > 0 ? more(remaining).length + 1 : 0;
    const lineLength = (all[headLines + fit]?.length ?? 0) + 1;
    if (used + lineLength + overflow > maxLength) break;
    used += lineLength;
  }
  const lines = render(bodyCells.slice(0, fit));
  if (fit < bodyCells.length) lines.push(more(bodyCells.length - fit));
  // Last resort when even the header doesn't fit: cut on a line boundary, keeping the block closed.
  return truncateMarkdown(block(lines), maxLength);
}

/** Widest monospace line that reads well on a phone in portrait (Discord code block). */
export const PHONE_WIDTH = 38;

export interface PhoneTableOptions extends TableOptions {
  /** Column that shrinks (cells end with "…") so every line fits in `width`. Default: the widest column. */
  flex?: number;
  /** Max line width in columns. Default {@link PHONE_WIDTH}. */
  width?: number;
}

interface PhoneLayout {
  flex: number;
  /** Per-column widths capped by opts.maxWidth. */
  capped: number[];
  /** Columns the flex column may use: the line width minus the other columns and the gaps (at least 3). */
  flexBudget: number;
}

function phoneLayout(header: Cell[] | undefined, rows: Cell[][], opts: PhoneTableOptions): PhoneLayout {
  const width = opts.width ?? PHONE_WIDTH;
  const gap = opts.gap ?? ' ';
  const columns = rows.reduce((max, r) => Math.max(max, r.length), header?.length ?? 0);
  const natural = Array.from({ length: columns }, (_, c) =>
    rows.reduce((max, r) => Math.max(max, displayWidth(cellText(r[c] ?? ''))), displayWidth(cellText(header?.[c] ?? ''))),
  );
  const capped = natural.map((w, c) => Math.min(w, opts.maxWidth?.[c] ?? w));
  const flex = opts.flex ?? capped.reduce((best, w, c) => (w > (capped[best] ?? 0) ? c : best), 0);
  const others = capped.reduce((sum, w, c) => (c === flex ? sum : sum + w), 0) + gap.length * Math.max(0, columns - 1);
  return { flex, capped, flexBudget: Math.max(3, width - others) };
}

/**
 * {@link codeTable} whose lines are at most `width` columns (default 38, a phone screen): the `flex`
 * column (usually the name) gives up the width the other columns need.
 */
export function phoneTable(header: Cell[] | undefined, rows: Cell[][], opts: PhoneTableOptions = {}): string {
  const { flex, capped, flexBudget } = phoneLayout(header, rows, opts);
  const maxWidth = [...capped];
  maxWidth[flex] = Math.min(capped[flex] ?? 0, flexBudget);
  return codeTable(header, rows, { ...opts, maxWidth });
}

/**
 * Columns the flex column of {@link phoneTable} can use with these cells (the flex column's own cells don't
 * matter). Use it to fit a cell with {@link fitWithSuffix} before building the table, so a marker survives.
 */
export function phoneFlexWidth(header: Cell[] | undefined, rows: Cell[][], opts: PhoneTableOptions = {}): number {
  return phoneLayout(header, rows, opts).flexBudget;
}

/**
 * `text suffix` in at most `width` columns, shortening `text` (not the suffix) when needed:
 * `fitWithSuffix('Lord Thanatos', '(left)', 12)` → "Lord… (left)".
 */
export function fitWithSuffix(text: string, suffix: string, width: number): string {
  const full = `${text} ${suffix}`;
  if (displayWidth(full) <= width) return full;
  const room = width - displayWidth(suffix) - 1;
  return room >= 2 ? `${fitWidth(text, room)} ${suffix}` : fitWidth(full, width);
}

// ───────────────────────────── Time ─────────────────────────────

export type TimeInput = string | number | Date;

function toMillis(t: TimeInput): number {
  if (t instanceof Date) return t.getTime();
  return typeof t === 'number' ? t : Date.parse(t);
}

/** Compact duration: "2d 4h", "3h 12m", "45m", "<1m" (sign ignored, rounded down). */
export function formatDuration(ms: number): string {
  const totalMinutes = Math.floor(Math.abs(ms) / 60_000);
  if (!Number.isFinite(totalMinutes)) return DASH;
  if (totalMinutes < 1) return '<1m';
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/** "in 3h 12m" / "3h 12m ago"; within a minute: "in <1m" / "just now". */
export function relativeTime(target: TimeInput, now: TimeInput): string {
  const diff = toMillis(target) - toMillis(now);
  if (!Number.isFinite(diff)) return 'unknown time';
  if (Math.abs(diff) < 60_000) return diff > 0 ? 'in <1m' : 'just now';
  return diff > 0 ? `in ${formatDuration(diff)}` : `${formatDuration(diff)} ago`;
}

/** War-clock phrasing: "ends in 3h 12m" / "ended 2h ago". Empty string for an unknown time. */
export function endsIn(end: TimeInput, now: TimeInput): string {
  const diff = toMillis(end) - toMillis(now);
  if (!Number.isFinite(diff)) return '';
  return diff > 0 ? `ends in ${formatDuration(diff)}` : `ended ${formatDuration(diff)} ago`;
}

/**
 * Discord timestamp markup rendered in each viewer's timezone; style "R" shows a live relative time
 * ("in 3 hours"). Styles: t, T, d, D, f, F, R. Not rendered in embed titles, footers or code blocks.
 */
export function discordTimestamp(time: TimeInput, style: 't' | 'T' | 'd' | 'D' | 'f' | 'F' | 'R' = 'R'): string {
  const ms = toMillis(time);
  return Number.isFinite(ms) ? `<t:${Math.floor(ms / 1000)}:${style}>` : DASH;
}

// ───────────────────────────── Footers ─────────────────────────────

/** Attribution shown wherever stats are displayed. */
export const DATA_CREDITS = 'Data: ClashKing + CoC API';
/** Long-form attribution (help message). */
export const DATA_CREDITS_LONG = 'Data: ClashKing API (api.clashk.ing) + Clash of Clans API';

/** Live data older than this is labelled with its age in the footer ("Live war data from 3m ago"). */
export const LIVE_AGE_SHOWN_MS = 90_000;

/**
 * Standard footer for stat replies: data age first, then credits, e.g.
 * "Updated 12m ago · Data: ClashKing + CoC API", or with live war data
 * "Live war data · snapshot updated 12m ago · Data: ClashKing + CoC API" — "Live war data from 3m ago · …" when the
 * live data is older than {@link LIVE_AGE_SHOWN_MS} (a refresh failed and the last good data is shown).
 * @param generatedAt Snapshot.generatedAt
 */
export function dataFooter(generatedAt: TimeInput | undefined, now: TimeInput, opts: { live?: boolean; liveAgeMs?: number } = {}): string {
  const age = generatedAt === undefined ? Number.NaN : toMillis(now) - toMillis(generatedAt);
  const updated = Number.isFinite(age) ? (age < 60_000 ? 'updated just now' : `updated ${formatDuration(age)} ago`) : '';
  if (opts.live) {
    const liveAge = opts.liveAgeMs;
    const live = typeof liveAge === 'number' && Number.isFinite(liveAge) && liveAge >= LIVE_AGE_SHOWN_MS ? `Live war data from ${formatDuration(liveAge)} ago` : 'Live war data';
    return [live, updated && `snapshot ${updated}`, DATA_CREDITS].filter(Boolean).join(' · ');
  }
  return updated ? `${updated.charAt(0).toUpperCase()}${updated.slice(1)} · ${DATA_CREDITS}` : DATA_CREDITS;
}
