/** The chart tooltip: placed beside the active point by its measured width, and kept inside the chart. */
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { tooltipLeft } from './scale';

export function ChartTooltip({ x, top, width, children }: { x: number; top: number; width: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Its width doesn't depend on where it sits (CSS: width max-content, capped at the chart width), so one measure
  // before paint places it.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const box = Math.min(width, el.parentElement?.clientWidth || width);
    el.style.left = `${tooltipLeft(x, el.offsetWidth, box)}px`;
  });
  return (
    <div ref={ref} className="tooltip" style={{ top }} aria-hidden="true">
      {children}
    </div>
  );
}
