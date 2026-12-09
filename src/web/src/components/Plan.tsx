/**
 * War plan (target assignment, grouped into attack waves, with reserved bases, the backups holding their hit and
 * take-overs once reservations lapse, and how hard each base is) and lineup recommendation cards for the dashboard.
 * Every one of those is an optional plan field: plans without them render as one table in suggested order.
 */
import { useMemo, useState } from 'react';
import type { LineupCandidate, LineupRecommendation, PlanRow, WarPlan } from '../../../core/analytics/types';
import { useFormerMembers, useNow, useOptionalSnapshot } from '../lib/context';
import { dateTime, dayTime, fixed, pct, points, relTime, thLabel } from '../lib/format';
import {
  hardestLabel,
  hasBaseDifficulty,
  planNotes,
  planWaves,
  releaseState,
  remindAt,
  reservations,
  rowNote,
  WAVES,
  type Reservation,
} from '../lib/plan';
import { SortableTable, type Column } from './SortableTable';
import { Badge, Card, LeftClanBadge, NameList, PlayerLink, StatTile } from './ui';

const PREMIUM_TITLE =
  "Skill premium: this attacker's 3★ odds on this base minus the best other attacker's. Top hitters' bases are held even when it is small.";

/** Reserved badge plus backup and skill premium (the release time is plan-wide, see ReserveNote). */
function ReserveInfo({ row }: { row: PlanRow }) {
  return (
    <span className="reserve-line">
      {row.backupName ? (
        <>
          Backup{' '}
          {row.backupTag ? <PlayerLink tag={row.backupTag} name={row.backupName} /> : <bdi>{row.backupName}</bdi>}
        </>
      ) : (
        'No backup named'
      )}
      {row.premium !== undefined && Number.isFinite(row.premium) ? (
        <span title={PREMIUM_TITLE}> · skill premium {points(row.premium)}</span>
      ) : null}
    </span>
  );
}

/**
 * A backup holding their own hit for a reserved base ("Holding hit as backup for X on #1 until Tue 9:45 PM"), or — once
 * reservations have lapsed — a take-over ("Takes #3 now — held for X"). Local times (the planner's notes carry UTC).
 */
function HandoverLine({ row, releaseAt, now }: { row: PlanRow; releaseAt?: string; now: number }) {
  if (row.takesOverFrom) {
    return (
      <span className="reserve-line">
        Takes #{row.defenderRank} now — held for <PlayerLink tag={row.takesOverFrom.attackerTag} name={row.takesOverFrom.attackerName} />
      </span>
    );
  }
  const b = row.backupFor;
  if (!b) return null;
  const anchor = <PlayerLink tag={b.attackerTag} name={b.attackerName} />;
  const release = releaseState(releaseAt, now);
  const at = release.releaseAt ? <time dateTime={release.releaseAt}>{dayTime(release.releaseAt)}</time> : null;
  return (
    <span className="reserve-line">
      {release.released ? (
        <>
          Backup for {anchor} on #{b.defenderRank}, released {at} — take #{b.defenderRank} if it is still open
        </>
      ) : (
        <>
          Holding hit as backup for {anchor} on #{b.defenderRank} until {at ?? '2h before the end'}
        </>
      )}
    </span>
  );
}

const DIFFICULTY_TITLE = "An average hitter's 3★ odds on this base (lower = harder) — how hard the base is, whoever takes it";

