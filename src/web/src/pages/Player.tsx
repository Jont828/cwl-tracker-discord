/** One player: rating with uncertainty, target guidance, stats by window, per-season charts, attack log, defense, flags. */
import { useMemo, useState } from 'react';
import type { AttackRecord, Flag, PlayerDetail, PlayerSeasonLine, SnapshotPlayer, StatBlock } from '../../../core/analytics/types';
import { normalizeTag } from '../../../core/tags';
import { ChartFrame } from '../components/charts/ChartFrame';
import { ColumnChart } from '../components/charts/ColumnChart';
import { LineChart } from '../components/charts/LineChart';
import { RangeBar } from '../components/figures';
import { TIER, TierBadge } from '../components/Tier';
import { FlagItem } from '../components/WarBits';
import { Badge, Card, Empty, ErrorNote, LeftClanBadge, Loading, MoreButton, PageHeader, Stars, TableWrap, TagText, type Tone } from '../components/ui';
import { useSeasonLabels, useSnapshot } from '../lib/context';
import { FLAG_LABEL, compareFlags } from '../lib/flags';
import { DASH, fixed, pct, plural, signed, thLabel } from '../lib/format';
import { PATHS, useData } from '../lib/data';
import { hrefs } from '../lib/route';

function StatBlockCard({ title, block, reachUp }: { title: string; block?: StatBlock; reachUp: number }) {
  if (!block || (block.attacks === 0 && block.missed === 0)) {
    return (
      <Card title={title} className="stat-card">
        <Empty>No CWL attacks in this window.</Empty>
      </Card>
    );
  }
  const b = block;
  const perAttack = b.attacks ? b.starsOverExpected / b.attacks : NaN;
  return (
    <Card title={title} className="stat-card">
      <div className="stat-head">
        <span className="stat-big">{b.attacks ? pct(b.tripleRate) : DASH}</span>
        <span className="muted">
          3★ rate · {b.triples}/{b.attacks} attacks in {plural(b.wars, 'war')}
        </span>
      </div>
      <dl className="kv">
        <div>
          <dt>Avg stars / destruction</dt>
          <dd>
            {fixed(b.attacks ? b.avgStars : NaN, 2)}★ · {fixed(b.attacks ? b.avgDestruction : NaN, 1)}%
          </dd>
        </div>
        <div>
          <dt title="Actual stars minus what an average attacker gets on the same targets">Stars over expected</dt>
          <dd>
            <span className={perAttack >= 0.05 ? 'pos-text' : perAttack <= -0.05 ? 'neg-text' : undefined}>{signed(b.starsOverExpected, 1)}</span>{' '}
            <span className="muted">({signed(perAttack, 2)} per attack)</span>
          </dd>
        </div>
        <div>
          <dt>≤1★ hits · missed</dt>
          <dd>
            {b.ones + b.zeros} · {b.missed}
          </dd>
        </div>
        <div>
          <dt title={`${reachUp}+ ranks above their own spot, or a higher TH`}>Hitting up (3★)</dt>
          <dd>
            {b.hitsUp ? `${b.hitsUp} (${pct(b.hitsUpTriples / b.hitsUp)})` : '0'}
          </dd>
        </div>
        <div>
          <dt title={`${reachUp}+ ranks below their own spot, or a lower TH`}>Hitting down (3★)</dt>
          <dd>{b.hitsDown ? `${b.hitsDown} (${pct(b.hitsDownTriples / b.hitsDown)})` : '0'}</dd>
        </div>
        <div>
          <dt title="Reach: spots above own (+ = up). Order: 0% = first to attack, 100% = last">Avg reach · order</dt>
          <dd>
            {signed(b.attacks ? b.avgReach : NaN, 1)} · {pct(b.attacks ? b.avgOrderPct : NaN)}
          </dd>
        </div>
        <div>
          <dt title="Cleanups: hits on a base we had already attacked. Zero-value: hits that added no stars">Cleanups · zero-value</dt>
          <dd>
            {b.cleanups} · {b.zeroValueHits}
          </dd>
        </div>
      </dl>
    </Card>
  );
}

