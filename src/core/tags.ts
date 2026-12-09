import type { Tag } from './types';

/**
 * Normalize a Clash of Clans tag: trim, uppercase, ensure a leading '#', and map the letter O to
 * the digit 0 (tags never contain the letter O; players often type it by mistake).
 * Returns '' for empty input.
 */
export function normalizeTag(input: string | null | undefined): Tag {
  if (!input) return '';
  let t = String(input).trim().toUpperCase().replace(/\s+/g, '');
  if (t.startsWith('%23')) t = t.slice(3);
  t = t.replace(/^#+/, '');
  t = t.replace(/O/g, '0');
  return t ? `#${t}` : '';
}

/** Valid tag characters are 0289PYLQGRJCUV. */
export function isValidTag(input: string | null | undefined): boolean {
  const t = normalizeTag(input);
  return /^#[0289PYLQGRJCUV]{3,14}$/.test(t);
}

/** URL path segment for a tag ("#ABC" -> "%23ABC"). */
export function encodeTag(tag: string): string {
  return encodeURIComponent(normalizeTag(tag));
}

/** "#0" is the official API's placeholder for an unscheduled CWL war. */
export function isPlaceholderWarTag(tag: string | null | undefined): boolean {
  const t = normalizeTag(tag);
  return t === '' || t === '#0';
}
