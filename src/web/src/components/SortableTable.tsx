/**
 * Accessible sortable table: sortable headers are buttons inside <th aria-sort>, empty values sort
 * last in both directions, sorting can be controlled (URL state) or internal. A column's `title` is the header's
 * hover tooltip and also the sort button's accessible description (tooltips never reach keyboard or touch users).
 */
import { useId, useMemo, useState, type ReactNode } from 'react';
import { TableWrap } from './ui';

export type SortDir = 'asc' | 'desc';
export type SortState<K extends string = string> = { key: K; dir: SortDir };
type SortVal = number | string | null | undefined;

export interface Column<R, K extends string = string> {
  key: K;
  header: ReactNode;
  /** Explanation: the header's tooltip and the sort button's description (pages also show a visible legend). */
  title?: string;
  numeric?: boolean;
  /** Omit for a non-sortable column. */
  sortValue?: (row: R) => SortVal;
  /** First direction when this column is chosen (default: desc for numbers, asc for text). */
  defaultDir?: SortDir;
  render: (row: R) => ReactNode;
  className?: string;
  /** Render this cell as a row header (<th scope="row">). */
  rowHeader?: boolean;
}

interface Props<R, K extends string> {
  label: string;
  caption?: ReactNode;
  rows: readonly R[];
  columns: readonly Column<R, K>[];
  rowKey: (row: R) => string;
  /** Controlled sort; omit to sort internally starting from `initialSort`. */
  sort?: SortState<K>;
  initialSort?: SortState<K>;
  onSortChange?: (s: SortState<K>) => void;
  /** Rows are already sorted by the caller (controlled sort with external sorting). */
  presorted?: boolean;
  rowClassName?: (row: R) => string | undefined;
  onRowClick?: (row: R) => void;
  empty?: ReactNode;
  className?: string;
}

function compareVals(a: SortVal, b: SortVal, dir: SortDir): number {
  const ea = a === null || a === undefined || (typeof a === 'number' && !Number.isFinite(a));
  const eb = b === null || b === undefined || (typeof b === 'number' && !Number.isFinite(b));
  if (ea && eb) return 0;
  if (ea) return 1;
  if (eb) return -1;
  const sign = dir === 'asc' ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return sign * (a - b);
  return sign * String(a).localeCompare(String(b));
}

export function SortableTable<R, K extends string = string>(props: Props<R, K>) {
  const { columns, rows, sort: controlled, initialSort, onSortChange, presorted } = props;
  const [internal, setInternal] = useState<SortState<K> | undefined>(initialSort);
  const sort = controlled ?? internal;
  const uid = useId();

  const sorted = useMemo(() => {
    if (presorted || !sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sortValue) return rows;
    const get = col.sortValue;
    return [...rows].map((r, i) => ({ r, i })).sort((x, y) => compareVals(get(x.r), get(y.r), sort.dir) || x.i - y.i).map((x) => x.r);
  }, [rows, columns, sort, presorted]);

  const choose = (col: Column<R, K>) => {
    const first: SortDir = col.defaultDir ?? (col.numeric ? 'desc' : 'asc');
    const next: SortState<K> =
      sort && sort.key === col.key ? { key: col.key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key: col.key, dir: first };
    if (!controlled) setInternal(next);
    onSortChange?.(next);
  };

  return (
    <TableWrap label={props.label}>
      <table className={`data${props.className ? ` ${props.className}` : ''}`}>
        {props.caption ? <caption>{props.caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((col) => {
              const active = sort?.key === col.key;
              const ariaSort = active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined;
              const cls = [col.numeric ? 'num' : '', col.className ?? ''].filter(Boolean).join(' ') || undefined;
              const descId = col.sortValue && col.title ? `${uid}-${col.key}` : undefined;
              return (
                <th key={col.key} scope="col" className={cls} aria-sort={col.sortValue ? ariaSort : undefined} title={col.title}>
                  {col.sortValue ? (
                    <button type="button" className={`sort-btn${active ? ' active' : ''}`} onClick={() => choose(col)} aria-describedby={descId}>
                      <span>{col.header}</span>
                      <span className="sort-ind" aria-hidden="true">
                        {active ? (sort!.dir === 'asc' ? '▲' : '▼') : '↕'}
                      </span>
                    </button>
                  ) : (
                    col.header
                  )}
                  {/* hidden: kept out of the header's name (read for every cell), still read as the button's description */}
                  {descId ? (
                    <span id={descId} hidden>
                      {col.title}
                    </span>
                  ) : null}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.length === 0 ? (
            <tr>
              <td colSpan={columns.length} className="empty-cell">
                {props.empty ?? 'Nothing to show.'}
              </td>
            </tr>
          ) : (
            sorted.map((row) => (
              <tr
                key={props.rowKey(row)}
                className={[props.rowClassName?.(row), props.onRowClick ? 'clickable' : ''].filter(Boolean).join(' ') || undefined}
                onClick={
                  props.onRowClick
                    ? (e) => {
                        // Let real links/buttons inside the row handle their own clicks.
                        if ((e.target as HTMLElement).closest('a,button,input,select,label')) return;
                        props.onRowClick!(row);
                      }
                    : undefined
                }
              >
                {columns.map((col) => {
                  const cls = [col.numeric ? 'num' : '', col.className ?? ''].filter(Boolean).join(' ') || undefined;
                  return col.rowHeader ? (
                    <th key={col.key} scope="row" className={cls}>
                      {col.render(row)}
                    </th>
                  ) : (
                    <td key={col.key} className={cls}>
                      {col.render(row)}
                    </td>
                  );
                })}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </TableWrap>
  );
}
