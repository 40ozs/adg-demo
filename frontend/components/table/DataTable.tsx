// PORT: copied from CSW frontend/src/components/table/DataTable.tsx @ 0663c96 (sha256 23417d7dc9b812d16da89759283df9fe8f878b4b29741f50f9c3f0a52c9e0990).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
"use client";

/**
 * The shared table (contract §8, implementation plan decision 3): sortable headers (buttons under `aria-sort`, whose
 * ▲/▼/↕ indicator is drawn by CSS from it, so a header's text stays its label), a Columns menu (show or hide, reorder, restore defaults; Escape closes it and returns focus),
 * resizable columns (drag the header edge, or ←/→ 16 px and Home on the focused handle), and per-table preferences
 * in this browser (`prefs.ts`). Generic: it knows nothing about any API. Widths are set through the DOM, never as
 * a style attribute (the CSP allows none).
 */
import { Fragment, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import { sortComplete, type SortValue } from "@/lib/table/sort";
import {
  clampWidth,
  type ColumnPrefs,
  type ColumnSpec,
  defaultPrefs,
  loadPrefs,
  MAX_WIDTH,
  MIN_WIDTH,
  savePrefs,
} from "@/lib/table/prefs";
import { type StateSpec } from "@/lib/table/state";

import { useListState } from "./useListState";

export interface TableColumn<T> extends ColumnSpec {
  /** The sort key this column's header toggles, and the direction of its first click. */
  readonly sortKey?: string | undefined;
  readonly sortFirst?: "asc" | "desc" | undefined;
  /**
   * The column's typed sort value (contract §8.4), for sorting a complete set in the browser where the API has no
   * key for it. With it a column is sortable under its `sortKey`, or its id when it has none. `descending` is the
   * sort's direction, for a composite whose missing part sorts last both ways.
   */
  readonly sortValue?: (item: T, clock: string | null, descending: boolean) => SortValue;
  /** A sort that needs the answer's clock (Expiration, Time left): not offered, and refused, without one. */
  readonly sortNeedsClock?: boolean | undefined;
  /**
   * The permission without which the API withholds this field on every row (owner decision SD-S4): for a caller
   * without it the column does not sort (it would order a column of identical withheld values) and says why.
   */
  readonly withheldWithout?: string | undefined;
  /** Why the header does not sort, read with it (set by the list, never by a column). */
  readonly sortNote?: string | undefined;
  /** The Sort menu's words for ascending and descending ("A–Z", "Z–A"); default "ascending", "descending". */
  readonly sortLabels?: readonly [string, string];
  readonly cell: (item: T) => React.ReactNode;
}

/** The key a column sorts under: its `sortKey`, its id when it has only a `sortValue`, else none. */
export const sortKeyOf = (c: { readonly id: string; readonly sortKey?: string | undefined; readonly sortValue?: unknown }) =>
  c.sortKey ?? (c.sortValue ? c.id : undefined);

export function useColumnPrefs(key: string, columns: readonly ColumnSpec[]) {
  // Lists render only for a signed-in session, which exists only in the browser: storage is there to read.
  const [prefs, setPrefs] = useState<ColumnPrefs>(() => loadPrefs(key, columns));
  const update = useCallback(
    (next: ColumnPrefs) => {
      setPrefs(next);
      savePrefs(key, next);
    },
    [key],
  );
  return [prefs, update] as const;
}

export function ColumnsMenu({
  columns,
  prefs,
  onChange,
}: {
  columns: readonly ColumnSpec[];
  prefs: ColumnPrefs;
  onChange: (next: ColumnPrefs) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const byId = new Map(columns.map((c) => [c.id, c]));
  const move = (index: number, by: -1 | 1) => {
    const order = prefs.order.map(
      (id, i) => (i === index ? prefs.order[index + by] : i === index + by ? prefs.order[index] : id) ?? id,
    );
    onChange({ ...prefs, order });
    // Keep focus on the moved column's button so a keyboard user can keep moving it.
    // At the top or bottom that button is disabled, so the row's other one takes focus.
    requestAnimationFrame(() => {
      const button = (dir: number) =>
        list.current?.querySelector<HTMLButtonElement>(`[data-move="${String(index + by)},${String(dir)}"]`);
      const same = button(by);
      (same && !same.disabled ? same : button(-by))?.focus();
    });
  };
  return (
    <details
      ref={details}
      className="colmenu"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !details.current?.open) return;
        details.current.open = false;
        details.current.querySelector("summary")?.focus();
      }}
    >
      <summary className="button button-secondary">Columns</summary>
      <div className="pop" role="group" aria-label="Choose, order and reset columns">
        <p className="muted">
          Shown columns, in order. Hidden columns can still be sorted and filtered. Widths: drag a header edge, or focus
          it and use ← →.
        </p>
        <ul ref={list}>
          {prefs.order.map((id, i) => {
            const c = byId.get(id);
            if (!c) return null;
            return (
              <li key={id}>
                <label>
                  <input
                    type="checkbox"
                    checked={c.mandatory === true || !prefs.hidden.includes(id)}
                    disabled={c.mandatory === true}
                    onChange={(event) => {
                      onChange({
                        ...prefs,
                        hidden: event.currentTarget.checked
                          ? prefs.hidden.filter((h) => h !== id)
                          : [...prefs.hidden, id],
                      });
                    }}
                  />{" "}
                  {c.label}
                  {c.mandatory ? <span className="muted-inline"> required</span> : null}
                </label>
                <span className="mv">
                  <button
                    type="button"
                    className="button button-secondary button-sm"
                    data-move={`${String(i)},-1`}
                    aria-label={`Move ${c.label} up`}
                    disabled={i === 0}
                    onClick={() => {
                      move(i, -1);
                    }}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="button button-secondary button-sm"
                    data-move={`${String(i)},1`}
                    aria-label={`Move ${c.label} down`}
                    disabled={i === prefs.order.length - 1}
                    onClick={() => {
                      move(i, 1);
                    }}
                  >
                    ↓
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
        <button
          type="button"
          className="button button-secondary"
          onClick={() => {
            onChange(defaultPrefs(columns));
          }}
        >
          Restore default columns
        </button>
      </div>
    </details>
  );
}

export function DataTable<T>({
  caption,
  columns,
  prefs,
  onPrefs,
  rows,
  rowKey,
  sort,
  onSort,
  expansion,
}: {
  caption: string;
  columns: readonly TableColumn<T>[];
  prefs: ColumnPrefs;
  onPrefs: (next: ColumnPrefs) => void;
  rows: readonly T[];
  rowKey: (item: T) => string;
  /** The current sort ("key" or "-key"). */
  sort: string;
  onSort: (next: string) => void;
  /** A row that opens in place to show its detail (ADG Changes): the toggle is the first column. */
  expansion?: { readonly label: (item: T) => string; readonly render: (item: T) => React.ReactNode } | undefined;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const byId = new Map(columns.map((c) => [c.id, c]));
  const visible = prefs.order.flatMap((id) => {
    const c = byId.get(id);
    return c && (c.mandatory === true || !prefs.hidden.includes(id)) ? [c] : [];
  });
  // Only the first mandatory column names its row; another mandatory column (an action) is an ordinary cell.
  const rowHeaderId = visible.find((c) => c.mandatory === true)?.id;
  const headers = useRef(new Map<string, HTMLTableCellElement>());
  const ids = useId();
  const scroller = useRef<HTMLDivElement>(null);

  // A table wider than its column scrolls inside its own box, never the page; one that fits keeps the page's sticky
  // header (contract §8: persistent header when the table fits without an inner scroller).
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    const check = () => {
      box.toggleAttribute("data-overflow", false);
      const table = box.firstElementChild;
      box.toggleAttribute("data-overflow", table !== null && table.scrollWidth > box.clientWidth + 1);
    };
    check();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    observer?.observe(box);
    return () => {
      observer?.disconnect();
    };
  });

  // Widths go through the DOM (no style attribute under the CSP); an automatic width is measured for its handle.
  useLayoutEffect(() => {
    for (const [id, th] of headers.current) {
      const w = prefs.widths[id];
      th.style.width = w === undefined ? "" : `${String(w)}px`;
      const now = String(w ?? clampWidth(th.getBoundingClientRect().width));
      const handle = th.querySelector(".rz");
      handle?.setAttribute("aria-valuenow", now);
      handle?.setAttribute("aria-valuetext", w === undefined ? `${now} pixels (automatic)` : `${now} pixels`);
    }
  });

  const setWidth = (id: string, width: number | null) => {
    const widths = Object.fromEntries(Object.entries(prefs.widths).filter(([k]) => k !== id));
    if (width !== null) widths[id] = clampWidth(width);
    onPrefs({ ...prefs, widths });
  };
  const widthOf = (id: string) =>
    prefs.widths[id] ?? clampWidth(headers.current.get(id)?.getBoundingClientRect().width ?? MIN_WIDTH);
  const key = sort.replace(/^-/, "");
  const descending = sort.startsWith("-");

  return (
    <div className="dt-scroll" ref={scroller}>
      <table className="table dt-table">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {expansion ? (
              <th scope="col" className="dt-expand">
                <span className="visually-hidden">Details</span>
              </th>
            ) : null}
            {visible.map((c) => {
              const sortKey = sortKeyOf(c);
              const state =
                sortKey === undefined
                  ? undefined
                  : sortKey === key
                    ? descending
                      ? "descending"
                      : "ascending"
                    : "none";
              return (
                <th
                  key={c.id}
                  scope="col"
                  aria-sort={state}
                  // The header is named by its label alone, not by the resize handle inside it.
                  aria-labelledby={`${ids}-${c.id}`}
                  aria-describedby={c.sortNote ? `${ids}-${c.id}-note` : undefined}
                  title={c.sortNote}
                  ref={(el) => {
                    if (el) headers.current.set(c.id, el);
                    else headers.current.delete(c.id);
                  }}
                >
                  {sortKey === undefined ? (
                    <>
                      <span id={`${ids}-${c.id}`}>{c.label}</span>
                      {c.sortNote ? (
                        <span id={`${ids}-${c.id}-note`} className="visually-hidden">
                          {c.sortNote}
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <button
                      id={`${ids}-${c.id}`}
                      type="button"
                      className="th-sort"
                      onClick={() => {
                        const k = sortKey;
                        onSort(k === key ? (descending ? k : `-${k}`) : c.sortFirst === "desc" ? `-${k}` : k);
                      }}
                    >
                      {c.label}
                    </button>
                  )}
                  <span
                    className="rz"
                    role="separator"
                    aria-orientation="vertical"
                    tabIndex={0}
                    aria-label={`Resize ${c.label} column`}
                    aria-valuemin={MIN_WIDTH}
                    aria-valuemax={MAX_WIDTH}
                    onKeyDown={(event) => {
                      if (event.key === "Home") setWidth(c.id, null);
                      else if (event.key === "ArrowLeft" || event.key === "ArrowRight")
                        setWidth(c.id, widthOf(c.id) + (event.key === "ArrowRight" ? 16 : -16));
                      else return;
                      event.preventDefault();
                    }}
                    onPointerDown={(event) => {
                      event.preventDefault();
                      const th = headers.current.get(c.id);
                      if (!th) return;
                      const x0 = event.clientX;
                      const w0 = th.getBoundingClientRect().width;
                      let last = w0;
                      const moveTo = (e: PointerEvent) => {
                        last = clampWidth(w0 + e.clientX - x0);
                        th.style.width = `${String(last)}px`;
                      };
                      const up = () => {
                        window.removeEventListener("pointermove", moveTo);
                        window.removeEventListener("pointerup", up);
                        setWidth(c.id, last);
                      };
                      window.addEventListener("pointermove", moveTo);
                      window.addEventListener("pointerup", up);
                    }}
                  />
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((item) => (
            <Fragment key={rowKey(item)}>
            <tr>
              {expansion ? (
                <td className="dt-expand">
                  <button
                    type="button"
                    className="linkbtn"
                    aria-expanded={open.has(rowKey(item))}
                    aria-controls={`${ids}-detail-${rowKey(item)}`}
                    aria-label={`${open.has(rowKey(item)) ? "Hide" : "Show"} details: ${expansion.label(item)}`}
                    onClick={() => {
                      setOpen((was) => {
                        const next = new Set(was);
                        if (!next.delete(rowKey(item))) next.add(rowKey(item));
                        return next;
                      });
                    }}
                  >
                    <span aria-hidden="true">{open.has(rowKey(item)) ? "▾" : "▸"}</span>
                  </button>
                </td>
              ) : null}
              {visible.map((c) =>
                c.id === rowHeaderId ? (
                  <th key={c.id} scope="row" data-label={c.label}>
                    {c.cell(item)}
                  </th>
                ) : (
                  <td key={c.id} data-label={c.label}>
                    {c.cell(item)}
                  </td>
                ),
              )}
            </tr>
            {expansion && open.has(rowKey(item)) ? (
              <tr id={`${ids}-detail-${rowKey(item)}`} className="dt-detail">
                <td colSpan={visible.length + 1}>{expansion.render(item)}</td>
              </tr>
            ) : null}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A table over a complete set the page already holds (a finding's evaluations, a subject's rule results, the provider
 * manifest): the Columns menu, resizable columns and column preferences of the shared table; every column with a
 * `sortValue` sorts the whole set (contract §8.4) from its header or the Sort menu, the sort kept in the URL fragment
 * under `<urlPrefix>sort`. Until a sort is chosen the rows keep the order given (`defaultLabel` names it). The caller
 * must hold the whole set: where that cannot be proven (`complete` false: an answer as long as the API's bound), no
 * sort is offered and the table says why — never a sort of part of the set.
 */
export function StaticTable<T>({
  caption,
  prefsKey,
  urlPrefix,
  columns,
  rows,
  rowKey,
  defaultLabel = "As listed",
  complete = true,
  nextAction,
}: {
  caption: string;
  prefsKey: string;
  /** "<tableId>." — the table's key prefix in the URL fragment. */
  urlPrefix: string;
  columns: readonly TableColumn<T>[];
  rows: readonly T[];
  rowKey: (item: T) => string;
  /** The Sort menu's name for the order given. */
  defaultLabel?: string;
  /** Whether `rows` is provably the whole set (fewer rows than the API's bound, or the API's total). */
  complete?: boolean;
  /** What the reader can do about an incomplete set, said after the notice (ADG: a refusal always names a next action). */
  nextAction?: React.ReactNode;
}) {
  const [prefs, setPrefs] = useColumnPrefs(prefsKey, columns);
  const options = useMemo(
    () => [
      { value: "", label: defaultLabel },
      ...(complete
        ? columns.flatMap((c) => {
            if (!c.sortValue) return [];
            const [up, down] = c.sortLabels ?? ["ascending", "descending"];
            const pair = [
              { value: c.id, label: `${c.label}, ${up}` },
              { value: `-${c.id}`, label: `${c.label}, ${down}` },
            ];
            return c.sortFirst === "desc" ? pair.reverse() : pair;
          })
        : []),
    ],
    [columns, complete, defaultLabel],
  );
  const spec: StateSpec = useMemo(
    () => ({ sorts: options.map((o) => o.value), defaultSort: "", filters: [], searchable: false, prefix: urlPrefix }),
    [options, urlPrefix],
  );
  const { state, corrected, set } = useListState(spec, true);
  const column = columns.find((c) => c.sortValue && c.id === state.sort.replace(/^-/, ""));
  const ordered = useMemo(
    () =>
      column?.sortValue
        ? sortComplete(rows, (x, d) => column.sortValue?.(x, null, d) ?? null, rowKey, state.sort.startsWith("-"))
        : rows,
    [rows, column, rowKey, state.sort],
  );
  // An answer that may be cut short has no sortable header: a header sort would order a part as if it were the whole.
  const sortable = columns.map(({ sortKey: _key, sortValue, ...c }) => (complete && sortValue ? { ...c, sortValue, sortKey: c.id } : c));
  return (
    <div className="dt">
      <form className="toolbar" aria-label={`Columns of ${caption}`} onSubmit={(e) => { e.preventDefault(); }}>
        {options.length > 1 ? (
          <label className="fl">
            Sort
            <select
              name="sort"
              value={state.sort}
              onChange={(event) => {
                set({ ...state, sort: event.currentTarget.value });
              }}
            >
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <ColumnsMenu columns={columns} prefs={prefs} onChange={setPrefs} />
      </form>
      {corrected.length > 0 ? (
        <div className="notice" role="status">
          <b>Link corrected.</b> <span>Ignored {corrected.join(", ")}: not valid for this table.</span>
        </div>
      ) : null}
      {complete ? null : (
        <p className="computed" role="note">
          Not sortable: this answer is as long as the API&apos;s limit, so it may not be the whole set. Shown in the
          order the API gave.{nextAction ? <> {nextAction}</> : null}
        </p>
      )}
      <div className="table-wrap">
        <DataTable
          caption={caption}
          columns={sortable}
          prefs={prefs}
          onPrefs={setPrefs}
          rows={ordered}
          rowKey={rowKey}
          sort={state.sort}
          onSort={(sort) => {
            set({ ...state, sort });
          }}
        />
      </div>
    </div>
  );
}
