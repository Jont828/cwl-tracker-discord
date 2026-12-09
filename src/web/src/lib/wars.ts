/** War helpers shared by the Wars page (pure; unit-tested). */
import type { WarSummary } from '../../../core/analytics/types';
import { dateTime, relTime } from './format';

type Timing = Pick<WarSummary, 'result' | 'startTime' | 'endTime'>;

export const isEnded = (w: Pick<WarSummary, 'result'>): boolean => w.result === 'win' || w.result === 'loss' || w.result === 'tie';

/**
 * Battle-day timing in the tense the war is in: "starts" (preparation), "ends" (battle day), "ended". A live war
 * whose time has passed since the snapshot was built reads "started" / "ended" rather than promising the past.
 */
export function battleDayLine(war: Timing, now: number): string | undefined {
  const at = (iso: string, future: string, past: string) =>
    `Battle day ${Date.parse(iso) > now ? future : past} ${dateTime(iso)} (${relTime(iso, now)})`;
  switch (war.result) {
    case 'preparation':
      return war.startTime ? at(war.startTime, 'starts', 'started') : undefined;
    case 'inProgress':
      return war.endTime ? at(war.endTime, 'ends', 'ended') : undefined;
    default:
      return war.endTime ? `Battle day ended ${dateTime(war.endTime)}` : undefined;
  }
}

/** The war shown when no round is picked: the one on battle day, else the latest ended one — never an empty prep war first. */
export function defaultWar<W extends Pick<WarSummary, 'result'>>(wars: readonly W[]): W | undefined {
  return wars.find((w) => w.result === 'inProgress') ?? [...wars].reverse().find(isEnded) ?? wars.at(-1);
}
