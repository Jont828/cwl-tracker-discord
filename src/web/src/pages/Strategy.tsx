/** Targeting strategy: recommendations, target tiers, reach / timing curves, TH gaps, top-hitter usage, plan efficiency. */
import type { RateCell, StrategyInsights } from '../../../core/analytics/types';
import { ChartFrame } from '../components/charts/ChartFrame';
import { LineChart } from '../components/charts/LineChart';
import { Meter } from '../components/figures';
import { SortableTable, type Column } from '../components/SortableTable';
import { TIER, TierBadge } from '../components/Tier';
import { Card, Empty, PageHeader, PlayerLink, StatTile, TableWrap } from '../components/ui';
import { useSeasonLabels, useSnapshot } from '../lib/context';
import { DASH, fixed, pct, plural, signed } from '../lib/format';

type Guidance = NonNullable<StrategyInsights['targetGuidance']>[number];
type Usage = StrategyInsights['topHitterUsage'][number];
type Comfort = StrategyInsights['comfortZones'][number];

const rate = (c: RateCell) => (c.n > 0 ? c.tripleRate : null);
const minus = (s: string) => s.replace(/-/g, '−');

const GUIDANCE_COLUMNS: Column<Guidance>[] = [
  { key: 'name', header: 'Player', rowHeader: true, sortValue: (g) => g.name.toLowerCase(), render: (g) => <PlayerLink tag={g.tag} name={g.name} /> },
  { key: 'th', header: 'TH', numeric: true, sortValue: (g) => g.th, render: (g) => g.th },
  { key: 'tier', header: 'Tier', sortValue: (g) => TIER[g.tier].order, defaultDir: 'asc', render: (g) => <TierBadge tier={g.tier} /> },
  { key: 'top3', header: 'Top 3', title: '3★ odds vs a same-TH base in the top 3 of the enemy lineup', numeric: true, sortValue: (g) => g.pTop3, render: (g) => pct(g.pTop3) },
  { key: 'same', header: 'Mid', title: '3★ odds vs an average same-TH base mid-lineup', numeric: true, sortValue: (g) => g.pSameTH, render: (g) => pct(g.pSameTH) },
  { key: 'bottom3', header: 'Bottom 3', title: '3★ odds vs a same-TH base in the bottom 3', numeric: true, sortValue: (g) => g.pBottom3, render: (g) => pct(g.pBottom3) },
  { key: 'lower', header: 'TH − 1', title: '3★ odds vs a base one TH lower', numeric: true, sortValue: (g) => g.pLowerTH, render: (g) => pct(g.pLowerTH) },
  { key: 'advice', header: 'Advice', render: (g) => <span className="small">{g.advice}</span> },
];

const USAGE_COLUMNS: Column<Usage>[] = [
  { key: 'name', header: 'Player', rowHeader: true, sortValue: (u) => u.name.toLowerCase(), render: (u) => <PlayerLink tag={u.tag} name={u.name} /> },
  { key: 'x', header: 'Rating', title: 'xTriple', numeric: true, sortValue: (u) => u.xTriple, render: (u) => pct(u.xTriple) },
  { key: 'n', header: 'Attacks', numeric: true, sortValue: (u) => u.attacks, render: (u) => u.attacks },
  {
    key: 'order',
    header: 'Avg order',
    title: '0% = hits first, 100% = hits last',
    numeric: true,
    sortValue: (u) => u.avgOrderPct,
    render: (u) => (
      <span className="meter-cell">
        <Meter value={u.avgOrderPct} tone={u.avgOrderPct >= 0.7 ? 'critical' : 'accent'} />
        <span className="num-text">{pct(u.avgOrderPct)}</span>
      </span>
    ),
  },
  { key: 'rank', header: 'Avg target', title: 'Average enemy lineup rank of their targets (1 = top)', numeric: true, sortValue: (u) => u.avgDefenderRank, defaultDir: 'asc', render: (u) => `#${fixed(u.avgDefenderRank, 1)}` },
  { key: 'easy', header: 'Easy leftovers', title: 'Hits on easy bases with few bases left open', numeric: true, sortValue: (u) => u.easyLeftoverHits, render: (u) => u.easyLeftoverHits || DASH },
];

const COMFORT_COLUMNS: Column<Comfort>[] = [
  { key: 'name', header: 'Player', rowHeader: true, sortValue: (c) => c.name.toLowerCase(), render: (c) => <PlayerLink tag={c.tag} name={c.name} /> },
  { key: 'x', header: 'Rating', numeric: true, sortValue: (c) => c.xTriple, render: (c) => pct(c.xTriple) },
  {
    key: 'reach',
    header: 'Comfort reach',
    title: 'Highest number of spots above their own where a same-TH base still gives 80%+ 3★ odds',
    numeric: true,
    sortValue: (c) => c.maxComfortReach,
    render: (c) => (c.maxComfortReach >= 1 ? `up to +${c.maxComfortReach}` : c.maxComfortReach === 0 ? 'own spot' : minus(`below own (${c.maxComfortReach})`)),
  },
  { key: 'own', header: 'Own rank', numeric: true, sortValue: (c) => c.ownRank ?? null, defaultDir: 'asc', render: (c) => (c.ownRank ? `#${c.ownRank}` : DASH) },
  { key: 'p', header: '3★ odds at own rank', numeric: true, sortValue: (c) => c.pAtOwnRank ?? null, render: (c) => pct(c.pAtOwnRank) },
];

