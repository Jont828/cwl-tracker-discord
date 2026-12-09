/**
 * Text helpers for generated sentences (flag titles/details, plan notes, lineup reasons, review insights, strategy
 * recommendations, standings outlook, bonus reasons).
 *
 * Bidi isolation: player and clan names can be right-to-left (e.g. "عاشق بلا حبيب"). Dropped into an English sentence,
 * an RTL name pulls the neutral characters and numbers next to it into its own direction — "58★ clear of 7th
 * (عاشق بلا حبيب, demotion zone)" can render with the punctuation and the next numbers reordered, in Discord and on the
 * web alike. Wrapping every name in U+2068 FIRST STRONG ISOLATE … U+2069 POP DIRECTIONAL ISOLATE lays the name out on its
 * own and leaves the rest of the sentence alone. Both marks are invisible and one UTF-16 unit each, so length-based
 * limits (Discord's character counts) see them as two extra characters per name.
 *
 * Only names INSIDE generated sentences are wrapped; structured name fields (playerName, attackerName, name, …) stay
 * plain, so lookups and sorting by name are unaffected.
 */

/** U+2068 FIRST STRONG ISOLATE: starts an isolate whose direction comes from its first strong character. */
export const FSI = '⁨';
/** U+2069 POP DIRECTIONAL ISOLATE: ends the isolate. */
export const PDI = '⁩';

/** Isolate controls (LRI, RLI, FSI, PDI) — stripped from inside a name so the wrapping pair stays balanced. */
const ISOLATE_CONTROLS = /[⁦-⁩]/g;
const HAS_ISOLATE_CONTROL = /[⁦-⁩]/;

/**
 * A name as it should appear inside a generated sentence: wrapped in FSI … PDI. Idempotent (an already wrapped name is
 * returned as is); '' stays ''. Isolate controls inside the name are dropped so a stray PDI can't end the isolate
 * early; embeddings/overrides inside it (U+202A–U+202E) are closed by the PDI.
 */
export function isolateName(name: string): string {
  const s = String(name ?? '');
  if (!s) return '';
  if (s.length > 2 && s.startsWith(FSI) && s.endsWith(PDI) && !HAS_ISOLATE_CONTROL.test(s.slice(1, -1))) return s;
  const inner = s.replace(ISOLATE_CONTROLS, '');
  return inner ? `${FSI}${inner}${PDI}` : '';
}

/** `text` without bidi isolate controls (for plain-text comparisons and search). */
export function stripIsolates(text: string): string {
  return String(text ?? '').replace(ISOLATE_CONTROLS, '');
}
