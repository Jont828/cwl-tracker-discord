/**
 * League bonus medals (Snapshot.current.bonus): status badge, summary tiles, candidate tables and the
 * dashboard card. The full list and the published rule live on pages/Bonus.tsx (#/bonus).
 */
import type { BonusRecommendation } from '../../../core/analytics/types';
import { bonusView, gapToCutoff, type BonusCandidate, type BonusView } from '../lib/bonus';
import { DASH, fixed, int, plural, signed } from '../lib/format';
import { hrefs } from '../lib/route';
import { SortableTable, type Column } from './SortableTable';
import { Badge, Card, Empty, PlayerLink, StatTile } from './ui';

export function BonusStatusBadge({ final }: { final: boolean }) {
  return final ? (
    <Badge tone="good" icon="✓" title="The season has ended: this is the final list">
      Final
    </Badge>
  ) : (
    <Badge tone="neutral" icon="◷" title="The season is still running: the count and the order can change">
      So far
    </Badge>
  );
}

/** "4 league + 3 wins" */
export const countBreakdown = (b: Pick<BonusRecommendation, 'base' | 'wins'>): string => `${b.base} league + ${plural(b.wins, 'win')}`;

export function BonusTiles({ bonus, view, league }: { bonus: BonusRecommendation; view: BonusView; league?: string }) {
  const total = bonus.medalsEach !== undefined ? bonus.count * bonus.medalsEach : undefined;
  return (
    <div className="tiles">
      <StatTile label={bonus.final ? 'Bonuses' : 'Bonuses so far'} value={bonus.count} sub={countBreakdown(bonus)} />
      <StatTile
        label="Medals each"
        value={bonus.medalsEach ?? DASH}
        sub={bonus.medalsEach === undefined ? `not known for ${league ?? 'this league'}` : league}
      />
      {view.maxCount !== undefined && view.remainingWars !== undefined ? (
        <StatTile label="If we win the rest" value={`up to ${view.maxCount}`} sub={`${plural(view.remainingWars, 'war')} left · each win adds one`} />
      ) : total !== undefined ? (
        <StatTile label="Medals handed out" value={int(total)} sub={bonus.final ? 'final' : 'so far'} />
      ) : null}
    </div>
  );
}

/** Columns for a candidate table; `ranks` maps tag → overall position (1 = best score). */
function bonusColumns(ranks: Map<string, number>, opts: { full: boolean; cutoff?: number }): Column<BonusCandidate>[] {
  const cols: Column<BonusCandidate>[] = [
    { key: 'pos', header: '#', title: 'Position by score', numeric: true, sortValue: (c) => ranks.get(c.tag) ?? null, defaultDir: 'asc', render: (c) => ranks.get(c.tag) ?? DASH },
    { key: 'name', header: 'Player', rowHeader: true, sortValue: (c) => c.name.toLowerCase(), render: (c) => <PlayerLink tag={c.tag} name={c.name} /> },
    {
      key: 'score',
      header: 'Score',
      title: 'Ranking score: difficulty-adjusted stars (higher = more deserving)',
      numeric: true,
      sortValue: (c) => c.score,
      render: (c) => <strong>{fixed(c.score, 1)}</strong>,
    },
    { key: 'new', header: 'New ★', title: 'Stars added to the war score this season', numeric: true, sortValue: (c) => c.newStars, render: (c) => c.newStars },
  ];
  if (opts.full)
    cols.push({
      key: 'triples',
      header: '3★',
      title: 'Triples out of attacks this season',
      numeric: true,
      sortValue: (c) => c.triples,
      render: (c) => `${c.triples}/${c.attacks}`,
    });
  cols.push(
    {
      key: 'soe',
      header: 'Over exp.',
      title: 'Stars over expected: actual stars minus what an average attacker gets on the same targets',
      numeric: true,
      sortValue: (c) => c.starsOverExpected,
      render: (c) => (
        <span className={c.starsOverExpected >= 0.5 ? 'pos-text' : c.starsOverExpected <= -0.5 ? 'neg-text' : undefined}>{signed(c.starsOverExpected, 1)}</span>
      ),
    },
    { key: 'missed', header: 'Missed', title: 'Missed attacks this season', numeric: true, sortValue: (c) => c.missed, render: (c) => c.missed || DASH },
  );
  if (opts.cutoff !== undefined) {
    const cutoff = opts.cutoff;
    cols.push({
      key: 'gap',
      header: 'Behind',
      title: 'Score still needed to reach the last recommended player',
      numeric: true,
      sortValue: (c) => gapToCutoff(c, cutoff) ?? null,
      defaultDir: 'asc',
      render: (c) => {
        const g = gapToCutoff(c, cutoff);
        return g === undefined ? DASH : g < 0.05 ? 'level' : fixed(g, 1);
      },
    });
  }
  if (opts.full) cols.push({ key: 'why', header: 'Why', render: (c) => <span className="small reason">{c.reason}</span> });
  return cols;
}