function attackTags(a: AttackRecord, flags: Flag[], reachUp: number, latePct: number): { label: string; tone: Tone }[] {
  const out: { label: string; tone: Tone }[] = flags
    .filter((f) => f.attackId === a.id)
    .map((f) => ({ label: FLAG_LABEL[f.kind], tone: (f.severity === 'high' ? 'critical' : f.severity === 'medium' ? 'serious' : f.severity === 'low' ? 'warning' : 'good') as Tone }));
  const has = (l: string) => out.some((t) => t.label === l);
  if (a.reach >= reachUp || a.thDiff > 0) out.push({ label: a.thDiff > 0 ? 'TH up' : 'Hit up', tone: 'neutral' });
  if (a.isCleanup && !has('Cleanup')) out.push({ label: 'Cleanup', tone: 'neutral' });
  if (a.newStars === 0 && a.stars >= 2 && !has(FLAG_LABEL.zero_value_hit)) out.push({ label: 'No new stars', tone: 'neutral' });
  if (a.sideOrderPct >= latePct) out.push({ label: 'Late', tone: 'neutral' });
  return out;
}

function SeasonCharts({ lines, name }: { lines: PlayerSeasonLine[]; name: string }) {
  const label = useSeasonLabels();
  const sorted = [...lines].sort((a, b) => a.seasonIndex - b.seasonIndex).filter((l) => l.stats.attacks > 0 || l.stats.missed > 0);
  if (!sorted.length) return <Empty>No seasons with attacks yet.</Empty>;
  const categories = sorted.map((l) => label(l.season).withLeague);
  const axis = sorted.map((l) => label(l.season).short);
  const actual = sorted.map((l) => (l.stats.attacks ? l.stats.tripleRate : null));
  const expected = sorted.map((l) => (l.stats.attacks ? l.stats.expectedTriples / l.stats.attacks : null));
  const soe = sorted.map((l) => (l.stats.attacks ? l.stats.starsOverExpected : null));
  const extra = (i: number) => {
    const l = sorted[i]!;
    return `${plural(l.stats.attacks, 'attack')}${l.stats.missed ? `, ${l.stats.missed} missed` : ''} · ${thLabel(l.th)}`;
  };
  const table = {
    head: ['Season', 'Attacks', '3★ rate', 'Avg attacker 3★', 'Stars over expected'],
    rows: sorted.map((l, i) => ({
      key: l.season,
      cells: [categories[i], l.stats.attacks, pct(actual[i]), pct(expected[i]), signed(soe[i], 1)],
    })),
  };
  return (
    <div className="grid-2 charts">
      <ChartFrame
        title="3★ rate by season"
        subtitle="Their 3★ rate vs what an average attacker would get on the same targets"
        legend={[
          { label: name, color: 'var(--accent)', kind: 'line' },
          { label: 'Average attacker, same targets', color: 'var(--context)', kind: 'line' },
        ]}
        table={table}
      >
        <LineChart
          label={`${name}: 3-star rate by season, with the average-attacker expectation`}
          categories={categories}
          axisLabels={axis}
          series={[
            { key: 'exp', label: 'Average attacker', color: 'var(--context)', values: expected, context: true },
            { key: 'act', label: name, color: 'var(--accent)', values: actual },
          ]}
          format={(v) => pct(v)}
          clampLo={0}
          clampHi={1}
          tooltipExtra={extra}
        />
      </ChartFrame>
      <ChartFrame
        title="Stars over expected by season"
        subtitle="Season total: above 0 = better than an average attacker on the same targets"
        table={table}
      >
        <ColumnChart
          label={`${name}: stars over expected by season`}
          categories={categories}
          axisLabels={axis}
          values={soe}
          measure="Stars over expected"
          format={(v) => signed(v, 1)}
          tickFormat={(v) => signed(v, Math.abs(v) < 10 && v % 1 !== 0 ? 1 : 0)}
          labelAt={[sorted.length - 1]}
          tooltipExtra={extra}
        />
      </ChartFrame>
    </div>
  );
}

