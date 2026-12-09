/** Talk-to list: rolling-window flags grouped by player or severity, with filters, definitions and each flag's window. */
import { useEffect, useMemo, useState } from 'react';
import type { FlagKind, FlagSeverity } from '../../../core/analytics/types';
import { FlagItem } from '../components/WarBits';
import { Card, Empty, PageHeader, PlayerLink, Segmented, SeverityBadge } from '../components/ui';
import { useSnapshot } from '../lib/context';
import {
  FLAG_KINDS,
  FLAG_LABEL,
  SEVERITIES,
  SEVERITY_LABEL,
  SEVERITY_MEANING,
  flagExplanations,
  groupByPlayer,
  groupBySeverity,
  isFlagKind,
  isSeverity,
  trendSeasons,
} from '../lib/flags';
import { plural } from '../lib/format';
import { replaceQuery } from '../lib/route';

type GroupBy = 'player' | 'severity';
const DEFAULT_SEVERITIES: FlagSeverity[] = ['high', 'medium', 'low'];

export default function FlagsPage({ query }: { query?: URLSearchParams }) {
  const snap = useSnapshot();
  const [severities, setSeverities] = useState<Set<FlagSeverity>>(() => {
    const raw = query?.get('severity');
    const picked = raw ? raw.split(',').filter(isSeverity) : [];
    return new Set(picked.length ? picked : DEFAULT_SEVERITIES);
  });
  const [kind, setKind] = useState<FlagKind | 'all'>(() => {
    const k = query?.get('kind');
    return k && isFlagKind(k) ? k : 'all';
  });
  const [groupBy, setGroupBy] = useState<GroupBy>(() => (query?.get('group') === 'severity' ? 'severity' : 'player'));

  useEffect(() => {
    const p = new URLSearchParams();
    const sev = SEVERITIES.filter((s) => severities.has(s));
    if (sev.join(',') !== DEFAULT_SEVERITIES.join(',')) p.set('severity', sev.join(','));
    if (kind !== 'all') p.set('kind', kind);
    if (groupBy !== 'player') p.set('group', groupBy);
    replaceQuery(p);
  }, [severities, kind, groupBy]);

  const explain = flagExplanations(snap.config.thresholds);
  const windowSeasons = snap.config.thresholds.windowSeasons;
  const trend = trendSeasons(snap.config.thresholds);
  const bySeverity = useMemo(() => {
    const m = new Map<FlagSeverity, number>();
    for (const f of snap.flags) if (kind === 'all' || f.kind === kind) m.set(f.severity, (m.get(f.severity) ?? 0) + 1);
    return m;
  }, [snap.flags, kind]);
  const byKind = useMemo(() => {
    const m = new Map<FlagKind, number>();
    for (const f of snap.flags) if (severities.has(f.severity)) m.set(f.kind, (m.get(f.kind) ?? 0) + 1);
    return m;
  }, [snap.flags, severities]);
  const filtered = useMemo(
    () => snap.flags.filter((f) => severities.has(f.severity) && (kind === 'all' || f.kind === kind)),
    [snap.flags, severities, kind],
  );
  const players = useMemo(() => groupByPlayer(filtered), [filtered]);
  const levels = useMemo(() => groupBySeverity(filtered), [filtered]);
  const kindsPresent = FLAG_KINDS.filter((k) => snap.flags.some((f) => f.kind === k));

  const toggleSeverity = (s: FlagSeverity, on: boolean) =>
    setSeverities((prev) => {
      const next = new Set(prev);
      if (on) next.add(s);
      else next.delete(s);
      return next;
    });

  return (
    <>
      <PageHeader title="Flags" kicker="Talk to first">
        <p className="lead">
          Missed attacks, low-star hits, overreaches and habits worth a word from the last {plural(windowSeasons, 'season')}, and
          long-run trends over the last {plural(trend, 'season')} — plus shout-outs for the good stuff. A flag is a prompt for a
          conversation, not a verdict: open the war and hear the player out before changing the lineup.
        </p>
      </PageHeader>

      <div className="filters" role="group" aria-label="Flag filters">
        <fieldset className="checks">
          <legend>Severity</legend>
          {SEVERITIES.map((s) => (
            <label key={s}>
              <input type="checkbox" checked={severities.has(s)} onChange={(e) => toggleSeverity(s, e.currentTarget.checked)} />
              <span>
                {SEVERITY_LABEL[s]} <span className="muted">({bySeverity.get(s) ?? 0})</span>
              </span>
            </label>
          ))}
        </fieldset>
        <label className="select">
          <span>Kind</span>
          <select value={kind} onChange={(e) => setKind(e.currentTarget.value as FlagKind | 'all')}>
            <option value="all">All kinds</option>
            {kindsPresent.map((k) => (
              <option key={k} value={k}>
                {FLAG_LABEL[k]} ({byKind.get(k) ?? 0})
              </option>
            ))}
          </select>
        </label>
        <Segmented
          legend="Group by"
          name="group"
          value={groupBy}
          onChange={setGroupBy}
          options={[
            { value: 'player', label: 'By player' },
            { value: 'severity', label: 'By severity' },
          ]}
        />
      </div>

      <div className="split">
        <div className="split-main">
          <p className="small muted" aria-live="polite">
            {plural(filtered.length, 'flag')}
            {groupBy === 'player' ? ` for ${plural(players.length, 'player')}` : ''}.
          </p>
          {filtered.length === 0 ? (
            <Card>
              <Empty>No flags match these filters.</Empty>
            </Card>
          ) : groupBy === 'player' ? (
            players.map((g) => (
              <Card
                key={g.playerTag}
                className="flag-group"
                title={<PlayerLink tag={g.playerTag} name={g.playerName} />}
                actions={<SeverityBadge severity={g.worst} />}
                subtitle={plural(g.flags.length, 'flag')}
              >
                <ul className="flag-list">
                  {g.flags.map((f) => (
                    <FlagItem key={f.id} flag={f} showPlayer={false} />
                  ))}
                </ul>
              </Card>
            ))
          ) : (
            levels.map((g) => (
              <Card key={g.severity} className="flag-group" title={<SeverityBadge severity={g.severity} />} subtitle={plural(g.flags.length, 'flag')}>
                <ul className="flag-list">
                  {g.flags.map((f) => (
                    <FlagItem key={f.id} flag={f} />
                  ))}
                </ul>
              </Card>
            ))
          )}
        </div>
        <aside className="split-side" aria-label="Flag definitions">
          <Card title="What the flags mean">
            <dl className="defs">
              {FLAG_KINDS.map((k) => (
                <div key={k}>
                  <dt>{FLAG_LABEL[k]}</dt>
                  <dd>{explain[k]}</dd>
                </div>
              ))}
            </dl>
            <p className="small muted">
              Severity: {SEVERITIES.map((s) => `${SEVERITY_LABEL[s]} = ${SEVERITY_MEANING[s]}`).join('; ')}.
            </p>
            <p className="small muted">
              Windows: flags about one war come from the last {plural(windowSeasons, 'season')} and name their war; habits (repeat low
              stars, chronic overreach, late top hitter) cover the last {plural(windowSeasons, 'season')}; underperforming covers the last{' '}
              {plural(trend, 'season')}. Each flag shows its window.
            </p>
          </Card>
        </aside>
      </div>
    </>
  );
}
