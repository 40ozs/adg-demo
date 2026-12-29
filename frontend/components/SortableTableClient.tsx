"use client";

import type { JSX, ReactNode } from "react";
import { isValidElement, useMemo } from "react";

import { prefsKey } from "@/lib/table/prefs";
import { numberValue, type SortValue as TableSortValue, textValue, timeValue } from "@/lib/table/sort";
import type { SortType, SortValue } from "@/lib/sort";

import { StaticTable, type TableColumn } from "@/components/table/DataTable";
import { useScrollRestore } from "@/components/table/useScrollRestore";

export interface SortableColumn {
  /** The header text (also the column's name in the Columns menu). */
  label: string;
  /** How this column's sort values compare. Text unless said otherwise. */
  type?: SortType;
  /** False for a column of actions, where an order means nothing. */
  sortable?: boolean;
  /** Applied to every body cell of the column (`muted`, for instance). Kept for the markup that passes it. */
  className?: string;
  /** Not shown until chosen in the Columns menu (an optional column). */
  hidden?: boolean;
}

export interface SortableRow {
  key: string;
  /** One rendered cell per column. */
  cells: ReactNode[];
  /** One sort value per column, in the column's own terms; null is blank. */
  sort: SortValue[];
  className?: string;
}

/** A column's sort value in the shared table's terms: typed, with blank (and anything unreadable) last in both directions. */
function valueOf(value: SortValue, type: SortType): TableSortValue {
  if (typeof value === "boolean") return value;
  if (type === "number") return numberValue(typeof value === "string" ? Number(value.replace(/,/g, "")) : value);
  if (type === "date") return timeValue(value);
  return textValue(typeof value === "number" ? String(value) : value);
}

/** The text of a caption given as markup, whitespace collapsed: the table's accessible name. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return isValidElement(node) ? textOf((node.props as { children?: ReactNode }).children) : "";
}

const slug = (text: string, index: number) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `c${String(index)}`;

/**
 * The application's table over a **complete** set the page already holds (D-ADG-1: no current-page-only sorting).
 *
 * It is the shared table (`components/table/DataTable`, copied from CSW): sortable headers, a Columns menu, resizable
 * columns, preferences per table (`ebm.adg.table.<id>.v1`) and the sort in the URL fragment (`<id>.sort`). Cells arrive
 * rendered, from server components, together with the value each column sorts by; the browser orders the whole set.
 * A table that cannot prove it holds the whole set passes `complete={false}`: no sort is offered, and it says so.
 * Lists that the API pages are not this component: they are `components/lists/AdgList`, sorted by the server.
 */
export function SortableTableClient({
  id,
  columns,
  rows,
  caption,
  rowHeader = 0,
  complete = true,
  defaultLabel,
  ownsPage = false,
  nextAction,
}: {
  /** The table's id: its preferences key and fragment prefix. Unique on a page. */
  id: string;
  columns: readonly SortableColumn[];
  rows: readonly SortableRow[];
  caption?: ReactNode;
  /** Kept for the callers that pass it: a hidden caption is always visually hidden in the shared table. */
  captionClassName?: string;
  className?: string;
  /** The column whose cell names the row (`<th scope="row">`), or null for none. */
  rowHeader?: number | null;
  /** Whether `rows` is provably the whole set. */
  complete?: boolean;
  /** The Sort menu's name for the order the rows arrive in. */
  defaultLabel?: string;
  /** This table is the page's main list: returning to the page restores its scroll position (D-ADG-12). One per page. */
  ownsPage?: boolean;
  /** What the reader can do when `complete` is false (said after the notice that no sort is offered). */
  nextAction?: ReactNode;
}): JSX.Element {
  useScrollRestore(ownsPage, true);
  const tableColumns = useMemo<TableColumn<SortableRow>[]>(
    () =>
      columns.map((column, index) => ({
        id: slug(column.label, index),
        label: column.label,
        ...(index === rowHeader ? { mandatory: true } : {}),
        ...(column.hidden === true ? { visible: false } : {}),
        ...(column.sortable === false ? {} : { sortValue: (row: SortableRow) => valueOf(row.sort[index], column.type ?? "text") }),
        cell: (row: SortableRow) => row.cells[index],
      })),
    [columns, rowHeader],
  );
  const text = textOf(caption).replace(/\s+/g, " ").trim() || id;
  return (
    <StaticTable
      caption={text}
      prefsKey={prefsKey("adg", id)}
      urlPrefix={`${id}.`}
      columns={tableColumns}
      rows={rows}
      rowKey={(row) => row.key}
      complete={complete}
      nextAction={nextAction}
      {...(defaultLabel === undefined ? {} : { defaultLabel })}
    />
  );
}
