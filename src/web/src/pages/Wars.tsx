/**
 * Season selector, standings, our wars, and a war detail with both lineups, the attack log and the review. Ended seasons
 * with wars missing from the stored data (SeasonSummary / Standings `partial`) say so wherever their numbers show.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { LineupEntry, SeasonDetail, SeasonSummary, WarDetail, WarReview } from '../../../core/analytics/types';
import { SortableTable, type Column } from '../components/SortableTable';
import { StandingsTable } from '../components/Standings';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  focusPageHeading,
  LeftClanBadge,
  Loading,
  PageHeader,
  PlayerLink,
  ResultBadge,
  Segmented,
  StatTile,
  Stars,
  TableWrap,
  type Tone,
} from '../components/ui';
import { useFormerMembers, useNow, useSeasonLabels, useSnapshot } from '../lib/context';
import { PATHS, useData } from '../lib/data';
import { DASH, duration, fixed, ordinal, pct, plural, signed, thLabel } from '../lib/format';
import { roundsText } from '../lib/live';
import { hrefs, navigate } from '../lib/route';
import { defaultSeasonId, incompleteText, leagueMoves, missingRounds, newestFirst, seasonRounds } from '../lib/seasons';
import { battleDayLine, defaultWar } from '../lib/wars';

type ReviewTag = WarReview['attacks'][number]['tags'][number];
const REVIEW_TAG: Record<ReviewTag, { label: string; tone: Tone; title: string }> = {
  overreach: {
    label: 'Overreach',
    tone: 'serious',
    title: "Reached far above their own spot (or a higher TH) at low 3★ odds and didn't triple — while a better base was open and the plan didn't send them there",
  },
  low_star: { label: 'Low star', tone: 'critical', title: '0★ or 1★' },
  zero_value: { label: 'No new stars', tone: 'serious', title: 'Added nothing to the war score' },
  late: { label: 'Late', tone: 'neutral', title: 'Attacked late in our order' },
  top_hitter_on_easy: { label: 'Top hitter on easy base', tone: 'warning', title: 'A strong attacker spent on an easy base while hard bases were open' },
  clutch: { label: 'Clutch', tone: 'good', title: 'Tripled a hard base or cleaned up a failed one' },
  cleanup: { label: 'Cleanup', tone: 'neutral', title: 'Hit a base we had already attacked' },
};

function LineupTable({ entries, best, ours, label }: { entries: LineupEntry[]; best: Map<string, number>; ours: boolean; label: string }) {
  const former = useFormerMembers();
  return (
    <TableWrap label={label}>
      <table className="data compact">
        <thead>
          <tr>
            <th scope="col" className="num">
              Rank
            </th>
            <th scope="col">Player</th>
            <th scope="col" className="num">
              TH
            </th>
            <th scope="col" title={ours ? 'Best stars the enemy got on this base' : 'Best stars we got on this base'}>
              Best ★ against
            </th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => {
            const b = best.get(e.tag);
            return (
              <tr key={e.tag}>
                <td className="num">{e.rank}</td>
                <th scope="row">
                  {ours ? (
                    <>
                      <PlayerLink tag={e.tag} name={e.name} />
                      {former.has(e.tag) ? (
                        <>
                          {' '}
                          <LeftClanBadge />
                        </>
                      ) : null}
                    </>
                  ) : (
                    <bdi>{e.name}</bdi>
                  )}
                </th>
                <td className="num">{e.th}</td>
                <td>{b === undefined ? <span className="muted">not attacked</span> : <Stars n={b} />}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableWrap>
  );
}

function AttackLogTable({ war, ourName }: { war: WarDetail; ourName: string }) {
  const [side, setSide] = useState<'all' | 'ours' | 'theirs'>('all');
  const rows = war.attacks.filter((a) => side === 'all' || (side === 'ours' ? a.isOurs : !a.isOurs));
  return (
    <Card
      title="Attack log"
      subtitle="Both directions, in the order they happened"
      actions={
        <Segmented
          legend="Show attacks"
          name={`side-${war.warTag}`}
          value={side}
          onChange={setSide}
          options={[
            { value: 'all', label: 'All' },
            { value: 'ours', label: 'Ours' },
            { value: 'theirs', label: 'Theirs' },
          ]}
        />
      }
    >
      {rows.length ? (
        <TableWrap label="Attack log">
          <table className="data compact">
            <thead>
              <tr>
                <th scope="col" className="num">
                  #
                </th>
                <th scope="col">Side</th>
                <th scope="col">Attacker</th>
                <th scope="col">Target</th>
                <th scope="col">Stars</th>
                <th scope="col" className="num">
                  %
                </th>
                <th scope="col" className="num" title="Stars added to the war score">
                  New ★
                </th>
                <th scope="col" className="num">
                  Time
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.order} className={a.isOurs ? 'ours' : 'theirs'}>
                  <td className="num">{a.order}</td>
                  <td>
                    {a.isOurs ? (
                      <Badge tone="accent">
                        <bdi>{ourName}</bdi>
                      </Badge>
                    ) : (
                      <Badge tone="neutral">
                        <bdi>{war.opponent.name}</bdi>
                      </Badge>
                    )}
                  </td>
                  <td>
                    <span className="muted">#{a.attackerRank}</span>{' '}
                    {a.isOurs ? <PlayerLink tag={a.attackerTag} name={a.attackerName} /> : <bdi>{a.attackerName}</bdi>}{' '}
                    <span className="muted small">{thLabel(a.attackerTH)}</span>
                  </td>
                  <td>
                    <strong>#{a.defenderRank}</strong> {a.isOurs ? <bdi>{a.defenderName}</bdi> : <PlayerLink tag={a.defenderTag} name={a.defenderName} />}{' '}
                    <span className="muted small">{thLabel(a.defenderTH)}</span>
                  </td>
                  <td>
                    <Stars n={a.stars} />
                  </td>
                  <td className="num">{a.destruction}%</td>
                  <td className="num">{a.newStars}</td>
                  <td className="num">{duration(a.duration)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : (
        <Empty>No attacks yet.</Empty>
      )}
    </Card>
  );
}

type ReviewRow = WarReview['attacks'][number];

/** Team cost (expected stars) from which an untagged pick is listed with the tagged attacks. */
const NOTABLE_COST = 0.25;
/** Team cost from which the best plan's alternative is named. */
const ALT_COST = 0.05;