function AttackLog({ detail, reachUp, latePct }: { detail: PlayerDetail; reachUp: number; latePct: number }) {
  const label = useSeasonLabels();
  const [limit, setLimit] = useState(25);
  const attacks = detail.attacks;
  const shown = attacks.slice(0, limit);
  if (!attacks.length) return <Empty>No attacks recorded.</Empty>;
  return (
    <>
      <TableWrap label="Attack log">
        <table className="data compact">
          <thead>
            <tr>
              <th scope="col">Season</th>
              <th scope="col" className="num">
                Round
              </th>
              <th scope="col" title="Their lineup rank → target's lineup rank">
                Rank
              </th>
              <th scope="col">TH</th>
              <th scope="col">Stars</th>
              <th scope="col" className="num">
                %
              </th>
              <th scope="col" className="num" title="Stars this attack added to the war score">
                New ★
              </th>
              <th scope="col" className="num" title="Position in our attack order (0% = first, 100% = last)">
                Order
              </th>
              <th scope="col">Notes</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((a) => {
              const tags = attackTags(a, detail.flags, reachUp, latePct);
              return (
                <tr key={a.id}>
                  <td>
                    <a href={hrefs.wars(a.season, a.round)}>{label(a.season).long}</a>
                  </td>
                  <td className="num">R{a.round}</td>
                  <td>
                    #{a.attackerRank} → <strong>#{a.defenderRank}</strong>
                  </td>
                  <td>
                    {a.attackerTH} → {a.defenderTH}
                  </td>
                  <td>
                    <Stars n={a.stars} />
                  </td>
                  <td className="num">{a.destruction}%</td>
                  <td className="num">{a.newStars}</td>
                  <td className="num" title={`Our attack ${a.sideAttackIndex} of ${a.teamSize}`}>
                    {pct(a.sideOrderPct)}
                  </td>
                  <td className="tags-cell">
                    {tags.length
                      ? tags.map((t) => (
                          <Badge key={t.label} tone={t.tone}>
                            {t.label}
                          </Badge>
                        ))
                      : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableWrap>
      <MoreButton shown={limit} total={attacks.length} onClick={() => setLimit(attacks.length)} noun="attacks" />
      <p className="small muted table-foot">
        Rank = their lineup spot → the target's · New ★ = stars the attack added to the war score · Order = when they
        attacked in our order (0% = first, 100% = last)
      </p>
    </>
  );
}

function DefenseCard({ player, detail }: { player: SnapshotPlayer; detail?: PlayerDetail }) {
  const label = useSeasonLabels();
  const windowSeasons = useSnapshot().config.thresholds.windowSeasons;
  const rows: [string, StatBlock | undefined][] = [
    ['Current season', player.windows.current],
    [`Last ${windowSeasons} seasons`, player.windows.recent],
    ['All-time', player.windows.all],
  ];
  const recent = detail?.defenses.slice(0, 8) ?? [];
  return (
    <Card title="Defense" subtitle="How their base held up when enemies attacked it">
      <TableWrap label="Defense summary">
        <table className="data compact">
          <thead>
            <tr>
              <th scope="col">Window</th>
              <th scope="col" className="num">
                Attacked
              </th>
              <th scope="col" className="num">
                Avg ★ allowed
              </th>
              <th scope="col" className="num">
                3★ allowed
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, b]) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td className="num">{b ? b.defense.defended : DASH}</td>
                <td className="num">{b && b.defense.defended ? fixed(b.defense.avgStarsAllowed, 2) : DASH}</td>
                <td className="num">{b && b.defense.defended ? pct(b.defense.tripleAllowedRate) : DASH}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableWrap>
      {recent.length ? (
        <>
          <h3 className="h3">Latest defenses</h3>
          <ul className="plain-list small">
            {recent.map((d) => (
              <li key={d.id}>
                {label(d.season).short} R{d.round}: <bdi>{d.attackerName}</bdi> (#{d.attackerRank}, {thLabel(d.attackerTH)}) → <Stars n={d.stars} />{' '}
                {d.destruction}%
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </Card>
  );
}

export default function PlayerPage({ tag }: { tag: string }) {
  const snap = useSnapshot();
  const label = useSeasonLabels();
  const fullTag = normalizeTag(tag);
  const summary = snap.players.find((p) => p.tag === fullTag);
  const res = useData<PlayerDetail>(fullTag ? PATHS.player(fullTag) : null);
  const detail = res.state === 'ready' ? res.data : undefined;
  const player: SnapshotPlayer | undefined = detail?.summary ?? summary;
  const t = snap.config.thresholds;
  const minTH = snap.config.eligibleMinTH;
  const flags = useMemo(() => [...(detail?.flags ?? snap.flags.filter((f) => f.playerTag === fullTag))].sort(compareFlags), [detail, snap.flags, fullTag]);

  if (!player) {
    // Only wait while there is a file to wait for: a route like #/player/%20 or #/player/%23 has no tag at all.
    if (res.state === 'loading' && fullTag) return <Loading label="Loading player…" />;
    return (
      <>
        <PageHeader title="Player not found" />
        <Card>
          <Empty>
            {fullTag ? `No CWL attacks are recorded for ${fullTag}.` : `“${tag.trim() || tag}” isn't a player tag.`} Check the tag, or find the
            player on the <a href={hrefs.leaderboard()}>leaderboard</a>.
          </Empty>
        </Card>
      </>
    );
  }

  const r = player.rating;
  const guidance = snap.strategy.targetGuidance?.find((g) => g.tag === player.tag);
  const comfort = snap.strategy.comfortZones.find((c) => c.tag === player.tag);
  const missed = detail?.missed ?? [];

  return (
    <>
      <PageHeader kicker={<a href={hrefs.leaderboard()}>← Leaderboard</a>} title={player.name}>
        <div className="badges">
          <TagText tag={player.tag} />
          <Badge tone="neutral">{thLabel(player.th)}</Badge>
          {(summary?.inClan ?? player.inClan) === false ? <LeftClanBadge /> : null}
          {player.inCurrentRoster ? <Badge tone="accent">In current roster</Badge> : <Badge tone="neutral">Not in current roster</Badge>}
          {player.th >= minTH ? <Badge tone="good">Eligible (TH{minTH}+)</Badge> : <Badge tone="warning">Below TH{minTH}</Badge>}
          {guidance ? <TierBadge tier={guidance.tier} /> : null}
        </div>
        <p className="page-meta">
          {plural(player.seasonsPlayed, 'season')} with us · {label(player.firstSeason).long} – {label(player.lastSeason).long}
        </p>
      </PageHeader>

      <div className="grid-2">
        <Card title="Rating" subtitle="Difficulty-adjusted, season-aware">
          <div className="hero-row">
            <span className="hero-figure">{pct(r.xTriple)}</span>
            <span className="hero-caption">
              xTriple — modelled 3★ chance against an average same-TH base in the middle of the enemy lineup
            </span>
          </div>
          <div className="range-row">
            <RangeBar value={r.xTriple} low={r.xTripleLow} high={r.xTripleHigh} domain={[0, 1]} width={240} />
            <span className="small">
              80% range {pct(r.xTripleLow)}–{pct(r.xTripleHigh)}
            </span>
          </div>
          <dl className="kv">
            <div>
              <dt>Confidence</dt>
              <dd>
                {r.confidence} <span className="muted">({plural(r.n, 'attack')}; older seasons count less)</span>
              </dd>
            </div>
            <div>
              <dt>3★ streak</dt>
              <dd>
                {player.streaks.currentTriple} now <span className="muted">(best {player.streaks.bestTriple})</span>
              </dd>
            </div>
            {player.starsThisSeason !== undefined ? (
              <div>
                <dt title="8+ new stars earn full league medals">Stars this season</dt>
                <dd>{player.starsThisSeason}★</dd>
              </div>
            ) : null}
          </dl>
        </Card>

        <Card title="Targeting" subtitle="Which bases to give them">
          {guidance ? (
            <>
              <p className="lead">
                <TierBadge tier={guidance.tier} /> {guidance.advice}
              </p>
              <p className="small muted">
                {TIER[guidance.tier].label}: {TIER[guidance.tier].blurb}.
              </p>
              <TableWrap label="Modelled 3-star odds by base type">
                <table className="data compact">
                  <caption className="sr-only">Modelled 3-star odds by kind of base</caption>
                  <tbody>
                    <tr>
                      <th scope="row">Top 3 base, same TH</th>
                      <td className="num">{pct(guidance.pTop3)}</td>
                    </tr>
                    <tr>
                      <th scope="row">Mid-lineup base, same TH</th>
                      <td className="num">{pct(guidance.pSameTH)}</td>
                    </tr>
                    <tr>
                      <th scope="row">Bottom 3 base, same TH</th>
                      <td className="num">{pct(guidance.pBottom3)}</td>
                    </tr>
                    <tr>
                      <th scope="row">One TH lower</th>
                      <td className="num">{pct(guidance.pLowerTH)}</td>
                    </tr>
                    <tr>
                      <th scope="row">League average (same TH)</th>
                      <td className="num">{pct(guidance.pLeagueAvg)}</td>
                    </tr>
                  </tbody>
                </table>
              </TableWrap>
            </>
          ) : comfort ? (
            <p className="lead">
              {comfort.maxComfortReach >= 1
                ? `Can hit up to ${comfort.maxComfortReach} spots above their own and keep at least 80% 3★ odds on a same-TH base.`
                : comfort.maxComfortReach === 0
                  ? 'Keeps 80%+ 3★ odds at their own spot but not above it.'
                  : 'Under 80% 3★ odds even at their own spot — best on easier bases.'}
              {comfort.pAtOwnRank !== undefined ? ` ${pct(comfort.pAtOwnRank)} at their own rank (#${comfort.ownRank}).` : ''}
            </p>
          ) : (
            <Empty>No target guidance for this player in this snapshot.</Empty>
          )}
        </Card>
      </div>

      <section className="grid-3" aria-label="Stats by window">
        <StatBlockCard title="Current season" block={player.windows.current} reachUp={t.reachUp} />
        <StatBlockCard title={`Last ${t.windowSeasons} seasons`} block={player.windows.recent} reachUp={t.reachUp} />
        <StatBlockCard title="All-time" block={player.windows.all} reachUp={t.reachUp} />
        <p className="small muted grid-note">
          Stars over expected = actual stars minus what an average attacker gets on the same targets ·{' '}
          Hitting up / down = {t.reachUp}+ spots above / below their own, or a higher / lower TH (3★ rate there in brackets) ·{' '}
          Reach = spots above their own (+ = up) · Order = when they attack in our order (0% = first, 100% = last) · Cleanup =
          a hit on a base we had already attacked · Zero-value = a hit that added no stars · <a href={hrefs.about()}>Definitions</a>
        </p>
      </section>

      <Card title="Across seasons">
        {detail ? (
          <SeasonCharts lines={detail.summary.bySeason} name={player.name} />
        ) : res.state === 'error' ? (
          <ErrorNote title="Couldn't load season history">{res.error}</ErrorNote>
        ) : (
          <Loading label="Loading season history…" />
        )}
      </Card>

      <Card title="Attack log" subtitle={detail ? `${plural(detail.attacks.length, 'attack')}, newest first` : undefined}>
        {detail ? <AttackLog detail={detail} reachUp={t.reachUp} latePct={t.lateOrderPct} /> : res.state === 'error' ? <ErrorNote title="Couldn't load attacks">{res.error}</ErrorNote> : <Loading label="Loading attacks…" />}
        {missed.length ? (
          <div className="subsection">
            <h3 className="h3">Missed attacks ({missed.length})</h3>
            <ul className="plain-list small">
              {missed.map((m) => (
                <li key={`${m.warTag}`}>
                  <a href={hrefs.wars(m.season, m.round)}>
                    {label(m.season).long} R{m.round}
                  </a>{' '}
                  — #{m.rank}, {thLabel(m.th)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Card>

      <div className="grid-2">
        <DefenseCard player={player} detail={detail} />
        <Card title="Flags" subtitle="All flags for this player, most serious first" actions={<a href={hrefs.flags()}>All flags →</a>}>
          {flags.length ? (
            <ul className="flag-list">
              {flags.map((f) => (
                <FlagItem key={f.id} flag={f} showPlayer={false} />
              ))}
            </ul>
          ) : (
            <Empty>No flags.</Empty>
          )}
        </Card>
      </div>
    </>
  );
}
