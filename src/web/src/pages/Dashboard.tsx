/** Landing page: the current season at a glance, what's live, the plan, the lineup, bonuses and who to talk to first. */
import { BonusCard } from '../components/Bonus';
import { FlagItem, WarCard } from '../components/WarBits';
import { LineupCard, PlanCard } from '../components/Plan';
import { StandingsTable } from '../components/Standings';
import { Card, Empty, NameList, PageHeader, StatTile, TagText } from '../components/ui';
import { useFormerMembers, useNow, useSeasonLabels, useSnapshot } from '../lib/context';
import { compareFlags } from '../lib/flags';
import { chance, dateTime, ordinal, pct, plural, relTime } from '../lib/format';
import { liveView, roundsText, scheduleView, thMixText, type LiveView, type OpponentMix, type ScheduleView } from '../lib/live';
import { hrefs } from '../lib/route';
import { seasonRounds } from '../lib/seasons';

/** "vs X" when the round's opponent is known, else the candidates (at most three) when they can be narrowed down. */
function OpponentFor({ round, schedule }: { round: number; schedule: ScheduleView }) {
  const known = schedule.known.find((o) => o.round === round)?.name;
  if (known)
    return (
      <>
        {' '}
        vs{' '}
        <strong>
          <bdi>{known}</bdi>
        </strong>
      </>
    );
  const maybe = schedule.openRounds.includes(round) && schedule.unknown.length <= 3 ? schedule.unknown.map((o) => o.name) : [];
  return maybe.length ? (
    <span className="muted">
      {' '}
      — opponent not known yet (<NameList names={maybe} last=" or " />)
    </span>
  ) : null;
}

const PHASE_LABEL: Record<NonNullable<ScheduleView['known'][number]['phase']>, string> = { 'battle day': 'battle day', preparation: 'prep' };

/** " · 12×TH19 + 3×TH18" — the bases they field; a league roster (sign-up THs) has more players than they field. */
function MixText({ mix }: { mix?: OpponentMix }) {
  if (!mix) return null;
  const roster = mix.from === 'roster';
  return (
    <span title={roster ? 'Their league roster (sign-up THs) — they field a war size of these' : 'Their lineup in their latest war'}>
      {' · '}
      {roster ? 'league roster: ' : ''}
      {thMixText(mix.counts)}
    </span>
  );
}

/**
 * Still to play, one opponent per line: by round when known (the round on battle day / in preparation marked, with
 * their TH mix when the snapshot has it), then the clans whose round isn't known yet.
 */