/**
 * What the best plan at that moment had instead (ReviewedAttack.bestAlt: the base the best plan for everyone still to
 * hit gave this attacker), for picks that cost the team something. Not for 3★ hits: the pick paid off.
 */
const showsAlternative = (a: ReviewRow): a is ReviewRow & { bestAlt: NonNullable<ReviewRow['bestAlt']> } =>
  a.stars < 3 && !!a.bestAlt && a.regret >= ALT_COST;

const REVIEW_COLUMNS: Column<ReviewRow>[] = [
  { key: 'order', header: '#', numeric: true, sortValue: (a) => a.order, defaultDir: 'asc', render: (a) => a.order },
  {
    key: 'hit',
    header: 'Attacker → target',
    sortValue: (a) => a.attackerRank,
    defaultDir: 'asc',
    render: (a) => (
      <span>
        <span className="muted">#{a.attackerRank}</span> <PlayerLink tag={a.attackerTag} name={a.attackerName} /> → <strong>#{a.defenderRank}</strong>{' '}
        <span className="muted small">{thLabel(a.defenderTH)}</span>
      </span>
    ),
  },
  { key: 'stars', header: 'Stars', sortValue: (a) => a.stars, render: (a) => <Stars n={a.stars} /> },
  {
    key: 'p3',
    header: '3★ odds',
    title: "The model's 3★ odds for this attacker on the base they took, at that moment",
    numeric: true,
    sortValue: (a) => a.pTriple,
    render: (a) => pct(a.pTriple),
  },
  { key: 'exp', header: 'Exp. +★', title: 'Expected new stars from the chosen target', numeric: true, sortValue: (a) => a.expectedNewStars, render: (a) => fixed(a.expectedNewStars, 2) },
  { key: 'new', header: 'New ★', numeric: true, sortValue: (a) => a.newStars, render: (a) => a.newStars },
  {
    key: 'regret',
    header: 'Team cost',
    title: 'Expected stars the pick cost the team: the best plan for everyone still to hit, against the same plan with this attacker held to their pick',
    numeric: true,
    sortValue: (a) => a.regret,
    render: (a) => (a.regret >= 0.005 ? fixed(a.regret, 2) : '0'),
  },
  {
    key: 'alt',
    header: 'What the best plan had instead',
    className: 'alt-col',
    render: (a) =>
      showsAlternative(a) ? (
        <span className="small">
          <span className="alt-line">
            #{a.bestAlt.defenderRank} <bdi>{a.bestAlt.defenderName}</bdi> ({pct(a.bestAlt.pTriple)} 3★ odds)
          </span>
          {a.planOnTarget ? (
            <span className="alt-line muted">
              plan had <PlayerLink tag={a.planOnTarget.attackerTag} name={a.planOnTarget.attackerName} /> (#{a.planOnTarget.attackerRank}) on #
              {a.defenderRank}
            </span>
          ) : null}
        </span>
      ) : (
        <span className="muted">—</span>
      ),
  },
  {
    key: 'tags',
    header: 'Tags',
    render: (a) => (
      <span className="tags-cell">
        {a.tags.map((t) => (
          <span key={t} title={REVIEW_TAG[t].title}>
            <Badge tone={REVIEW_TAG[t].tone}>{REVIEW_TAG[t].label}</Badge>
          </span>
        ))}
      </span>
    ),
  },
];

function ReviewPanel({ review }: { review: WarReview }) {
  const [showAll, setShowAll] = useState(false);
  // Tagged, or a pick that cost the team (a 3★ paid off, whatever the plan said).
  const flagged = review.attacks.filter((a) => a.tags.length > 0 || (a.stars < 3 && a.regret >= NOTABLE_COST));
  const rows = showAll ? review.attacks : flagged;
  const execution = review.ourStars - review.expectedGivenChoices;
  const targeting = review.optimalExpected - review.expectedGivenChoices;
  const live = review.result === 'inProgress';
  return (
    <Card title="War review" subtitle="Hindsight: the targets we chose vs the best plan at war start (one base each)">
      <div className="tiles">
        <StatTile label={live ? 'Stars so far' : 'Actual stars'} value={`${review.ourStars}★`} sub={`${review.ourStars}–${review.theirStars}`} />
        <StatTile
          label="Expected from chosen targets"
          value={`${fixed(review.expectedGivenChoices, 1)}★`}
          sub={live ? undefined : `${signed(execution, 1)}★ execution vs expectation`}
        />
        <StatTile label="Best plan at war start" value={`${fixed(review.optimalExpected, 1)}★`} sub={`${signed(targeting, 1)}★ from better targeting`} />
      </div>
      {review.insights.length ? (
        <ul className="recs">
          {review.insights.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      ) : null}
      <div className="subsection">
        <div className="row-between">
          <h3 className="h3">{showAll ? 'All our attacks' : `Tagged attacks (${flagged.length})`}</h3>
          <button type="button" className="btn btn-quiet btn-sm" aria-pressed={showAll} onClick={() => setShowAll((v) => !v)}>
            {showAll ? 'Show tagged only' : `Show all ${review.attacks.length}`}
          </button>
        </div>
        <SortableTable
          label="Reviewed attacks"
          rows={rows}
          columns={REVIEW_COLUMNS}
          rowKey={(a) => a.attackId}
          initialSort={{ key: 'order', dir: 'asc' }}
          empty="Nothing tagged — clean war."
        />
        <p className="small muted table-foot">
          3★ odds = the model's chance that attacker 3★s the base they took, at that moment · Exp. +★ = the new stars that pick
          was expected to add · Team cost = expected stars the pick cost the team: the best plan at that moment for everyone
          still to hit (one base each), against the same plan with this attacker held to their pick — 0 when the pick was the
          plan · What the best plan had instead = the base that plan gave them, and who it had on the base they took (not shown
          for 3★ hits) · <a href={hrefs.about()}>Definitions</a>
        </p>
      </div>
      {review.missed.length ? (
        <p className="small">
          <strong>Missed:</strong>{' '}
          {review.missed.map((m, i) => (
            <span key={m.playerTag}>
              {i ? ', ' : ''}
              <PlayerLink tag={m.playerTag} name={m.playerName} /> (#{m.rank})
            </span>
          ))}
        </p>
      ) : null}
      {review.optimalPlan?.length ? (
        <details className="subsection">
          <summary>Best plan at war start, one base each ({fixed(review.optimalExpected, 1)}★ expected)</summary>
          <TableWrap label="Best plan at war start">
            <table className="data compact">
              <thead>
                <tr>
                  <th scope="col">Attacker</th>
                  <th scope="col" className="num">
                    Target
                  </th>
                  <th scope="col" className="num">
                    3★ odds
                  </th>
                  <th scope="col" className="num">
                    Exp. ★
                  </th>
                </tr>
              </thead>
              <tbody>
                {[...review.optimalPlan]
                  .sort((a, b) => a.defenderRank - b.defenderRank)
                  .map((p) => (
                    <tr key={`${p.attackerTag}-${p.defenderTag}`}>
                      <th scope="row">
                        <PlayerLink tag={p.attackerTag} name={p.attackerName} />
                      </th>
                      <td className="num">#{p.defenderRank}</td>
                      <td className="num">{pct(p.pTriple)}</td>
                      <td className="num">{fixed(p.expectedStars, 2)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </TableWrap>
        </details>
      ) : null}
    </Card>
  );
}

function WarDetailView({ war, ourName }: { war: WarDetail; ourName: string }) {
  const now = useNow();
  const { ourBest, theirBest } = useMemo(() => {
    const ourBest = new Map<string, number>();
    const theirBest = new Map<string, number>();
    for (const a of war.attacks) {
      const m = a.isOurs ? theirBest : ourBest;
      m.set(a.defenderTag, Math.max(m.get(a.defenderTag) ?? 0, a.stars));
    }
    return { ourBest, theirBest };
  }, [war]);
  return (
    <section className="war-detail" aria-label={`Round ${war.round} vs ${war.opponent.name}`} tabIndex={-1}>
      <Card
        title={
          <>
            Round {war.round} vs <bdi>{war.opponent.name}</bdi>
          </>
        }
        actions={<ResultBadge result={war.result} />}
        subtitle={battleDayLine(war, now)}
      >
        <div className="scoreline big" aria-label={`Score: us ${war.ourStars} stars, them ${war.theirStars} stars`}>
          <div className="side">
            <span className="score">{war.ourStars}★</span>
            <span className="side-label">
              <bdi>{ourName}</bdi> · {fixed(war.ourDestruction, 1)}% · {war.ourAttacksUsed}/{war.teamSize} attacks
            </span>
          </div>
          <span className="vs" aria-hidden="true">
            –
          </span>
          <div className="side">
            <span className="score">{war.theirStars}★</span>
            <span className="side-label">
              <bdi>{war.opponent.name}</bdi> · {fixed(war.theirDestruction, 1)}% · {war.theirAttacksUsed}/{war.teamSize} attacks
            </span>
          </div>
        </div>
      </Card>
      <div className="grid-2">
        <Card
          title={
            <>
              <bdi>{ourName}</bdi> lineup
            </>
          }
        >
          <LineupTable entries={war.lineups.ours} best={ourBest} ours label={`${ourName} lineup`} />
        </Card>
        <Card
          title={
            <>
              <bdi>{war.opponent.name}</bdi> lineup
            </>
          }
        >
          <LineupTable entries={war.lineups.theirs} best={theirBest} ours={false} label={`${war.opponent.name} lineup`} />
        </Card>
      </div>
      <AttackLogTable war={war} ourName={ourName} />
      {war.review ? (
        <ReviewPanel review={war.review} />
      ) : (
        <Card title="War review">
          <Empty>No review for this war.</Empty>
        </Card>
      )}
    </section>
  );
}

function SeasonHistory({ seasons, selected }: { seasons: SeasonSummary[]; selected?: string }) {
  const label = useSeasonLabels();
  const moves = leagueMoves(seasons);
  return (
    <Card title="Season history" subtitle="Every stored season, newest first. Where data is incomplete, rank and stars count the stored wars only.">
      <TableWrap label="Season history">
        <table className="data compact">
          <thead>
            <tr>
              <th scope="col">Season</th>
              <th scope="col">League</th>
              <th scope="col" className="num">
                Rank
              </th>
              <th scope="col" className="num" title="Wins-losses-ties (draws)">
                W-L-T
              </th>
              <th scope="col" className="num" title="Total stars incl. win bonus">
                Stars
              </th>
              <th scope="col" className="num" title="Our 3★ rate">
                3★%
              </th>
              <th scope="col" className="num">
                Missed
              </th>
              <th scope="col" title="League change for the next season">
                Next
              </th>
            </tr>
          </thead>
          <tbody>
            {newestFirst(seasons).map((s) => {
              const move = moves.get(s.id);
              const incomplete = incompleteText(s);
              return (
                <tr key={s.id} className={s.id === selected ? 'selected' : undefined}>
                  <th scope="row">
                    <a href={hrefs.wars(s.id)} aria-current={s.id === selected ? 'true' : undefined}>
                      {label(s.id).long}
                    </a>
                    {incomplete ? <span className="cell-note">{incomplete}</span> : null}
                  </th>
                  <td>{s.league?.name ?? DASH}</td>
                  <td className="num">{s.rank ? ordinal(s.rank) : DASH}</td>
                  <td className="num">
                    {s.wins}-{s.losses}-{s.ties}
                  </td>
                  <td className="num">{s.totalStars ?? DASH}</td>
                  <td className="num">{s.ourAttacks ? pct(s.ourTripleRate) : DASH}</td>
                  <td className="num">{s.ourMissed}</td>
                  <td>
                    {move === 'up' ? (
                      <span>
                        <span className="zone-icon promo" aria-hidden="true">
                          ▲
                        </span>{' '}
                        Up
                      </span>
                    ) : move === 'down' ? (
                      <span>
                        <span className="zone-icon demo" aria-hidden="true">
                          ▼
                        </span>{' '}
                        Down
                      </span>
                    ) : move === 'same' ? (
                      'Stayed'
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableWrap>
    </Card>
  );
}

export default function WarsPage({ season: seasonParam, round }: { season?: string; round?: number }) {
  const snap = useSnapshot();
  const label = useSeasonLabels();
  const ordered = newestFirst(snap.seasons);
  const known = seasonParam ? snap.seasons.some((s) => s.id === seasonParam) : false;
  const seasonId = known ? seasonParam! : defaultSeasonId(snap);
  const res = useData<SeasonDetail>(seasonId ? PATHS.season(seasonId) : null);
  const detail = res.state === 'ready' ? res.data : undefined;
  const war = detail ? (round !== undefined ? detail.wars.find((w) => w.round === round) : defaultWar(detail.wars)) : undefined;
  const s = detail?.season ?? snap.seasons.find((x) => x.id === seasonId);
  // An ended season with wars missing from the stored data: its rank and totals are not the real final ones.
  const incomplete = incompleteText(detail?.standings ?? s);
  const notStored = incomplete && detail ? missingRounds(detail.wars, seasonRounds(detail.standings)) : [];

  // Keep the selected war in view when switching rounds — and keyboard focus with it, once the visitor is using the
  // page (focus on a link or heading; a fresh deep link leaves focus alone).
  const hasWar = !!war;
  useEffect(() => {
    if (round === undefined || !hasWar || typeof document === 'undefined') return;
    const box = document.getElementById('war-detail');
    box?.scrollIntoView({ block: 'start' });
    const active = document.activeElement;
    if (active && active !== document.body && !box?.contains(active)) box?.querySelector<HTMLElement>('.war-detail')?.focus({ preventScroll: true });
  }, [round, seasonId, hasWar]);

  // This page stays mounted across seasons (see App's routeKey). A season opened from further down (Season history,
  // back / forward) starts at the top like a new page; the season select keeps its focus and the scroll position.
  const select = useRef<HTMLSelectElement>(null);
  const shownSeason = useRef(seasonId);
  useEffect(() => {
    if (shownSeason.current === seasonId) return;
    shownSeason.current = seasonId;
    if (round !== undefined || document.activeElement === select.current) return;
    window.scrollTo(0, 0);
    focusPageHeading();
  }, [seasonId, round]);

  return (
    <>
      <PageHeader title="Wars" kicker="Season by season">
        <div className="filters">
          <label className="select">
            <span>Season</span>
            <select ref={select} value={seasonId ?? ''} onChange={(e) => navigate(hrefs.wars(e.currentTarget.value), { replace: true })}>
              {ordered.map((x) => (
                <option key={x.id} value={x.id}>
                  {label(x.id).withLeague}
                </option>
              ))}
            </select>
          </label>
        </div>
        {seasonParam && !known ? <p className="small">Season “{seasonParam}” isn't stored; showing the latest season.</p> : null}
      </PageHeader>

      {!seasonId ? (
        <Card>
          <Empty>No seasons stored yet.</Empty>
        </Card>
      ) : res.state === 'loading' ? (
        <Loading label="Loading season…" />
      ) : res.state === 'error' ? (
        <ErrorNote title="Couldn't load this season">{res.error}</ErrorNote>
      ) : detail && s ? (
        <>
          <Card title={label(s.id).withLeague} subtitle={detail.standings?.outlook}>
            {/* With a standings table the caveat sits on the table (StandingsTable); without one, here. */}
            {incomplete && !detail.standings ? (
              <p className="data-note" role="note">
                <strong>{incomplete}.</strong> Rank and stars count the stored wars only.
              </p>
            ) : null}
            <div className="tiles">
              <StatTile
                label="Rank"
                value={s.rank ? ordinal(s.rank) : DASH}
                sub={detail.standings ? `of ${detail.standings.rows.length}${incomplete ? ' · not final' : ''}` : undefined}
              />
              <StatTile label="Record" value={`${s.wins}W ${s.losses}L${s.ties ? ` ${s.ties}T` : ''}`} sub={`${plural(s.ourWarsStored, 'war')} stored`} />
              <StatTile label="Stars" value={s.totalStars !== undefined ? `${s.totalStars}★` : DASH} sub={s.stars !== undefined ? `${s.stars}★ from attacks` : undefined} />
              <StatTile label="Our 3★ rate" value={s.ourAttacks ? pct(s.ourTripleRate) : DASH} sub={`${plural(s.ourAttacks, 'attack')}, ${s.ourMissed} missed`} />
            </div>
            {detail.standings ? <StandingsTable standings={detail.standings} ourTag={snap.clan.tag} /> : null}
          </Card>

          <Card title="Our wars" subtitle="Pick a round for lineups, the attack log and the review">
            {detail.wars.length ? (
              <TableWrap label="Our wars">
                <table className="data">
                  <thead>
                    <tr>
                      <th scope="col" className="num">
                        Round
                      </th>
                      <th scope="col">Opponent</th>
                      <th scope="col">Result</th>
                      <th scope="col" className="num">
                        Score
                      </th>
                      <th scope="col" className="num">
                        Destruction
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.wars.map((w) => {
                      const sel = w === war;
                      return (
                        <tr
                          key={w.warTag}
                          className={`clickable${sel ? ' selected' : ''}`}
                          onClick={(e) => {
                            if ((e.target as HTMLElement).closest('a,button')) return;
                            navigate(hrefs.wars(w.season, w.round));
                          }}
                        >
                          <td className="num">{w.round}</td>
                          <th scope="row">
                            <a href={hrefs.wars(w.season, w.round)} aria-current={sel ? 'true' : undefined}>
                              <bdi>{w.opponent.name}</bdi>
                            </a>
                          </th>
                          <td>
                            <ResultBadge result={w.result} />
                          </td>
                          <td className="num">
                            {w.ourStars}–{w.theirStars}
                          </td>
                          <td className="num">
                            {fixed(w.ourDestruction, 1)}% – {fixed(w.theirDestruction, 1)}%
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </TableWrap>
            ) : (
              <Empty>No wars stored for this season.</Empty>
            )}
            {notStored.length ? (
              <p className="small">
                {roundsText(notStored).replace(/^r/, 'R')} {notStored.length === 1 ? "isn't" : "aren't"} stored — data incomplete.
              </p>
            ) : null}
            {round !== undefined && !war && !notStored.includes(round) ? <p className="small">Round {round} isn't stored for this season.</p> : null}
          </Card>

          <div id="war-detail">{war ? <WarDetailView war={war} ourName={snap.clan.name} /> : null}</div>
        </>
      ) : null}

      <SeasonHistory seasons={snap.seasons} selected={seasonId} />
    </>
  );
}
