/**
 * Clan configuration + analysis thresholds.
 * Clan-specific values live in /cwl.config.json; everything else has a documented default here.
 */
import rawConfig from '../../cwl.config.json';
import { normalizeTag } from './tags';

export interface CwlConfig {
  clanTag: string;
  clanName: string;
  /** Minimum TH for CWL eligibility under clan policy. */
  eligibleMinTH: number;
  /** Public URL of the GitHub Pages site (used by the bot for links + to fetch the snapshot). */
  siteUrl: string;
  /** IANA timezone used when rendering times for humans. */
  timezone: string;
}

const raw = rawConfig as Partial<CwlConfig>;

export const CONFIG: CwlConfig = {
  clanTag: normalizeTag(raw.clanTag ?? '#JYVRY0L'),
  clanName: raw.clanName ?? 'Reddit Alpha',
  eligibleMinTH: raw.eligibleMinTH ?? 19,
  siteUrl: (raw.siteUrl ?? '').replace(/\/?$/, '/'),
  timezone: raw.timezone ?? 'UTC',
};