/** Plan table columns; `showDifficulty` adds how hard each base is (plans that carry it). */
function planColumns(releaseAt: string | undefined, now: number, showDifficulty: boolean): Column<PlanRow>[] {
  const cols: Column<PlanRow>[] = [
    { key: 'seq', header: 'Go', title: 'Suggested attack order (1 = first)', numeric: true, sortValue: (r) => r.sequence, defaultDir: 'asc', render: (r) => r.sequence },
    {
      key: 'attacker',
      header: 'Attacker',
      sortValue: (r) => r.attackerRank,
      defaultDir: 'asc',
      render: (r) => (
        <span>
          <span className="muted">#{r.attackerRank}</span> <PlayerLink tag={r.attackerTag} name={r.attackerName} />{' '}
          <span className="muted small">{thLabel(r.attackerTH)}</span>
        </span>
      ),
    },
    {
      key: 'target',
      header: 'Target',
      sortValue: (r) => r.defenderRank,
      defaultDir: 'asc',
      render: (r) => (
        <span className="target-cell">
          <span>
            <strong>#{r.defenderRank}</strong> <bdi>{r.defenderName}</bdi> <span className="muted small">{thLabel(r.defenderTH)}</span>
            {r.reserved ? (
              <>
                {' '}
                <Badge tone="accent" icon="◆" title="Held for this attacker until the release time">
                  Reserved
                </Badge>
              </>
            ) : null}
            {r.backupFor ? (
              <>
                {' '}
                <Badge tone="neutral" icon="◇" title="Holds their own hit as the named backup for a reserved base">
                  Backup
                </Badge>
              </>
            ) : null}
            {r.slot && r.slot > 1 ? (
              <>
                {' '}
                <Badge tone="neutral" title="A second attempt on this base if the first hit doesn't triple it">
                  Cleanup
                </Badge>
              </>
            ) : null}
          </span>
          {r.reserved ? <ReserveInfo row={r} /> : null}
          <HandoverLine row={r} releaseAt={releaseAt} now={now} />
        </span>
      ),
    },
    { key: 'now', header: 'On base', title: 'Best stars already on this base', numeric: true, sortValue: (r) => r.currentStars, render: (r) => `${r.currentStars}★` },
    { key: 'p3', header: '3★ odds', title: "The model's chance this attacker triples this base", numeric: true, sortValue: (r) => r.pTriple, render: (r) => pct(r.pTriple) },
  ];
  if (showDifficulty) {
    cols.push({
      key: 'avg',
      header: 'Avg hitter',
      title: DIFFICULTY_TITLE,
      numeric: true,
      defaultDir: 'asc',
      sortValue: (r) => r.avgPTriple ?? null,
      render: (r) => {
        const hardest = hardestLabel(r.hardness);
        return (
          <span>
            {pct(r.avgPTriple)}
            {hardest ? <span className="muted small"> · {hardest}</span> : null}
          </span>
        );
      },
    });
  }
  cols.push(
    { key: 'gain', header: 'Exp. +★', title: 'Expected new stars from this hit', numeric: true, sortValue: (r) => r.expectedNewStars, render: (r) => fixed(r.expectedNewStars, 2) },
    {
      key: 'note',
      header: 'Note',
      render: (r) => {
        const note = rowNote(r);
        return note ? <span className="small">{note}</span> : <span className="muted">—</span>;
      },
    },
  );
  return cols;
}

const rowKey = (r: PlanRow) => `${r.attackerTag}-${r.defenderTag}-${r.slot ?? 1}`;

/** The nudge for anchors who haven't attacked yet, while it is still ahead. `anchor` names the one anchor, if one. */
function Reminder({ iso, now, anchor }: { iso?: string; now: number; anchor?: string }) {
  if (!iso || Date.parse(iso) <= now) return null;
  const at = (
    <>
      <time dateTime={iso}>{dayTime(iso)}</time> ({relTime(iso, now)})
    </>
  );
  return anchor ? (
    <>
      {' '}
      Remind <bdi>{anchor}</bdi> at {at} if they haven't attacked.
    </>
  ) : (
    <>
      {' '}
      Remind anchors who haven't attacked at {at}.
    </>
  );
}

/** When reserved bases are released to their backups (one plan-wide time), naming the backup when there's one base. */
function ReserveNote({ list, now }: { list: Reservation[]; now: number }) {
  const first = list[0];
  if (!first) return null;
  const one = list.length === 1;
  const iso = first.releaseAt;
  const base = `#${first.row.defenderRank}`;
  const held = one ? (
    <>
      {base} is held for <bdi>{first.row.attackerName}</bdi>
    </>
  ) : (
    'Reserved bases are held for their attackers'
  );
  const backup = first.row.backupName;
  const takeover = (when: string) =>
    one ? (
      <>
        If it is still open {when}, {backup ? <bdi>{backup}</bdi> : 'anyone'} {backup ? 'takes' : 'can take'} it.
      </>
    ) : (
      `If one is still open ${when}, its backup takes it.`
    );
  return (
    <div className="reserve-note" role="note">
      <span className="reserve-mark" aria-hidden="true">
        ◆
      </span>
      <p>
        {!iso ? (
          <>
            <strong>{held}.</strong> {takeover('late in the war')}
          </>
        ) : first.released ? (
          <>
            <strong>
              Released <time dateTime={iso}>{dayTime(iso)}</time> ({relTime(iso, now)}).
            </strong>{' '}
            {one ? (
              backup ? (
                <>
                  <bdi>{backup}</bdi> takes {base} if it is still open.
                </>
              ) : (
                `${base} is open to anyone.`
              )
            ) : (
              'Each backup takes its reserved base if it is still open.'
            )}
          </>
        ) : (
          <>
            <strong>
              {held} until <time dateTime={iso}>{dayTime(iso)}</time> ({relTime(iso, now)}).
            </strong>{' '}
            {takeover('then')}
            <Reminder iso={remindAt(iso)} now={now} anchor={one ? first.row.attackerName : undefined} />
          </>
        )}
      </p>
    </div>
  );
}

