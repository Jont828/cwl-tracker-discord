/**
 * Column chart over ordered categories, with negative values (diverging around 0).
 * Marks: <=24px columns, 4px rounded data end, square at the baseline, a gap between columns.
 * Hover / keyboard: each column is a hit target; the hovered column stays full strength.
 */
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { edgeSafeLabel, focusVisible, labelIndices, niceScale, stepIndex, useWidth } from './scale';
import { ChartTooltip } from './Tooltip';

export interface ColumnChartProps {
  label: string;
  categories: string[];
  axisLabels?: string[];
  values: (number | null)[];
  /** Name of the measure (tooltip). */
  measure: string;
  format: (v: number) => string;
  tickFormat?: (v: number) => string;
  /** Fill per value (default: positive pole for >= 0, negative pole for < 0). */
  colorFor?: (v: number) => string;
  height?: number;
  tooltipExtra?: (i: number) => ReactNode;
  /** Indices whose value is printed at the column tip (keep it selective). */
  labelAt?: number[];
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/** Column path with a rounded data end and a square base. */
function columnPath(x0: number, w: number, yBase: number, yVal: number): string {
  const h = Math.abs(yBase - yVal);
  if (h < 0.5) return '';
  const r = Math.min(4, w / 2, h);
  const x1 = x0 + w;
  if (yVal < yBase) {
    // Upward column: rounded top.
    return `M${x0},${yBase}V${yVal + r}Q${x0},${yVal} ${x0 + r},${yVal}H${x1 - r}Q${x1},${yVal} ${x1},${yVal + r}V${yBase}Z`;
  }
  // Downward column: rounded bottom.
  return `M${x0},${yBase}V${yVal - r}Q${x0},${yVal} ${x0 + r},${yVal}H${x1 - r}Q${x1},${yVal} ${x1},${yVal - r}V${yBase}Z`;
}

export function ColumnChart(p: ColumnChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const [active, setActive] = useState<number | null>(null);
  const [keyboard, setKeyboard] = useState(false);
  const liveId = useId();
  const n = p.categories.length;
  const plotH = p.height ?? 180;
  const axisLabels = p.axisLabels ?? p.categories;
  const tickFmt = p.tickFormat ?? p.format;
  const colorFor = p.colorFor ?? ((v: number) => (v >= 0 ? 'var(--pos)' : 'var(--neg)'));

  const vals = p.values.filter(finite);
  const scale = niceScale(Math.min(0, ...vals), Math.max(0, ...vals), 4);
  const top = 16;
  const y = (v: number) => top + plotH * (1 - (v - scale.lo) / (scale.hi - scale.lo || 1));
  const left = Math.max(...scale.ticks.map((t) => tickFmt(t).length)) * 6.6 + 12;
  const right = 12;
  const bottom = 24;
  const plotW = Math.max(40, width - left - right);
  const step = plotW / Math.max(1, n);
  const barW = Math.max(2, Math.min(24, step * 0.62));
  const cx = (i: number) => left + step * (i + 0.5);
  const totalH = top + plotH + bottom;
  const y0 = y(0);
  const shownLabels = labelIndices(n, plotW, Math.max(1, ...axisLabels.map((l) => l.length)));
  const labelSet = new Set(p.labelAt ?? []);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = stepIndex(e.key, active, n);
    if (next === undefined) return;
    e.preventDefault();
    setKeyboard(true);
    setActive(next);
  };
  const announce =
    keyboard && active !== null
      ? `${p.categories[active]}: ${p.measure} ${finite(p.values[active]) ? p.format(p.values[active] as number) : 'no data'}`
      : '';

  return (
    <div
      ref={ref}
      className="chart"
      tabIndex={0}
      role="group"
      aria-roledescription="chart"
      aria-label={`${p.label}. Use the arrow keys to read values; the table view lists them all.`}
      aria-describedby={liveId}
      onKeyDown={onKey}
      onFocus={(e) => {
        if (!focusVisible(e.currentTarget)) return;
        setKeyboard(true);
        setActive((a) => (a === null ? n - 1 : a));
      }}
      onBlur={() => {
        setKeyboard(false);
        setActive(null);
      }}
      onPointerLeave={() => !keyboard && setActive(null)}
    >
      <svg width={width} height={totalH} viewBox={`0 0 ${width} ${totalH}`} aria-hidden="true" className="chart-svg">
        {scale.ticks.map((t) => (
          <g key={t}>
            {t !== 0 ? <line className="grid" x1={left} x2={left + plotW} y1={y(t)} y2={y(t)} /> : null}
            <text className="tick" x={left - 8} y={y(t)} dy="0.32em" textAnchor="end">
              {tickFmt(t)}
            </text>
          </g>
        ))}
        {axisLabels.map((l, i) => {
          if (!shownLabels.has(i)) return null;
          const pos = edgeSafeLabel(cx(i), l, width);
          return (
            <text key={i} className="tick" x={pos.x} y={top + plotH + 16} textAnchor={pos.anchor}>
              {l}
            </text>
          );
        })}
        {p.values.map((v, i) => {
          if (!finite(v)) return null;
          const d = columnPath(cx(i) - barW / 2, barW, y0, y(v));
          const dim = active !== null && active !== i;
          // Value label: above a positive tip; above the baseline for a negative column (clear of the x-axis labels).
          const valueText = labelSet.has(i) ? p.format(v) : '';
          const valuePos = valueText ? edgeSafeLabel(cx(i), valueText, width) : undefined;
          return (
            <g key={i}>
              {d ? <path className={`bar${dim ? ' dim' : ''}`} d={d} style={{ fill: colorFor(v) }} /> : null}
              {valuePos ? (
                <text className="end-label" x={valuePos.x} y={v >= 0 ? y(v) - 5 : y0 - 5} textAnchor={valuePos.anchor}>
                  {valueText}
                </text>
              ) : null}
            </g>
          );
        })}
        <line className="axis" x1={left} x2={left + plotW} y1={y0} y2={y0} />
        {p.values.map((_, i) => (
          <rect
            key={`hit-${i}`}
            className="hit"
            x={left + step * i}
            y={top}
            width={step}
            height={plotH}
            onPointerEnter={() => setActive(i)}
            onPointerDown={() => setActive(i)}
          />
        ))}
      </svg>
      {active !== null ? (
        <ChartTooltip x={cx(active)} top={top} width={width}>
          <div className="tt-title">{p.categories[active]}</div>
          <div className="tt-row">
            {finite(p.values[active]) ? (
              <span className="tt-key" style={{ background: colorFor(p.values[active] as number) }} />
            ) : null}
            <strong>{finite(p.values[active]) ? p.format(p.values[active] as number) : '—'}</strong>
            <span className="tt-label">{p.measure}</span>
          </div>
          {p.tooltipExtra ? <div className="tt-extra">{p.tooltipExtra(active)}</div> : null}
        </ChartTooltip>
      ) : null}
      <div id={liveId} className="sr-only" aria-live="polite">
        {announce}
      </div>
    </div>
  );
}
