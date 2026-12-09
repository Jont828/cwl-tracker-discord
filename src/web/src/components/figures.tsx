/** Inline figures for table cells: an uncertainty range bar and a thin meter. */
import { clamp, pct } from '../lib/format';

/**
 * Rating with its ~80% interval: hairline track, interval band (light step of the accent ramp) and the
 * point estimate (accent dot with a surface ring). The number is always printed next to it.
 */
export function RangeBar({
  value,
  low,
  high,
  domain = [0.2, 1],
  width = 88,
  label,
}: {
  value: number;
  low: number;
  high: number;
  domain?: [number, number];
  width?: number;
  label?: string;
}) {
  const pad = 5;
  const [d0, d1] = domain;
  const x = (v: number) => pad + clamp((v - d0) / (d1 - d0), 0, 1) * (width - 2 * pad);
  const lo = x(Math.min(low, value));
  const hi = x(Math.max(high, value));
  const aria = label ?? `${pct(value)}, 80% interval ${pct(low)} to ${pct(high)}`;
  return (
    <svg className="rangebar" width={width} height={14} viewBox={`0 0 ${width} 14`} role="img" aria-label={aria}>
      <title>{aria}</title>
      <line className="rb-track" x1={pad} x2={width - pad} y1={7} y2={7} />
      <rect className="rb-band" x={lo} y={4.5} width={Math.max(3, hi - lo)} height={5} rx={2.5} />
      <circle className="rb-dot" cx={x(value)} cy={7} r={4} />
    </svg>
  );
}

/** Thin 0..1 meter; tone picks the fill. The value is printed beside it by the caller. */
export function Meter({ value, tone = 'accent', width = 56 }: { value: number; tone?: 'accent' | 'good' | 'critical' | 'neutral'; width?: number }) {
  const v = clamp(Number.isFinite(value) ? value : 0, 0, 1);
  return (
    <span className="meter" data-tone={tone} style={{ width }} aria-hidden="true">
      <span className="meter-fill" style={{ width: `${v * 100}%` }} />
    </span>
  );
}
