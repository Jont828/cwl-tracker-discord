/**
 * Group standings with promotion / demotion zones (icon + label + tint, never color alone). An ended season with wars
 * missing from the stored data (Standings.partial) says so above the table: its ranks are not the real final ones.
 */
import type { Standings } from '../../../core/analytics/types';
import { chance, fixed, int } from '../lib/format';
import { incompleteText } from '../lib/seasons';
import { Meter } from './figures';
import { Badge, TableWrap } from './ui';

export function StandingsTable({ standings, ourTag, label = 'Group standings' }: { standings: Standings; ourTag: string; label?: string }) {
  const rows = [...standings.rows].sort((a, b) => a.rank - b.rank);
  const n = rows.length;
  const promo = standings.promotionSpots ?? 0;
  const demo = standings.demotionSpots ?? 0;
  const zoneOf = (rank: number): 'promo' | 'demo' | undefined => (rank <= promo ? 'promo' : rank > n - demo ? 'demo' : undefined);
  const hasChances = rows.some((r) => r.promotionChance !== undefined || r.demotionChance !== undefined);
  const hasLive = rows.some((r) => r.live);
  const incomplete = incompleteText(standings);

  return (
    <>
      {incomplete ? (
        <p className="data-note" role="note">
          <strong>{incomplete}.</strong> Ranks and stars count the stored wars only — the real final table may differ.
        </p>
      ) : null}
      <TableWrap label={label}>
        <table className="data standings">
          <caption className="sr-only">
            {label}: rank, record, stars including the 10-star win bonus, summed destruction
            {hasChances ? ', and simulated promotion and demotion chances' : ''}
          </caption>
          <thead>
            <tr>
              <th scope="col" className="num">
                Rank
              </th>
              <th scope="col">Clan</th>
              <th scope="col" className="num" title="Wins-losses-ties (draws)">
                W-L-T
              </th>
              <th scope="col" className="num" title="Total stars including +10 per war win">
                Stars
              </th>
              <th scope="col" className="num" title="Sum of war destruction % (the tiebreaker)">
                Destr. sum
              </th>
              {hasLive ? (
                <th scope="col" className="num">
                  Live war
                </th>
              ) : null}
              {hasChances ? (
                <>
                  <th scope="col" title="Simulated chance to finish in the promotion zone">
                    Promotion
                  </th>
                  <th scope="col" title="Simulated chance to finish in the demotion zone">
                    Demotion
                  </th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const zone = zoneOf(r.rank);
              const us = r.clanTag === ourTag;
              return (
                <tr key={r.clanTag} className={[zone ? `zone-${zone}` : '', us ? 'us' : ''].filter(Boolean).join(' ') || undefined}>
                  <td className="num rank-cell">
                    {zone ? (
                      <span className={`zone-icon ${zone}`} aria-hidden="true">
                        {zone === 'promo' ? '▲' : '▼'}
                      </span>
                    ) : null}
                    {r.rank}
                    {zone ? <span className="sr-only">{zone === 'promo' ? ' (promotion zone)' : ' (demotion zone)'}</span> : null}
                  </td>
                  <th scope="row" className="clan-cell">
                    <bdi className="clan-name">{r.name}</bdi>
                    {us ? <Badge tone="accent">Us</Badge> : null}
                  </th>
                  <td className="num">
                    {r.wins}-{r.losses}-{r.ties}
                  </td>
                  <td className="num" title={`${r.stars}★ from attacks + ${r.bonusStars}★ win bonus`}>
                    <strong>{int(r.totalStars)}★</strong>
                  </td>
                  <td className="num">{fixed(r.destruction, 1)}%</td>
                  {hasLive ? (
                    <td className="num">{r.live ? `${r.live.stars}–${r.live.opponentStars}` : '—'}</td>
                  ) : null}
                  {hasChances ? (
                    <>
                      <td>
                        <span className="meter-cell">
                          <Meter value={r.promotionChance ?? 0} tone="good" />
                          <span className="num-text">{chance(r.promotionChance)}</span>
                        </span>
                      </td>
                      <td>
                        <span className="meter-cell">
                          <Meter value={r.demotionChance ?? 0} tone="critical" />
                          <span className="num-text">{chance(r.demotionChance)}</span>
                        </span>
                      </td>
                    </>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableWrap>
      {promo || demo ? (
        <p className="zone-legend">
          {promo ? (
            <span>
              <span className="zone-icon promo" aria-hidden="true">
                ▲
              </span>{' '}
              Promotion zone: top {promo}
            </span>
          ) : null}
          {demo ? (
            <span>
              <span className="zone-icon demo" aria-hidden="true">
                ▼
              </span>{' '}
              Demotion zone: bottom {demo}
            </span>
          ) : null}
          <span>Standings: war stars + 10 per win; ties broken by total destruction.</span>
        </p>
      ) : null}
    </>
  );
}
