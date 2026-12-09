/** Cards for a single war (dashboard) and a list item for a flag. */
import type { ReactNode } from 'react';
import type { Flag, WarSummary } from '../../../core/analytics/types';
import { useNow, useOptionalSnapshot, useSeasonLabels } from '../lib/context';
import { FLAG_LABEL, flagWindowSeasons, seasonsWindowLabel } from '../lib/flags';
import { dateTime, fixed, relTime } from '../lib/format';
import { hrefs } from '../lib/route';
import { Card, PlayerLink, ResultBadge, SeverityBadge } from './ui';

export function WarCard({ war, title, children }: { war: WarSummary; title: string; children?: ReactNode }) {
  const now = useNow();
  const ended = war.result === 'win' || war.result === 'loss' || war.result === 'tie';
  const timeLabel = ended ? 'Ended' : war.result === 'preparation' ? 'Battle day starts' : 'Ends';
  const timeIso = war.result === 'preparation' ? war.startTime : war.endTime;
  return (
    <Card title={title} actions={<ResultBadge result={war.result} />} className="war-card">
      <p className="war-vs">
        Round {war.round} vs{' '}
        <strong>
          <bdi>{war.opponent.name}</bdi>
        </strong>
      </p>
      <div className="scoreline" aria-label={`Score: us ${war.ourStars} stars, them ${war.theirStars} stars`}>
        <div className="side">
          <span className="score">{war.ourStars}★</span>
          <span className="side-label">Us · {fixed(war.ourDestruction, 1)}%</span>
        </div>
        <span className="vs" aria-hidden="true">
          –
        </span>
        <div className="side">
          <span className="score">{war.theirStars}★</span>
          <span className="side-label">Them · {fixed(war.theirDestruction, 1)}%</span>
        </div>
      </div>
      <dl className="kv">
        <div>
          <dt>Attacks used</dt>
          <dd>
            {war.ourAttacksUsed}/{war.teamSize} vs {war.theirAttacksUsed}/{war.teamSize}
          </dd>
        </div>
        {timeIso ? (
          <div>
            <dt>{timeLabel}</dt>
            <dd title={dateTime(timeIso)}>{relTime(timeIso, now)}</dd>
          </div>
        ) : null}
      </dl>
      {children}
      <p className="card-link">
        <a href={hrefs.wars(war.season, war.round)}>War details and review →</a>
      </p>
    </Card>
  );
}

/**
 * One flag. Its time window is always stated: a flag about one war or season shows that season (and round); a flag
 * that sums up a stretch of play shows the seasons it covers ("Last 3 seasons", "Last 12 seasons" for long-run trends).
 */
export function FlagItem({ flag, showPlayer = true }: { flag: Flag; showPlayer?: boolean }) {
  const label = useSeasonLabels();
  const thresholds = useOptionalSnapshot()?.config.thresholds;
  const window = thresholds ? flagWindowSeasons(flag, thresholds) : undefined;
  return (
    <li className="flag-item" data-severity={flag.severity}>
      <div className="flag-top">
        <SeverityBadge severity={flag.severity} />
        <span className="flag-kind">{FLAG_LABEL[flag.kind]}</span>
        {showPlayer ? <PlayerLink tag={flag.playerTag} name={flag.playerName} /> : null}
        {window !== undefined ? (
          <span className="muted small flag-window">{seasonsWindowLabel(window)}</span>
        ) : flag.season ? (
          <span className="muted small">
            {label(flag.season).long}
            {flag.round ? ` · R${flag.round}` : ''}
          </span>
        ) : null}
      </div>
      <p className="flag-title">{flag.title}</p>
      <p className="flag-detail">{flag.detail}</p>
      {flag.season && flag.round ? (
        <a className="small" href={hrefs.wars(flag.season, flag.round)}>
          Open the war
        </a>
      ) : null}
    </li>
  );
}
