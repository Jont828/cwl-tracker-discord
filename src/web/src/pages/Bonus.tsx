/** League bonus medals: this season's count, the recommended list, who's next, who's ruled out, and the rule. */
import { BonusStatusBadge, BonusTable, BonusTiles, bonusRanks, countBreakdown, NoBonus, soFarText } from '../components/Bonus';
import { Card, PageHeader, PlayerLink } from '../components/ui';
import { useSeasonLabels, useSnapshot } from '../lib/context';
import { bonusView, missRuleNeedsStating } from '../lib/bonus';
import { plural } from '../lib/format';
import { hrefs } from '../lib/route';

export default function BonusPage() {
  const snap = useSnapshot();
  const label = useSeasonLabels();
  const cur = snap.current;
  const bonus = cur?.bonus;

  if (!cur || !bonus) {
    return (
      <>
        <PageHeader title="Bonus medals" kicker="League medals" />
        <Card>
          <NoBonus />
        </Card>
      </>
    );
  }

  const us = cur.standings.rows.find((r) => r.clanTag === snap.clan.tag);
  const view = bonusView(bonus, us?.remainingWars);
  const ranks = bonusRanks(view);
  const league = cur.season === bonus.season ? cur.league?.name : undefined;

  return (
    <>
      <PageHeader title="Bonus medals" kicker={label(bonus.season).withLeague}>
        <p className="lead">
          Each CWL season the war leader hands out a set number of bonus medals. This page ranks everyone by what they added
          to our wars, adjusted for how hard their bases were, so taking the hardest bases never costs anyone a bonus.
        </p>
      </PageHeader>

      <Card title="This season" actions={<BonusStatusBadge final={bonus.final} />}>
        <BonusTiles bonus={bonus} view={view} league={league} />
        <p className="small muted">{soFarText(bonus)}</p>
      </Card>

      <Card title="Recommended" subtitle={`The top ${plural(bonus.count, 'eligible player')} by score`}>
        <BonusTable rows={view.recommended} label="Recommended for a bonus" ranks={ranks} full empty="Nobody is eligible yet." />
      </Card>

      <Card title="Next in line" subtitle="Who gets the next bonus if the count goes up with another win, or someone above drops out">
        <BonusTable rows={view.next} label="Next in line" ranks={ranks} full cutoff={view.cutoff} empty="Everyone eligible is on the list." />
      </Card>

      <Card title="Not eligible" subtitle="Ruled out this season, with the reason">
        {view.disqualified.length ? (
          <ul className="plain-list">
            {view.disqualified.map((c) => (
              <li key={c.tag}>
                <PlayerLink tag={c.tag} name={c.name} /> — {c.disqualified}
              </li>
            ))}
          </ul>
        ) : (
          <p className="empty">Nobody is ruled out.</p>
        )}
      </Card>

      <Card title="The rule" subtitle="Published so everyone knows how bonuses are given out">
        <ol className="recs numbered">
          <li>
            <strong>How many:</strong> the league's base number plus one for every war we win —{' '}
            {league ? `${bonus.base} in ${league}` : `${bonus.base} in this league`}, so {countBreakdown(bonus)} ={' '}
            {plural(bonus.count, 'bonus', 'bonuses')}
            {bonus.final ? '.' : ' so far.'}
            {bonus.medalsEach !== undefined ? ` Each bonus is ${bonus.medalsEach} league medals.` : ''}
          </li>
          <li>
            <strong>Ranking:</strong> {bonus.method}
          </li>
          {missRuleNeedsStating(bonus) ? (
            <li>
              <strong>Missed attacks:</strong> a missed attack rules a player out for the season.
            </li>
          ) : null}
          <li>
            <strong>One each:</strong> nobody gets more than one bonus a season, so the list goes down the ranking.
          </li>
          <li>
            <strong>Regular medals are separate:</strong> everyone who attacks earns league medals by stars — 8★ or more in the
            season gets the full amount (0★ earns 20%, plus 10% per star).
          </li>
        </ol>
        <p className="small muted">
          Scores use the same model as the <a href={hrefs.leaderboard()}>leaderboard</a> ratings; see <a href={hrefs.about()}>About</a> for how
          expected stars are worked out.
        </p>
      </Card>
    </>
  );
}