export function PlanCard({ plan, title }: { plan: WarPlan; title: string }) {
  const now = useNow();
  const [showBases, setShowBases] = useState(false);
  const waves = planWaves(plan.rows);
  const reserved = reservations(plan, now);
  const notes = planNotes(plan.notes, reserved.length > 0);
  const showDifficulty = hasBaseDifficulty(plan.rows);
  const columns = useMemo(() => planColumns(plan.releaseAt, now, showDifficulty), [plan.releaseAt, now, showDifficulty]);
  return (
    <Card
      title={title}
      subtitle={
        <>
          Round {plan.round} vs <bdi>{plan.opponent.name}</bdi> · planned <span title={dateTime(plan.generatedAt)}>{relTime(plan.generatedAt, now)}</span>
        </>
      }
    >
      <div className="tiles">
        <StatTile label="Score now" value={`${plan.ourStars}–${plan.theirStars}`} />
        <StatTile
          label="Attacks left"
          value={plan.attacksLeft}
          sub={plan.theirAttacksLeft !== undefined ? `${plan.theirAttacksLeft} left for them` : undefined}
        />
        <StatTile label="Expected final" value={`${fixed(plan.expectedFinalStars, 1)}★`} sub="current stars + plan" />
      </div>
      {notes.length ? (
        <ul className="notes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      <ReserveNote list={reserved} now={now} />
      {waves ? (
        waves.map((g) => (
          <div className="wave" key={g.wave}>
            <h3 className="h3 wave-head">
              {WAVES[g.wave].title} <span className="muted">({g.rows.length})</span>
            </h3>
            <p className="wave-blurb">{WAVES[g.wave].blurb}</p>
            <SortableTable
              label={`${title}: ${WAVES[g.wave].title}`}
              rows={g.rows}
              columns={columns}
              rowKey={rowKey}
              initialSort={{ key: 'seq', dir: 'asc' }}
              rowClassName={(r) => (r.reserved ? 'reserved' : undefined)}
            />
          </div>
        ))
      ) : (
        <SortableTable
          label={`${title}: assignments`}
          rows={plan.rows}
          columns={columns}
          rowKey={rowKey}
          initialSort={{ key: 'seq', dir: 'asc' }}
          rowClassName={(r) => (r.reserved ? 'reserved' : undefined)}
          empty="No attacks left to plan."
        />
      )}
      <p className="small muted table-foot">
        Go = suggested attack order · On base = best stars already on that base · 3★ odds = the model's chance that attacker
        3★s it
        {showDifficulty ? " · Avg hitter = an average hitter's 3★ odds on that base (lower = harder)" : ''} · Exp. +★ = new stars
        the hit is expected to add
      </p>
      {plan.openBases.length ? (
        <div className="subsection">
          <button type="button" className="btn btn-quiet btn-sm" aria-expanded={showBases} onClick={() => setShowBases((v) => !v)}>
            {showBases ? 'Hide' : 'Show'} {plan.openBases.length} open bases
          </button>
          {showBases ? (
            <ul className="plain-list">
              {plan.openBases.map((b) => (
                <li key={b.defenderTag}>
                  <strong>#{b.rank}</strong> <bdi>{b.name}</bdi> ({thLabel(b.th)}, {b.currentStars}★ now)
                  {b.bestAttacker ? (
                    <span className="muted">
                      {' '}
                      — best option <bdi>{b.bestAttacker}</bdi>
                      {b.bestPTriple !== undefined ? ` (${pct(b.bestPTriple)} 3★)` : ''}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

const MODE_LABEL: Record<LineupRecommendation['mode'], string> = {
  strongest: 'Strongest lineup',
  rotation: 'Rotation',
  balanced: 'Balanced',
};

function lineupColumns(showInGame: boolean, former: ReadonlySet<string>, windowSeasons: number): Column<LineupCandidate>[] {
  const cols: Column<LineupCandidate>[] = [
    {
      key: 'name',
      header: 'Player',
      rowHeader: true,
      sortValue: (c) => c.name.toLowerCase(),
      render: (c) => (
        <span className="name-cell">
          <PlayerLink tag={c.tag} name={c.name} />
          {former.has(c.tag) ? (
            <>
              {' '}
              <LeftClanBadge />
            </>
          ) : null}
        </span>
      ),
    },
    { key: 'th', header: 'TH', numeric: true, sortValue: (c) => c.th, render: (c) => c.th },
    {
      key: 'xt',
      header: 'Rating',
      title: "Modelled 3★ chance vs an average same-TH base (the leaderboard's rating)",
      numeric: true,
      sortValue: (c) => c.xTriple,
      render: (c) => pct(c.xTriple),
    },
    { key: 'conf', header: 'Conf.', title: 'Confidence in the rating (amount of recent data)', sortValue: (c) => ({ high: 3, medium: 2, low: 1 })[c.confidence], render: (c) => c.confidence },
    { key: 'wars', header: 'Wars', title: 'Wars played this season', numeric: true, sortValue: (c) => c.warsThisSeason, render: (c) => c.warsThisSeason },
    { key: 'missed', header: 'Missed', title: 'Missed attacks this season', numeric: true, sortValue: (c) => c.missedThisSeason, render: (c) => c.missedThisSeason || '—' },
    {
      key: 'low',
      header: '≤1★',
      title: `Hits of 1★ or less in the last ${windowSeasons} seasons`,
      numeric: true,
      sortValue: (c) => c.lowStarsRecent,
      render: (c) => c.lowStarsRecent || '—',
    },
    {
      key: 'stars',
      header: '★ season',
      title: 'New stars this season (8+ earns full league medals)',
      numeric: true,
      sortValue: (c) => c.starsThisSeason ?? null,
      render: (c) => (c.starsThisSeason === undefined ? '—' : c.starsThisSeason),
    },
  ];
  if (showInGame)
    cols.push({
      key: 'ingame',
      header: 'In game',
      title: 'In the lineup currently set in-game for this round',
      sortValue: (c) => (c.inCurrentLineup ? 1 : 0),
      render: (c) => (c.inCurrentLineup ? 'Yes' : '—'),
    });
  cols.push({ key: 'reason', header: 'Why', render: (c) => <span className="small reason">{c.reason}</span> });
  return cols;
}

export function LineupCard({ lineup }: { lineup: LineupRecommendation }) {
  const selected = lineup.candidates.filter((c) => c.selected);
  const bench = lineup.candidates.filter((c) => !c.selected);
  const showInGame = lineup.candidates.some((c) => c.inCurrentLineup !== undefined);
  const windowSeasons = useOptionalSnapshot()?.config.thresholds.windowSeasons ?? 3;
  const cols = lineupColumns(showInGame, useFormerMembers(), windowSeasons);
  const status =
    lineup.roundStatus === 'preparation'
      ? 'Preparation day — the lineup can still be changed until battle day starts.'
      : lineup.roundStatus === 'upcoming'
        ? 'Not scheduled yet — set this lineup when the round opens.'
        : undefined;
  return (
    <Card
      title={`Lineup for round ${lineup.round}`}
      actions={<Badge tone={lineup.mode === 'strongest' ? 'accent' : 'neutral'}>{MODE_LABEL[lineup.mode]}</Badge>}
      subtitle={status}
    >
      <p className="lead">{lineup.why}</p>
      {lineup.changes && (lineup.changes.in.length || lineup.changes.out.length) ? (
        <div className="changes">
          {lineup.changes.in.length ? (
            <p>
              <strong>Swap in:</strong> <NameList names={lineup.changes.in.map((p) => p.name)} />
            </p>
          ) : null}
          {lineup.changes.out.length ? (
            <p>
              <strong>Swap out:</strong> <NameList names={lineup.changes.out.map((p) => p.name)} />
            </p>
          ) : null}
        </div>
      ) : null}
      <h3 className="h3">
        Selected <span className="muted">({selected.length} of {lineup.size})</span>
      </h3>
      <SortableTable label="Selected players" rows={selected} columns={cols} rowKey={(c) => c.tag} />
      {bench.length ? (
        <>
          <h3 className="h3">
            Bench <span className="muted">({bench.length})</span>
          </h3>
          <SortableTable label="Bench" rows={bench} columns={cols} rowKey={(c) => c.tag} />
        </>
      ) : null}
      <p className="small muted table-foot">
        Rating = modelled 3★ chance against an average same-TH base · Conf. = how much recent data backs the rating · ≤1★ =
        hits of 1★ or less in the last {windowSeasons} seasons · ★ season = new stars this season (8+ earns full league medals)
      </p>
    </Card>
  );
}