/** Overall positions by score (recommended first, then next in line), for the "#" column. */
export function bonusRanks(view: BonusView): Map<string, number> {
  return new Map([...view.recommended, ...view.next].map((c, i) => [c.tag, i + 1]));
}

export function BonusTable({
  rows,
  label,
  ranks,
  full = false,
  cutoff,
  empty,
}: {
  rows: BonusCandidate[];
  label: string;
  ranks: Map<string, number>;
  full?: boolean;
  /** Adds a "Behind" column measured from this score. */
  cutoff?: number;
  empty?: string;
}) {
  return (
    <SortableTable
      label={label}
      rows={rows}
      columns={bonusColumns(ranks, { full, cutoff })}
      rowKey={(c) => c.tag}
      initialSort={{ key: 'pos', dir: 'asc' }}
      empty={empty}
      className="compact"
    />
  );
}

/** "So far" vs final, in one sentence (the numbers are in the tiles). */
export function soFarText(bonus: Pick<BonusRecommendation, 'final' | 'partial' | 'note'>): string {
  if (bonus.partial && bonus.note) return bonus.note;
  return bonus.final
    ? 'Final: the season has ended, so the count and the list are settled.'
    : 'So far: every further war win adds one more bonus, and scores move with every war, so the list can still change.';
}

/** Dashboard card: count, medals each, the recommended list, who's next and who's ruled out. */
export function BonusCard({ bonus, league, remainingWars }: { bonus: BonusRecommendation; league?: string; remainingWars?: number }) {
  const view = bonusView(bonus, remainingWars);
  const ranks = bonusRanks(view);
  const next = view.next.slice(0, 3);
  return (
    <Card
      title="Bonus medals"
      actions={
        <span className="actions-row">
          <BonusStatusBadge final={bonus.final} />
          <a href={hrefs.bonus()}>Full list →</a>
        </span>
      }
      className="bonus-card"
    >
      <BonusTiles bonus={bonus} view={view} league={league} />
      <p className="small muted">{soFarText(bonus)}</p>
      <h3 className="h3">
        Recommended <span className="muted">({view.recommended.length} of {bonus.count})</span>
      </h3>
      <BonusTable rows={view.recommended} label="Recommended for a bonus" ranks={ranks} empty="Nobody is eligible yet." />
      {next.length ? (
        <p className="small bonus-line">
          <strong>Next in line:</strong>{' '}
          {next.map((c, i) => {
            const gap = gapToCutoff(c, view.cutoff);
            return (
              <span key={c.tag}>
                {i ? ', ' : ''}
                <PlayerLink tag={c.tag} name={c.name} /> ({fixed(c.score, 1)}
                {gap === undefined ? '' : gap < 0.05 ? ', level with the cut-off' : `, ${fixed(gap, 1)} behind`})
              </span>
            );
          })}
          {view.next.length > next.length ? <span className="muted"> and {view.next.length - next.length} more</span> : null}
        </p>
      ) : view.recommended.length ? (
        <p className="small bonus-line">Everyone eligible is on the list.</p>
      ) : null}
      {view.disqualified.length ? (
        <p className="small bonus-line">
          <strong>Not eligible:</strong>{' '}
          {view.disqualified.map((c, i) => (
            <span key={c.tag}>
              {i ? '; ' : ''}
              <PlayerLink tag={c.tag} name={c.name} /> — {c.disqualified}
            </span>
          ))}
        </p>
      ) : null}
      <p className="small muted bonus-method">
        <strong>How it's scored:</strong> {bonus.method}
      </p>
    </Card>
  );
}

/** Shown where the snapshot has no bonus recommendation (older snapshots, no current season). */
export function NoBonus() {
  return <Empty>No bonus recommendation in this snapshot yet — it appears once the current season has wars.</Empty>;
}
