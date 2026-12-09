/**
 * Multi-series line chart over ordered categories.
 * Marks: 2px round lines, >=8px markers with a 2px surface ring, hairline solid grid, recessive axes.
 * Hover: a crosshair snaps to the nearest category and one tooltip lists every series.
 * Keyboard: focus the chart and use arrow keys / Home / End; values are announced politely.
 */
import { useId, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { edgeSafeLabel, focusVisible, labelIndices, niceScale, stepIndex, useWidth } from './scale';
import { ChartTooltip } from './Tooltip';

export interface LineSeries {
  key: string;
  label: string;
  /** CSS color (a custom property, e.g. "var(--series-1)"). */
  color: string;
  values: (number | null)[];
  /** De-emphasized context series (drawn underneath). */
  context?: boolean;
}

export interface LineChartProps {
  /** Accessible name. */
  label: string;
  /** Full category names (tooltip / announcements). */
  categories: string[];
  /** Short x-axis labels (default: categories). */
  axisLabels?: string[];
  series: LineSeries[];
  format: (v: number) => string;
  tickFormat?: (v: number) => string;
  /** Force the domain to include these values. */
  include?: number[];
  clampLo?: number;
  clampHi?: number;
  /** Plot height in px (excluding axes). */
  height?: number;
  tooltipExtra?: (i: number) => ReactNode;
  /** Draw a marker on every point (default: when there are at most 16 points). */
  markers?: boolean;
}

const finite = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

function linePath(values: (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (!finite(v)) {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  });
  return d;
}

export function LineChart(p: LineChartProps) {
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const [active, setActive] = useState<number | null>(null);
  const [keyboard, setKeyboard] = useState(false);
  const liveId = useId();
  const n = p.categories.length;
  const plotH = p.height ?? 200;
  const axisLabels = p.axisLabels ?? p.categories;
  const tickFmt = p.tickFormat ?? p.format;

  const values = p.series.flatMap((s) => s.values.filter(finite));
  const scale = niceScale(Math.min(...values, ...(p.include ?? [])), Math.max(...values, ...(p.include ?? [])), 4, p.clampLo, p.clampHi);
  const top = 12;
  const y = (v: number) => top + plotH * (1 - (v - scale.lo) / (scale.hi - scale.lo || 1));

  // Direct end labels (value at the line end) only when they don't collide; else legend + tooltip carry it.
  const ends = p.series
    .map((s) => {
      for (let i = s.values.length - 1; i >= 0; i--) if (finite(s.values[i])) return { s, i, v: s.values[i] as number };
      return undefined;
    })
    .filter((e): e is { s: LineSeries; i: number; v: number } => !!e);
  const endYs = ends.map((e) => y(e.v)).sort((a, b) => a - b);
  const endLabels = p.series.length <= 4 && ends.length > 0 && endYs.every((v, i) => i === 0 || v - endYs[i - 1]! >= 14);

  const left = Math.max(...scale.ticks.map((t) => tickFmt(t).length)) * 6.6 + 12;
  const right = endLabels ? Math.max(...ends.map((e) => p.format(e.v).length)) * 6.6 + 16 : 14;
  const bottom = 24;
  const plotW = Math.max(40, width - left - right);
  const step = plotW / Math.max(1, n);
  const x = (i: number) => left + step * (i + 0.5);
  const totalH = top + plotH + bottom;
  const shownLabels = labelIndices(n, plotW, Math.max(1, ...axisLabels.map((l) => l.length)));
  const markersAll = p.markers ?? n <= 16;

  const pick = (e: PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.ownerSVGElement?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const px = ((e.clientX - rect.left) * width) / rect.width;
    setActive(Math.max(0, Math.min(n - 1, Math.floor((px - left) / step))));
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = stepIndex(e.key, active, n);
    if (next === undefined) return;
    e.preventDefault();
    setKeyboard(true);
    setActive(next);
  };

  // Context series are drawn first (underneath) but read last (tooltip, announcements).
  const ordered = [...p.series.filter((s) => s.context), ...p.series.filter((s) => !s.context)];
  const readOrder = [...p.series.filter((s) => !s.context), ...p.series.filter((s) => s.context)];
  const announce =
    keyboard && active !== null
      ? `${p.categories[active]}: ${readOrder.map((s) => `${s.label} ${finite(s.values[active]) ? p.format(s.values[active] as number) : 'no data'}`).join(', ')}`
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
    >
      <svg width={width} height={totalH} viewBox={`0 0 ${width} ${totalH}`} aria-hidden="true" className="chart-svg">
        {scale.ticks.map((t) => (
          <g key={t}>
            <line className="grid" x1={left} x2={left + plotW} y1={y(t)} y2={y(t)} />
            <text className="tick" x={left - 8} y={y(t)} dy="0.32em" textAnchor="end">
              {tickFmt(t)}
            </text>
          </g>
        ))}
        <line className="axis" x1={left} x2={left + plotW} y1={top + plotH} y2={top + plotH} />
        {axisLabels.map((l, i) => {
          if (!shownLabels.has(i)) return null;
          const pos = edgeSafeLabel(x(i), l, width);
          return (
            <text key={i} className="tick" x={pos.x} y={top + plotH + 16} textAnchor={pos.anchor}>
              {l}
            </text>
          );
        })}
        {active !== null ? <line className="crosshair" x1={x(active)} x2={x(active)} y1={top} y2={top + plotH} /> : null}
        {ordered.map((s) => (
          <path key={s.key} className={`line${s.context ? ' context' : ''}`} d={linePath(s.values, x, y)} style={{ stroke: s.color }} />
        ))}
        {ordered.map((s) =>
          s.values.map((v, i) => {
            if (!finite(v)) return null;
            const isolated = !finite(s.values[i - 1]) && !finite(s.values[i + 1]);
            const isEnd = ends.some((e) => e.s === s && e.i === i);
            if (!(markersAll || isolated || isEnd || i === active)) return null;
            return <circle key={`${s.key}-${i}`} className="marker" cx={x(i)} cy={y(v)} r={i === active ? 5 : 4} style={{ fill: s.color }} />;
          }),
        )}
        {endLabels
          ? ends.map((e) => (
              <text key={e.s.key} className="end-label" x={x(e.i) + 9} y={y(e.v)} dy="0.32em">
                {p.format(e.v)}
              </text>
            ))
          : null}
        <rect
          className="hit"
          x={left}
          y={top}
          width={plotW}
          height={plotH}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={() => !keyboard && setActive(null)}
        />
      </svg>
      {active !== null ? (
        <ChartTooltip x={x(active)} top={top} width={width}>
          <div className="tt-title">{p.categories[active]}</div>
          {readOrder.map((s) => (
            <div key={s.key} className="tt-row">
              <span className="tt-key" style={{ background: s.color }} />
              <strong>{finite(s.values[active]) ? p.format(s.values[active] as number) : '—'}</strong>
              <span className="tt-label">{s.label}</span>
            </div>
          ))}
          {p.tooltipExtra ? <div className="tt-extra">{p.tooltipExtra(active)}</div> : null}
        </ChartTooltip>
      ) : null}
      <div id={liveId} className="sr-only" aria-live="polite">
        {announce}
      </div>
    </div>
  );
}