function RateCurve({
  title,
  subtitle,
  rows,
  ourName,
  note,
}: {
  title: string;
  subtitle: string;
  rows: { label: string; ours: RateCell; league: RateCell }[];
  ourName: string;
  note?: string;
}) {
  if (!rows.length) return <Empty>No data yet.</Empty>;
  const categories = rows.map((r) => minus(r.label));
  const ours = rows.map((r) => rate(r.ours));
  const league = rows.map((r) => rate(r.league));
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      legend={[
        { label: ourName, color: 'var(--accent)', kind: 'line' },
        { label: 'Rest of our groups', color: 'var(--context)', kind: 'line' },
      ]}
      note={note}
      table={{
        head: ['Bucket', `${ourName} 3★`, 'Attacks', 'League 3★', 'Attacks'],
        rows: rows.map((r, i) => ({ key: r.label, cells: [categories[i], pct(ours[i]), r.ours.n, pct(league[i]), r.league.n] })),
      }}
    >
      <LineChart
        label={`${title}: ${ourName} vs the rest of our groups`}
        categories={categories}
        series={[
          { key: 'league', label: 'Rest of our groups', color: 'var(--context)', values: league, context: true },
          { key: 'ours', label: ourName, color: 'var(--accent)', values: ours },
        ]}
        format={(v) => pct(v)}
        clampLo={0}
        clampHi={1}
        height={180}
        markers
        tooltipExtra={(i) => `${ourName}: ${plural(rows[i]!.ours.n, 'attack')} · league: ${plural(rows[i]!.league.n, 'attack')}`}
      />
    </ChartFrame>
  );
}

const thDiffLabel = (d: number) => (d === 0 ? 'Same TH' : d < 0 ? `${-d} TH lower` : `${d} TH higher`);

