/** Small presentational building blocks shared by every page. */
import { Fragment, useEffect, useId, useRef, type ReactNode } from 'react';
import type { FlagSeverity, WarSummary } from '../../../core/analytics/types';
import { SEVERITY_LABEL } from '../lib/flags';
import { initials, starGlyphs, tagPath } from '../lib/format';
import { hrefs } from '../lib/route';

export type Tone = 'good' | 'warning' | 'serious' | 'critical' | 'info' | 'neutral' | 'accent';

export function Card({
  title,
  actions,
  children,
  className,
  subtitle,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section className={`card${className ? ` ${className}` : ''}`} aria-labelledby={title ? id : undefined}>
      {title || actions ? (
        <div className="card-head">
          <div>
            {title ? <h2 id={id}>{title}</h2> : null}
            {subtitle ? <p className="card-sub">{subtitle}</p> : null}
          </div>
          {actions ? <div className="card-actions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Set by the router after navigation; the next page heading to mount takes focus (lazy pages mount late). */
let headingFocusRequestedAt = 0;

/** Move focus to the page heading now, or to the next one that mounts (within a few seconds). */
export function focusPageHeading(): void {
  // While the next page's chunk loads, Suspense keeps the previous page in the DOM, hidden: skip its heading.
  const h1 = [...document.querySelectorAll<HTMLElement>('[data-page-title]')].find((el) => el.getClientRects().length > 0);
  if (h1) {
    headingFocusRequestedAt = 0;
    h1.focus({ preventScroll: true });
  } else {
    headingFocusRequestedAt = Date.now();
  }
}

export function PageHeader({ title, kicker, children }: { title: ReactNode; kicker?: ReactNode; children?: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (headingFocusRequestedAt && Date.now() - headingFocusRequestedAt < 5000) {
      headingFocusRequestedAt = 0;
      ref.current?.focus({ preventScroll: true });
    }
  }, []);
  return (
    <header className="page-head">
      {kicker ? <p className="kicker">{kicker}</p> : null}
      <h1 ref={ref} tabIndex={-1} data-page-title="">
        {title}
      </h1>
      {children}
    </header>
  );
}

/** A label chip; the colored dot carries tone, the text carries meaning (never color alone). */
export function Badge({ tone = 'neutral', children, title, icon }: { tone?: Tone; children: ReactNode; title?: string; icon?: string }) {
  return (
    <span className="badge" data-tone={tone} title={title}>
      {icon ? (
        <span className="badge-icon" aria-hidden="true">
          {icon}
        </span>
      ) : (
        <span className="badge-dot" aria-hidden="true" />
      )}
      {children}
    </span>
  );
}

const SEVERITY_TONE: Record<FlagSeverity, Tone> = { high: 'critical', medium: 'serious', low: 'warning', info: 'good' };
const SEVERITY_ICON: Record<FlagSeverity, string> = { high: '!', medium: '!', low: '•', info: '★' };

export function SeverityBadge({ severity }: { severity: FlagSeverity }) {
  return (
    <Badge tone={SEVERITY_TONE[severity]} icon={SEVERITY_ICON[severity]}>
      {SEVERITY_LABEL[severity]}
    </Badge>
  );
}

const RESULT: Record<WarSummary['result'], { tone: Tone; label: string; icon: string }> = {
  win: { tone: 'good', label: 'Win', icon: '✓' },
  loss: { tone: 'critical', label: 'Loss', icon: '✕' },
  tie: { tone: 'neutral', label: 'Draw', icon: '=' },
  inProgress: { tone: 'accent', label: 'Battle day', icon: '●' },
  preparation: { tone: 'neutral', label: 'Preparation', icon: '◷' },
};

export function ResultBadge({ result }: { result: WarSummary['result'] }) {
  const r = RESULT[result];
  return (
    <Badge tone={r.tone} icon={r.icon}>
      {r.label}
    </Badge>
  );
}

export function StatTile({ label, value, sub, title }: { label: ReactNode; value: ReactNode; sub?: ReactNode; title?: string }) {
  return (
    <div className="tile" title={title}>
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {sub ? <div className="tile-sub">{sub}</div> : null}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <p className="loading" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {label}
    </p>
  );
}

export function ErrorNote({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="error-note" role="alert">
      <strong>{title}</strong>
      {children ? <div>{children}</div> : null}
    </div>
  );
}

/** Marks a player who is no longer a clan member (PlayerSummary.inClan === false). */
export function LeftClanBadge() {
  return (
    <Badge tone="neutral" icon="↩" title="No longer a member of the clan (history is kept)">
      Left clan
    </Badge>
  );
}

/**
 * Player and clan names come from the game in any script. Every name is bidi-isolated (<bdi>), so a right-to-left
 * name doesn't pull the numbers and punctuation next to it into its own direction ("name · 95.2% · 15/15").
 */
export function PlayerLink({ tag, name }: { tag: string; name: string }) {
  return (
    <a className="player-link" href={hrefs.player(tag)}>
      <bdi>{name}</bdi>
    </a>
  );
}

/** Names in prose — "A, B and C" (`last` = " and ") — each isolated, so two right-to-left names never swap places. */
export function NameList({ names, last = ', ' }: { names: readonly string[]; last?: string }) {
  return (
    <>
      {names.map((n, i) => (
        <Fragment key={i}>
          {i === 0 ? '' : i === names.length - 1 ? last : ', '}
          <bdi>{n}</bdi>
        </Fragment>
      ))}
    </>
  );
}

export function Stars({ n, max = 3 }: { n: number; max?: number }) {
  return (
    <span className="stars" role="img" aria-label={`${n} star${n === 1 ? '' : 's'}`} title={`${n}★`}>
      {starGlyphs(n, max)}
    </span>
  );
}

/** Horizontally scrollable table container (keyboard-scrollable; tables never widen the page). */
export function TableWrap({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="table-wrap" role="region" aria-label={label} tabIndex={0}>
      {children}
    </div>
  );
}

/** Initials avatar (no game artwork). */
export function Monogram({ name, size = 44 }: { name: string; size?: number }) {
  return (
    <span className="monogram" aria-hidden="true" style={{ width: size, height: size, fontSize: size * 0.38 }}>
      {initials(name)}
    </span>
  );
}

export function TagText({ tag }: { tag: string }) {
  return <span className="mono tag-text">{tag.startsWith('#') ? tag : `#${tagPath(tag)}`}</span>;
}

/** Segmented single-choice control (radio group). */
export function Segmented<T extends string>({
  legend,
  name,
  value,
  options,
  onChange,
}: {
  legend: string;
  name: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <fieldset className="segmented">
      <legend className="sr-only">{legend}</legend>
      {options.map((o) => (
        <label key={o.value} className={o.value === value ? 'on' : undefined}>
          <input type="radio" name={name} value={o.value} checked={o.value === value} onChange={() => onChange(o.value)} />
          <span>{o.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function Toggle({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <label className="toggle" title={hint}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.currentTarget.checked)} />
      <span>{label}</span>
    </label>
  );
}

/** "Show more" list trimming with an accessible toggle. */
export function MoreButton({ shown, total, onClick, noun = 'rows' }: { shown: number; total: number; onClick: () => void; noun?: string }) {
  if (total <= shown) return null;
  return (
    <button type="button" className="btn btn-quiet more" onClick={onClick}>
      Show all {total} {noun}
    </button>
  );
}