function StillToPlay({ schedule }: { schedule: ScheduleView }) {
  const { known, unknown, openRounds } = schedule;
  if (!known.length && !unknown.length) return null;
  return (
    <div className="small still-to-play">
      <strong>Still to play:</strong>
      <ul className="plain-list">
        {known.map((o) => (
          <li key={`${o.tag ?? o.name}-${o.round}`}>
            <span className="round-label">R{o.round}</span> <bdi>{o.name}</bdi>
            {o.phase ? <span className="muted"> ({PHASE_LABEL[o.phase]})</span> : null}
            <MixText mix={o.mix} />
          </li>
        ))}
        {unknown.length ? (
          <li>
            {unknown.some((o) => o.mix) ? (
              unknown.map((o, i) => (
                <span key={o.tag ?? o.name}>
                  {i ? ', ' : ''}
                  <bdi>{o.name}</bdi>
                  {o.mix ? <span className="muted"> ({o.mix.from === 'roster' ? 'league roster: ' : ''}{thMixText(o.mix.counts)})</span> : null}
                </span>
              ))
            ) : (
              <NameList names={unknown.map((o) => o.name)} />
            )}
            <span className="muted">
              {' '}
              — {openRounds.length ? `${roundsText(openRounds)}, ` : ''}order not known yet
            </span>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

function LiveGapCard({ live, schedule }: { live: LiveView; schedule: ScheduleView }) {
  const title =
    live.liveRound !== undefined
      ? `Round ${live.liveRound} ${live.inferred ? 'should be' : 'is'} live — live data not configured`
      : `Round ${live.prepRound} is in preparation — live data not configured`;
  return (
    <Card title={title} className="war-card notice">
      {live.liveRound !== undefined ? (
        <p className="war-vs">
          Battle day: round {live.liveRound}
          <OpponentFor round={live.liveRound} schedule={schedule} />
        </p>
      ) : null}
      {live.prepRound !== undefined && !live.prepWar ? (
        <p className="war-vs">
          Preparation: round {live.prepRound}
          <OpponentFor round={live.prepRound} schedule={schedule} />
        </p>
      ) : null}
      <p className="small">
        This site gets wars once they end — ClashKing stores ended wars about 30–75 minutes after they finish. Live scores,
        who still has an attack and the live attack plan need the official Clash of Clans API token (COC_API_TOKEN, see
        docs/SETUP.md).
      </p>
    </Card>
  );
}

export default function DashboardPage() {
  const snap = useSnapshot();
  const now = useNow();
  const label = useSeasonLabels();
  const cur = snap.current;
  const live = liveView(snap);
  const standings = cur?.standings;
  const us = standings?.rows.find((r) => r.clanTag === snap.clan.tag);
  const schedule = scheduleView(snap, live);
  const former = useFormerMembers();
  const latestReview = live.latestEnded ? cur?.reviews.find((r) => r.warTag === live.latestEnded!.warTag) : undefined;
  // Talk to first: current roster only, most serious first (flags on players who left aren't actionable). Every flag worth
  // a word is high / medium / low; 'info' is for shout-outs only.
  const roster = new Set(snap.players.filter((p) => p.inCurrentRoster).map((p) => p.tag));
  const serious = snap.flags.filter((f) => f.severity !== 'info' && f.kind !== 'shoutout' && !former.has(f.playerTag)).sort(compareFlags);
  const talkTo = (roster.size ? serious.filter((f) => roster.has(f.playerTag)) : serious).slice(0, 6);
  const shoutouts = snap.flags.filter((f) => f.kind === 'shoutout');
  const windowSeasons = snap.config.thresholds.windowSeasons;
  const gap = !live.liveDataAvailable && (live.liveRound !== undefined || live.prepRound !== undefined);
  const oldest = snap.seasons.reduce<(typeof snap.seasons)[number] | undefined>((a, s) => (!a || s.index < a.index ? s : a), undefined);
  const curSummary = cur ? snap.seasons.find((s) => s.id === cur.season) : undefined;

  return (
    <>
      <PageHeader kicker="Clan War League" title={snap.clan.name}>
        <p className="page-meta">
          <TagText tag={snap.clan.tag} />
          <span aria-hidden="true"> · </span>
          {cur ? label(cur.season).withLeague : 'No season in progress'}
          <span aria-hidden="true"> · </span>
          <span>
            Updated <time dateTime={snap.generatedAt} title={dateTime(snap.generatedAt)}>{relTime(snap.generatedAt, now)}</time>
          </span>
        </p>
      </PageHeader>

      {cur && standings ? (
        <>
          <section className="tiles kpis" aria-label="Season at a glance">
            <StatTile label="Group rank" value={us ? ordinal(us.rank) : '—'} sub={`of ${standings.rows.length} clans`} />
            <StatTile
              label="Record"
              value={us ? `${us.wins}W ${us.losses}L${us.ties ? ` ${us.ties}T` : ''}` : '—'}
              sub={`${standings.roundsCompleted} of ${seasonRounds(standings) ?? 7} wars stored`}
            />
            <StatTile label="Stars" value={us ? `${us.totalStars}★` : '—'} sub={us ? `incl. +${us.bonusStars} win bonus` : undefined} />
            <StatTile
              label="Promotion chance"
              value={chance(us?.promotionChance)}
              sub={standings.promotionSpots ? `top ${standings.promotionSpots} go up` : 'no promotion here'}
            />
            <StatTile
              label="Demotion risk"
              value={chance(us?.demotionChance)}
              sub={standings.demotionSpots ? `bottom ${standings.demotionSpots} go down` : 'no demotion here'}
            />
          </section>

          <Card title="Current season" subtitle={label(cur.season).withLeague}>
            <p className="lead">{standings.outlook}</p>
            <StillToPlay schedule={schedule} />
            <StandingsTable standings={standings} ourTag={snap.clan.tag} />
          </Card>

          <div className="grid-cards">
            {live.battleWar ? <WarCard war={live.battleWar} title="Battle day" /> : null}
            {live.prepWar ? <WarCard war={live.prepWar} title="Preparation day" /> : null}
            {gap ? <LiveGapCard live={live} schedule={schedule} /> : null}
            {live.latestEnded ? (
              <WarCard war={live.latestEnded} title="Latest result">
                {latestReview?.insights[0] ? <p className="insight small">{latestReview.insights[0]}</p> : null}
              </WarCard>
            ) : null}
            {!live.battleWar && !live.prepWar && !gap && !live.latestEnded ? (
              <Card title="Wars">
                <Empty>No wars stored for this season yet.</Empty>
              </Card>
            ) : null}
          </div>

          {cur.plan ? <PlanCard plan={cur.plan} title="Battle-day plan" /> : null}
          {cur.nextPlan ? <PlanCard plan={cur.nextPlan} title="Plan for the war in preparation" /> : null}
          {cur.lineup ? <LineupCard lineup={cur.lineup} /> : null}
          {cur.bonus ? (
            <BonusCard bonus={cur.bonus} league={cur.bonus.season === cur.season ? cur.league?.name : undefined} remainingWars={us?.remainingWars} />
          ) : null}
        </>
      ) : (
        <Card title="Current season">
          <Empty>No CWL season is stored yet. Data appears after the first collection run.</Empty>
        </Card>
      )}

      <div className="grid-2">
        <Card title="Talk to first" subtitle="A flag is a prompt for a conversation, not a verdict." actions={<a href={hrefs.flags()}>All flags →</a>}>
          {talkTo.length ? (
            <ul className="flag-list">
              {talkTo.map((f) => (
                <FlagItem key={f.id} flag={f} />
              ))}
            </ul>
          ) : (
            <Empty>Nothing to raise — no missed attacks, low-star hits or overreaches in the last {plural(windowSeasons, 'season')}.</Empty>
          )}
          {shoutouts.length ? (
            <p className="small muted">
              Plus {plural(shoutouts.length, 'shout-out')} — <a href={hrefs.flags('severity=info')}>see them</a>.
            </p>
          ) : null}
        </Card>
        <Card title="Strategy highlights" actions={<a href={hrefs.strategy()}>Strategy →</a>}>
          {snap.strategy.recommendations.length ? (
            <ul className="recs">
              {snap.strategy.recommendations.slice(0, 3).map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          ) : (
            <Empty>No recommendations yet.</Empty>
          )}
        </Card>
      </div>

      <Card title="Data freshness">
        <dl className="kv kv-grid">
          <div>
            <dt>Snapshot built</dt>
            <dd>
              {relTime(snap.generatedAt, now)} <span className="muted">({dateTime(snap.generatedAt)})</span>
            </dd>
          </div>
          <div>
            <dt>War history</dt>
            <dd>
              {snap.sources.clashking ? 'ClashKing' : 'Not available'} · {plural(snap.seasons.length, 'season')}
              {oldest ? ` since ${label(oldest.id).long}` : ''}
            </dd>
          </div>
          <div>
            <dt>Live battle-day data</dt>
            <dd>
              {snap.sources.officialLive
                ? `Official API${snap.sources.liveFetchedAt ? `, fetched ${relTime(snap.sources.liveFetchedAt, now)}` : ''}`
                : 'Not configured (ended wars only)'}
            </dd>
          </div>
          {cur ? (
            <div>
              <dt>Current season</dt>
              <dd>
                {plural(cur.wars.length, 'war')} stored ·{' '}
                {curSummary?.ourAttacks ? `our 3★ rate ${pct(curSummary.ourTripleRate)}` : 'no attacks yet'}
              </dd>
            </div>
          ) : null}
        </dl>
        <p className="small muted">
          The data refreshes twice an hour; ClashKing stores each war about 30–75 minutes after it ends.
        </p>
      </Card>
    </>
  );
}
