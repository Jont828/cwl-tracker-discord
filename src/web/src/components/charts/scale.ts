/** Chart helpers: container width measurement and nice linear scales. */
import { useEffect, useRef, useState, type RefObject } from 'react';

/** Measure an element's width (fallback before mount / on the server). */
export function useWidth<T extends HTMLElement>(fallback: number): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWidth(w);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function niceStep(span: number, target: number): number {
  const raw = span / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return m * mag;
}

export interface Scale {
  lo: number;
  hi: number;
  ticks: number[];
}

/** Round [min, max] out to clean ticks (about `target` intervals), optionally clamped. */
export function niceScale(min: number, max: number, target = 4, clampLo = -Infinity, clampHi = Infinity): Scale {
  let a = Number.isFinite(min) ? min : 0;
  let b = Number.isFinite(max) ? max : 1;
  if (a > b) [a, b] = [b, a];
  if (b - a < 1e-9) {
    const pad = Math.abs(a) > 1e-9 ? Math.abs(a) * 0.1 : 1;
    a -= pad;
    b += pad;
  }
  const step = niceStep(b - a, target);
  const clean = (v: number) => Number(v.toPrecision(12));
  const lo = Math.max(clampLo, clean(Math.floor(a / step + 1e-9) * step));
  const hi = Math.min(clampHi, clean(Math.ceil(b / step - 1e-9) * step));
  const ticks: number[] = [];
  for (let v = lo, i = 0; v <= hi + step * 1e-6 && i < 50; v += step, i++) ticks.push(Math.round(v / step) * step);
  if (!ticks.length || ticks[ticks.length - 1]! < hi - step * 1e-6) ticks.push(hi);
  return { lo, hi, ticks: ticks.map((t) => Number(t.toPrecision(12))) };
}

/** Indices of x-axis labels that fit (always includes the last). */
export function labelIndices(n: number, plotWidth: number, maxChars: number): Set<number> {
  const labelW = maxChars * 6.4 + 10;
  const fit = Math.max(1, Math.floor(plotWidth / labelW));
  const stride = Math.max(1, Math.ceil(n / fit));
  const out = new Set<number>();
  for (let i = n - 1; i >= 0; i -= stride) out.add(i);
  return out;
}

/** Centered axis label, pinned to the chart edge when centering would push it outside [0, width]. */
export function edgeSafeLabel(x: number, label: string, width: number): { x: number; anchor: 'start' | 'middle' | 'end' } {
  const half = label.length * 3.4 + 1;
  if (x + half > width - 1) return { x: width - 1, anchor: 'end' };
  if (x - half < 1) return { x: 1, anchor: 'start' };
  return { x, anchor: 'middle' };
}

/**
 * Left edge (px) of a tooltip `tw` wide beside the point at x in a chart `width` wide: right of the point, or left of
 * it past `flipAt` of the width; the other side when it only fits there; clamped into [0, width − tw] when it fits on
 * neither side (narrow phones), so it never sticks out of the chart and widens the page.
 */
export function tooltipLeft(x: number, tw: number, width: number, gap = 12, flipAt = 0.55): number {
  const right = x + gap;
  const left = x - gap - tw;
  const fitsRight = right + tw <= width;
  const fitsLeft = left >= 0;
  const pos = x > width * flipAt ? (fitsLeft || !fitsRight ? left : right) : fitsRight || !fitsLeft ? right : left;
  return Math.max(0, Math.min(pos, width - tw));
}

/** True when focus arrived by keyboard (pointer focus shouldn't pop a tooltip that never closes). */
export function focusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

/** Keyboard stepping through n points; returns the next index or undefined when the key isn't handled. */
export function stepIndex(key: string, current: number | null, n: number): number | null | undefined {
  if (n <= 0) return undefined;
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return current === null ? 0 : Math.min(n - 1, current + 1);
    case 'ArrowLeft':
    case 'ArrowUp':
      return current === null ? n - 1 : Math.max(0, current - 1);
    case 'Home':
      return 0;
    case 'End':
      return n - 1;
    case 'Escape':
      return null;
    default:
      return undefined;
  }
}