export default function StrategyPage() {
  const snap = useSnapshot();
  const label = useSeasonLabels();
  const s = snap.strategy;
  const ourName = snap.clan.name;
  const eff = s.planEfficiency;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const avgActual = mean(eff.map((e) => e.actualStars));
  const avgExpected = mean(eff.map((e) => e.expectedGivenChoices));
  const avgOptimal = mean(eff.map((e) => e.optimalExpected));
  const effCats = eff.map((e) => `${label(e.season).short} R${e.round} vs ${e.opponent}`);
  const effAxis = eff.map((e) => `${label(e.season).short}`);

  return (
    <>
      <PageHeader title="Strategy" kicker="Targeting">
        <p className="lead">
          Clan policy is free target choice. These numbers show where that works and where it costs stars: who can be trusted on
          the hardest bases, how reaching up and attacking late actually turn out for us, and how close our target picks get to
          the model's best plan.
        </p>
      </PageHeader>

      <Card title="Recommendations">
        {s.recommendations.length ? (
          <ol className="recs numbered">
            {s.recommendations.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ol>
        ) : (
          <Empty>No recommendations yet.</Empty>
        )}
      </Card>

      <Card
        title="Target guidance"
        subtitle="Modelled 3★ odds on the kinds of bases each eligible roster player might pick"
      >
        {s.targetGuidance?.length ? (
          <>
            <ul className="tier-legend">
              {(Object.keys(TIER) as (keyof typeof TIER)[]).map((t) => (
                <li key={t}>
                  <TierBadge tier={t} /> {TIER[t].blurb}
                </li>
              ))}
            </ul>
            <SortableTable
              label="Target guidance"
              rows={s.targetGuidance}
              columns={GUIDANCE_COLUMNS}
              rowKey={(g) => g.tag}
              initialSort={{ key: 'top3', dir: 'desc' }}
            />
            {s.targetGuidance[0] ? (
              <p className="small muted table-foot">
                Season environment: an average attacker 3★s an average same-TH base {pct(s.targetGuidance[0].pLeagueAvg)} of the time.
              </p>
            ) : null}
          </>
        ) : (
          <Empty>Target tiers aren't in this snapshot yet — see the comfort zones below.</Empty>
        )}
      </Card>

      <div className="grid-2">
        <Card>
          <RateCurve
            title="3★ rate by reach"
            subtitle="Same-TH hits by how far above (+) or below (−) the attacker's own lineup spot"
            rows={s.reachCurve.map((r) => ({ label: r.bucket, ours: r.ours, league: r.league }))}
            ourName={ourName}
            note="Reaching up costs little on average; the risk is player-specific — see the overreach flags."
          />
        </Card>
        <Card>
          <RateCurve
            title="3★ rate by attack timing"
            subtitle="Position in our attack order: 0% = first hit of the war, 100% = last"
            rows={s.timing.map((r) => ({ label: r.bucket, ours: r.ours, league: r.league }))}
            ourName={ourName}
            note="Late hits land on whatever is left; top hitters should go early on the hardest open bases."
          />
        </Card>
      </div>

      <Card title="By TH difference" subtitle="Target TH minus attacker TH">
        <TableWrap label="3-star rate by TH difference">
          <table className="data compact">
            <thead>
              <tr>
                <th scope="col">Target</th>
                <th scope="col" className="num">
                  Our hits
                </th>
                <th scope="col" className="num">
                  Our 3★
                </th>
                <th scope="col" className="num">
                  Our ≤1★
                </th>
                <th scope="col" className="num">
                  League hits
                </th>
                <th scope="col" className="num">
                  League 3★
                </th>
              </tr>
            </thead>
            <tbody>
              {s.thDiff.map((r) => (
                <tr key={r.thDiff}>
                  <th scope="row">{thDiffLabel(r.thDiff)}</th>
                  <td className="num">{r.ours.n}</td>
                  <td className="num">{r.ours.n ? pct(r.ours.tripleRate) : DASH}</td>
                  <td className="num">{r.ours.n ? pct(r.ours.lowRate) : DASH}</td>
                  <td className="num">{r.league.n}</td>
                  <td className="num">{r.league.n ? pct(r.league.tripleRate) : DASH}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      </Card>

      <Card title="Top-hitter usage" subtitle="Are our best attackers spent on the hardest bases, early?">
        {s.topHitterUsage.length ? (
          <SortableTable label="Top-hitter usage" rows={s.topHitterUsage} columns={USAGE_COLUMNS} rowKey={(u) => u.tag} initialSort={{ key: 'x', dir: 'desc' }} />
        ) : (
          <Empty>No top hitters in the window.</Empty>
        )}
      </Card>

      <Card title="Comfort zones" subtitle="How far each player can reach up and keep 80%+ 3★ odds on a same-TH base">
        {s.comfortZones.length ? (
          <SortableTable label="Comfort zones" rows={s.comfortZones} columns={COMFORT_COLUMNS} rowKey={(c) => c.tag} initialSort={{ key: 'x', dir: 'desc' }} />
        ) : (
          <Empty>No comfort-zone data.</Empty>
        )}
      </Card>

      <Card title="Plan efficiency" subtitle="Actual stars vs what the chosen targets were expected to give vs the best plan at war start (one base each)">
        {eff.length ? (
          <>
            <div className="tiles">
              <StatTile label="Actual, per war" value={`${fixed(avgActual, 1)}★`} sub={`${plural(eff.length, 'war')}`} />
              <StatTile label="Expected from our picks" value={`${fixed(avgExpected, 1)}★`} sub={`${signed(avgActual - avgExpected, 1)}★ execution`} />
              <StatTile label="Best plan at war start" value={`${fixed(avgOptimal, 1)}★`} sub={`${signed(avgOptimal - avgExpected, 1)}★ from better targeting`} />
            </div>
            <ChartFrame
              title="Stars per war"
              subtitle="Oldest to newest"
              legend={[
                { label: 'Actual', color: 'var(--series-1)', kind: 'line' },
                { label: 'Expected from our picks', color: 'var(--series-2)', kind: 'line' },
                { label: 'Best plan at war start', color: 'var(--series-3)', kind: 'line' },
              ]}
              table={{
                head: ['War', 'Actual', 'Expected', 'Best plan'],
                rows: eff.map((e, i) => ({
                  key: `${e.season}-${e.round}`,
                  cells: [effCats[i], e.actualStars, fixed(e.expectedGivenChoices, 1), fixed(e.optimalExpected, 1)],
                })),
              }}
            >
              <LineChart
                label="Stars per war: actual, expected from our target picks, and the best plan at war start"
                categories={effCats}
                axisLabels={effAxis}
                series={[
                  { key: 'actual', label: 'Actual', color: 'var(--series-1)', values: eff.map((e) => e.actualStars) },
                  { key: 'expected', label: 'Expected from our picks', color: 'var(--series-2)', values: eff.map((e) => e.expectedGivenChoices) },
                  { key: 'optimal', label: 'Best plan at war start', color: 'var(--series-3)', values: eff.map((e) => e.optimalExpected) },
                ]}
                format={(v) => `${fixed(v, 1)}★`}
                tickFormat={(v) => `${v}`}
                height={220}
              />
            </ChartFrame>
          </>
        ) : (
          <Empty>No reviewed wars yet.</Empty>
        )}
      </Card>
    </>
  );
}
