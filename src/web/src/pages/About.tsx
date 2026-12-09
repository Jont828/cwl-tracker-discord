/** Sources, credit, how the rating works, definitions, update cadence. */
import { RULE_CONSTANTS } from '../../../core/analytics/thresholds';
import { Card, PageHeader } from '../components/ui';
import { useNow, useSnapshot } from '../lib/context';
import { dateTime, pct, plural, relTime } from '../lib/format';
import { hrefs } from '../lib/route';

/** https://<user>.github.io/<repo>/ → https://github.com/<user>/<repo> */
export function repoUrlFromSite(siteUrl: string): string | undefined {
  const m = /^https?:\/\/([^.]+)\.github\.io\/([^/?#]+)/i.exec(siteUrl);
  return m ? `https://github.com/${m[1]}/${m[2]}` : undefined;
}

export default function AboutPage() {
  const snap = useSnapshot();
  const now = useNow();
  const t = snap.config.thresholds;
  const repo = repoUrlFromSite(snap.config.siteUrl) ?? 'https://github.com/jont828/cwl-tracker-discord';

  return (
    <>
      <PageHeader title="About" kicker={`${snap.clan.name} CWL tracker`}>
        <p className="lead">
          A Clan War League tracker for {snap.clan.name}: who to field when promotion is on the line, how everyone performs
          across seasons, who needs a talk, and how our target picks compare with the best plan. The Discord <code>/cwl</code>{' '}
          bot reads the same data.
        </p>
      </PageHeader>

      <div className="prose-grid">
        <Card title="Data sources">
          <p>
            <strong>Data: ClashKing API (api.clashk.ing) and the official Clash of Clans API.</strong> War history comes from
            ClashKing's CWL archive, which stores every war in our league groups about 30–75 minutes after it ends. Live
            battle-day data (scores while a war is running, who still has an attack) comes from the official API when an API
            token is configured; without it the site shows ended wars only.
          </p>
          <p className="small muted">
            Currently: ClashKing history {snap.sources.clashking ? 'on' : 'off'}, official live data{' '}
            {snap.sources.officialLive ? `on${snap.sources.liveFetchedAt ? ` (fetched ${relTime(snap.sources.liveFetchedAt, now)})` : ''}` : 'not configured'}.{' '}
            {plural(snap.seasons.length, 'season')} stored.
          </p>
          <p className="small muted">This is an unofficial fan-made tool; it is not affiliated with, endorsed or sponsored by Supercell.</p>
        </Card>

        <Card title="How the rating works">
          <p>
            Raw 3★ rates are misleading: someone who always hits the bottom of the enemy lineup looks great, someone who takes
            the hardest bases looks worse. The rating fixes that by modelling every CWL attack — ours and every other clan's in
            our groups — and estimating each player's skill <em>after</em> accounting for:
          </p>
          <ul>
            <li>how hard the defending base is (each defender gets its own difficulty),</li>
            <li>the TH gap between attacker and defender, and where both sit in their lineups,</li>
            <li>the season and league tier — newer seasons count more, and a TH19 meta isn't the TH18 one.</li>
          </ul>
          <p>
            <strong>The rating (xTriple)</strong> is the headline number: the modelled chance that the player 3★s an{' '}
            <em>average same-TH base in the middle of the enemy lineup</em> this season. The model finds the top bases of a
            same-TH lineup hardly harder than the middle ones, so the same number holds against them.
          </p>
          <p>
            Every rating has an <strong>80% uncertainty range</strong> (the bar in the leaderboard). With few attacks the range
            is wide and the estimate is pulled toward average; when two players' ranges overlap a lot, treat them as a tie.
            Confidence is “low” / “medium” / “high” from the amount of recent data — older seasons count for less than recent
            ones.
          </p>
        </Card>

        <Card title="Definitions">
          <dl className="defs">
            <div>
              <dt>Lineup rank (#1–#{snap.seasons.at(-1)?.warSize ?? 15})</dt>
              <dd>
                Position in the war lineup, 1 = top. All “#N” positions on this site are lineup ranks. The game's raw “map
                position” is the clan-wide roster slot (e.g. 24 or 38), so it's not used.
              </dd>
            </div>
            <div>
              <dt>Reach</dt>
              <dd>
                Attacker rank minus target rank: +5 means hitting a base five spots above your own (e.g. #12 → #7), negative
                means hitting down. “Hitting up” = {t.reachUp}+ spots or a higher TH; a big overreach is {t.overreach}+.
              </dd>
            </div>
            <div>
              <dt>Stars over expected (SoE)</dt>
              <dd>
                Actual stars minus the stars an <em>average</em> attacker would expect on the same targets — positive means
                better than average on the bases they actually took. Falling clearly short over the last{' '}
                {Math.max(t.windowSeasons, RULE_CONSTANTS.trendWindowSeasons)} seasons ({t.minAttacksForTrend}+ hits, a gap more
                than {Math.abs(RULE_CONSTANTS.underperformZ)}× the normal luck) gets an “underperforming” flag.
              </dd>
            </div>
            <div>
              <dt>New stars</dt>
              <dd>
                Stars an attack added to the war score: stars above the best already on that base. Hitting a base that's
                already tripled adds 0 — a wasted attack.
              </dd>
            </div>
            <div>
              <dt>3★ odds</dt>
              <dd>
                The model's chance that this attacker 3★s that base: their skill, the base's difficulty, the TH gap and both lineup
                spots. “Avg hitter” odds leave the attacker's skill out — how hard the base is, whoever takes it; the base with the
                lowest is their hardest.
              </dd>
            </div>
            <div>
              <dt>Exp. +★ (expected new stars)</dt>
              <dd>
                The new stars a hit is expected to add to the war score: the chance of each star result, counting only stars
                above the best already on the base.
              </dd>
            </div>
            <div>
              <dt>Team cost (war review)</dt>
              <dd>
                Expected stars a pick cost the team: the best plan at that moment for everyone still to hit (one base each), minus
                the same plan with this attacker held to the base they took. 0 means the pick was the plan. It is not “the best
                base for them alone” — that is almost always the easiest open one, and someone else then has to take the hard
                base. The review names the base the best plan gave them instead, and who it had on the base they took.
              </dd>
            </div>
            <div>
              <dt>Order %</dt>
              <dd>When a player attacks within our side's attacks: 0% = first, 100% = last. {pct(t.lateOrderPct)}+ counts as late.</dd>
            </div>
            <div>
              <dt>Top hitter</dt>
              <dd>Rated {pct(t.topHitterXTriple)}+ xTriple with at least medium confidence.</dd>
            </div>
            <div>
              <dt>Standings</dt>
              <dd>War stars + 10 per war win; ties are broken by total destruction. Promotion and demotion chances are simulated from the remaining wars.</dd>
            </div>
          </dl>
          <p className="small">
            Flag rules are explained on the <a href={hrefs.flags()}>Flags</a> page.
          </p>
        </Card>

        <Card title="Updates">
          <p>
            A scheduled GitHub Actions job runs twice an hour: it collects new wars, rebuilds the analytics snapshot and this
            site, and redeploys it. A war normally shows up within about an hour and a half of ending.
          </p>
          <p className="small muted">
            This snapshot was built {relTime(snap.generatedAt, now)} ({dateTime(snap.generatedAt)}).
          </p>
          <p>
            Source code, setup guide and issue tracker:{' '}
            <a href={repo} rel="noopener noreferrer">
              {repo.replace(/^https:\/\//, '')}
            </a>
            .
          </p>
        </Card>
      </div>
    </>
  );
}
