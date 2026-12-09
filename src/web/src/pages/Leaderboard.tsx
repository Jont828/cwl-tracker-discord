/** Sortable, filterable player table: difficulty-adjusted rating plus raw stats for a chosen window. */
import { useEffect, useMemo, useState } from 'react';
import { RangeBar } from '../components/figures';
import { SortableTable, type Column, type SortState } from '../components/SortableTable';
import { Card, LeftClanBadge, PageHeader, PlayerLink, Segmented, Toggle } from '../components/ui';
import { useSnapshot } from '../lib/context';
import { DASH, fixed, pct, plural, signed } from '../lib/format';
import {
  buildRows,
  DEFAULT_DIR,
  hideFormerByDefault,
  isScope,
  isSortKey,
  sortRows,
  sortValue,
  type LeaderRow,
  type Scope,
  type SortKey,
} from '../lib/leaderboard';
import { hrefs, navigate, replaceQuery } from '../lib/route';

const num = (row: LeaderRow, key: SortKey): number | null => {
  const v = sortValue(row, key);
  return typeof v === 'number' ? v : null;
};

function initialSort(q: URLSearchParams | undefined): SortState<SortKey> {
  const key = q && isSortKey(q.get('sort')) ? (q.get('sort') as SortKey) : 'xTriple';
  const dir = q?.get('dir');
  return { key, dir: dir === 'asc' || dir === 'desc' ? dir : DEFAULT_DIR[key] };
}

