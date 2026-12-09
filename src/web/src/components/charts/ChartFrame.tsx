/**
 * Chart container: title, legend (for 2+ series), the chart, a caption, and a table-view toggle —
 * the accessible twin of every chart, so no value is reachable only through hover.
 */
import { useId, useState, type ReactNode } from 'react';
import { TableWrap } from '../ui';

export interface LegendItem {
  label: string;
  color: string;
  kind: 'line' | 'rect';
}

export interface ChartTable {
  head: string[];
  rows: { key: string; cells: ReactNode[] }[];
}

export function ChartFrame({
  title,
  subtitle,
  legend,
  table,
  note,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  legend?: LegendItem[];
  table: ChartTable;
  note?: ReactNode;
  children: ReactNode;
}) {
  const [showTable, setShowTable] = useState(false);
  const id = useId();
  return (
    <figure className="chart-frame" aria-labelledby={id}>
      <div className="chart-head">
        <div>
          <h3 id={id}>{title}</h3>
          {subtitle ? <p className="chart-sub">{subtitle}</p> : null}
        </div>
        <button type="button" className="btn btn-quiet btn-sm" aria-pressed={showTable} onClick={() => setShowTable((v) => !v)}>
          {showTable ? 'Show chart' : 'Show table'}
        </button>
      </div>
      {legend && legend.length >= 2 && !showTable ? (
        <ul className="legend" aria-label="Legend">
          {legend.map((l) => (
            <li key={l.label}>
              <span className={l.kind === 'line' ? 'lg-line' : 'lg-rect'} style={{ background: l.color }} aria-hidden="true" />
              {l.label}
            </li>
          ))}
        </ul>
      ) : null}
      {showTable ? (
        <TableWrap label={`${title} (table)`}>
          <table className="data compact">
            <thead>
              <tr>
                {table.head.map((h, i) => (
                  <th key={h} scope="col" className={i === 0 ? undefined : 'num'}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r) => (
                <tr key={r.key}>
                  {r.cells.map((c, i) =>
                    i === 0 ? (
                      <th key={i} scope="row">
                        {c}
                      </th>
                    ) : (
                      <td key={i} className="num">
                        {c}
                      </td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : (
        children
      )}
      {note ? <figcaption className="chart-note">{note}</figcaption> : null}
    </figure>
  );
}