export default function LeaderboardPage({ query }: { query?: URLSearchParams }) {
  const snap = useSnapshot();
  const minTH = snap.config.eligibleMinTH;
  const windowSeasons = snap.config.thresholds.windowSeasons;
  const [scope, setScope] = useState<Scope>(() => {
    const s = query?.get('scope');
    return isScope(s) ? s : 'current';
  });
  const [rosterOnly, setRosterOnly] = useState(() => query?.get('roster') !== '0');
  const [eligibleOnly, setEligibleOnly] = useState(() => query?.get('eligible') === '1');
  const [search, setSearch] = useState(() => query?.get('q') ?? '');
  const [sort, setSort] = useState<SortState<SortKey>>(() => initialSort(query));
  // Former members: hidden by default for the current / recent windows, shown all-time; an explicit choice sticks.
  const [formerChoice, setFormerChoice] = useState<boolean | null>(() => {
    const v = query?.get('former');
    return v === 'hide' ? true : v === 'show' ? false : null;
  });
  const membershipKnown = useMemo(() => snap.players.some((p) => p.inClan !== undefined), [snap.players]);
  const hideFormer = membershipKnown && (formerChoice ?? hideFormerByDefault(scope));

  useEffect(() => {
    const p = new URLSearchParams();
    if (scope !== 'current') p.set('scope', scope);
    if (!rosterOnly) p.set('roster', '0');
    if (eligibleOnly) p.set('eligible', '1');
    if (formerChoice !== null) p.set('former', formerChoice ? 'hide' : 'show');
    if (search.trim()) p.set('q', search.trim());
    if (sort.key !== 'xTriple' || sort.dir !== 'desc') {
      p.set('sort', sort.key);
      p.set('dir', sort.dir);
    }
    replaceQuery(p);
  }, [scope, rosterOnly, eligibleOnly, formerChoice, search, sort]);

  const { rows, hiddenFormer } = useMemo(() => {
    const filter = { scope, rosterOnly, eligibleOnly, minTH, query: search };
    const shown = buildRows(snap.players, { ...filter, hideFormer });
    const all = hideFormer ? buildRows(snap.players, filter).length : shown.length;
    return { rows: sortRows(shown, sort.key, sort.dir), hiddenFormer: all - shown.length };
  }, [snap.players, scope, rosterOnly, eligibleOnly, hideFormer, minTH, search, sort]);

  // One shared rating axis for every range bar (lowest interval end, rounded down to 10%).
  const domain = useMemo<[number, number]>(() => {
    const lows = snap.players.map((p) => p.rating.xTripleLow).filter((v) => Number.isFinite(v));
    const lo = Math.max(0, Math.floor(Math.min(0.5, ...lows) * 10) / 10);
    return [lo, 1];
  }, [snap.players]);

  const scopeLabel = scope === 'current' ? 'current season' : scope === 'recent' ? `last ${windowSeasons} seasons` : 'all-time';

  const columns: Column<LeaderRow, SortKey>[] = [
    {
      key: 'name',
      header: 'Player',
      rowHeader: true,
      sortValue: (r) => sortValue(r, 'name'),
      defaultDir: 'asc',
      render: (r) => (
        <span className="name-cell">
          <PlayerLink tag={r.player.tag} name={r.player.name} />
          {r.player.inClan === false ? (
            <>
              {' '}
              <LeftClanBadge />
            </>
          ) : !r.player.inCurrentRoster ? (
            <span className="muted small"> · not in roster</span>
          ) : null}
        </span>
      ),
    },
    {
      key: 'th',
      header: 'TH',
      numeric: true,
      sortValue: (r) => r.player.th,
      render: (r) => (
        <span className={r.eligible ? undefined : 'below-th'} title={r.eligible ? undefined : `Below TH${minTH}`}>
          {r.player.th}
        </span>
      ),
    },
    {
      key: 'xTriple',
      header: 'Rating',
      title: 'xTriple: modelled 3★ chance against an average same-TH base mid-lineup. The bar shows the 80% interval.',
      numeric: true,
      sortValue: (r) => r.player.rating.xTriple,
      render: (r) => {
        const x = r.player.rating;
        return (
          <span className="rating-cell" title={`${pct(x.xTriple)} (80% interval ${pct(x.xTripleLow)}–${pct(x.xTripleHigh)}), ${x.confidence} confidence`}>
            <RangeBar value={x.xTriple} low={x.xTripleLow} high={x.xTripleHigh} domain={domain} />
            <strong>{pct(x.xTriple)}</strong>
            {x.confidence === 'low' ? <span className="conf-low">low conf.</span> : null}
          </span>
        );
      },
    },
    { key: 'attacks', header: 'Att.', title: `Attacks (${scopeLabel})`, numeric: true, sortValue: (r) => num(r, 'attacks'), render: (r) => (r.stats ? r.stats.attacks : DASH) },
    { key: 'tripleRate', header: '3★%', title: `3-star rate (${scopeLabel})`, numeric: true, sortValue: (r) => num(r, 'tripleRate'), render: (r) => pct(num(r, 'tripleRate')) },
    { key: 'avgStars', header: 'Avg ★', title: `Average stars per attack (${scopeLabel})`, numeric: true, sortValue: (r) => num(r, 'avgStars'), render: (r) => fixed(num(r, 'avgStars'), 2) },
    {
      key: 'soePerAttack',
      header: 'SoE/att',
      title: 'Stars over expected per attack: actual stars minus what an average attacker gets on the same targets',
      numeric: true,
      sortValue: (r) => num(r, 'soePerAttack'),
      render: (r) => {
        const v = num(r, 'soePerAttack');
        return <span className={v === null ? undefined : v >= 0.05 ? 'pos-text' : v <= -0.05 ? 'neg-text' : undefined}>{signed(v, 2)}</span>;
      },
    },
    { key: 'lowHits', header: '≤1★', title: `Hits of 1 star or less (${scopeLabel})`, numeric: true, sortValue: (r) => num(r, 'lowHits'), render: (r) => num(r, 'lowHits') ?? DASH },
    { key: 'missed', header: 'Missed', title: `Missed attacks (${scopeLabel})`, numeric: true, sortValue: (r) => num(r, 'missed'), render: (r) => num(r, 'missed') ?? DASH },
    {
      key: 'avgReach',
      header: 'Reach',
      title: 'Average reach: lineup spots above their own (+ = hitting up the map)',
      numeric: true,
      sortValue: (r) => num(r, 'avgReach'),
      render: (r) => signed(num(r, 'avgReach'), 1),
    },
    {
      key: 'avgOrderPct',
      header: 'Order',
      title: 'Average position in our attack order: 0% = hits first, 100% = hits last',
      numeric: true,
      sortValue: (r) => num(r, 'avgOrderPct'),
      render: (r) => pct(num(r, 'avgOrderPct')),
    },
  ];

  return (
    <>
      <PageHeader title="Leaderboard" kicker="Difficulty-adjusted ratings">
        <p className="lead">
          The rating (xTriple) is the model's current, season-aware estimate of each player's 3★ chance against an average
          same-TH base — it adjusts for how hard their targets were, so it doesn't change with the scope below. The other
          columns are raw stats for the chosen window.
        </p>
      </PageHeader>

      <div className="filters" role="group" aria-label="Leaderboard filters">
        <Segmented
          legend="Stats window"
          name="scope"
          value={scope}
          onChange={setScope}
          options={[
            { value: 'current', label: 'Current season' },
            { value: 'recent', label: `Last ${windowSeasons} seasons` },
            { value: 'all', label: 'All-time' },
          ]}
        />
        <Toggle label="Current roster only" checked={rosterOnly} onChange={setRosterOnly} />
        <Toggle label={`Eligible only (TH${minTH}+)`} checked={eligibleOnly} onChange={setEligibleOnly} />
        {membershipKnown ? (
          <Toggle
            label="Hide former members"
            checked={hideFormer}
            onChange={setFormerChoice}
            hint="Players who have left the clan. Hidden by default for the current and recent windows, shown all-time."
          />
        ) : null}
        <label className="search">
          <span className="sr-only">Search players</span>
          <input type="search" placeholder="Search name or tag" value={search} onChange={(e) => setSearch(e.currentTarget.value)} />
        </label>
      </div>

      <Card>
        <SortableTable
          label="Leaderboard"
          caption={<span className="sr-only">Players sorted by {sort.key}, {sort.dir === 'asc' ? 'ascending' : 'descending'}</span>}
          rows={rows}
          columns={columns}
          rowKey={(r) => r.player.tag}
          sort={sort}
          onSortChange={setSort}
          presorted
          onRowClick={(r) => navigate(hrefs.player(r.player.tag))}
          rowClassName={(r) => (r.stats ? undefined : 'inactive')}
          empty="No players match these filters."
          className="leaderboard"
        />
        <p className="small muted table-foot">
          {plural(rows.length, 'player')}
          {hiddenFormer ? ` (${plural(hiddenFormer, 'former member')} hidden)` : ''}. “—” = no attacks in the {scopeLabel}. Rating bar axis: {pct(domain[0])}–{pct(domain[1])}. Click a
          row for the player's page.
        </p>
        <p className="small muted table-foot">
          Rating = modelled 3★ chance against an average same-TH base (bar: 80% range) · Att. = attacks · SoE/att = stars over
          expected per attack: actual stars minus what an average attacker gets on the same targets · ≤1★ = hits of 1★ or
          less · Reach = average spots above their own (+ = hitting up) · Order = where they attack in our order (0% = first,
          100% = last) · <a href={hrefs.about()}>Definitions</a>
        </p>
      </Card>
    </>
  );
}
