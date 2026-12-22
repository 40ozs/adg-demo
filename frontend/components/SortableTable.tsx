import { cloneElement, isValidElement } from "react";
import type { ComponentProps, JSX } from "react";

import { SortableTableClient } from "@/components/SortableTableClient";

export type { SortableColumn, SortableRow } from "@/components/SortableTableClient";

/**
 * The application's one table (see `SortableTableClient` for behaviour).
 *
 * A server-side seam, deliberately: a row's `cells` is a positional array, and pages build it
 * with fragments and shared elements that carry no key. The cell's position *is* its identity,
 * so the key is supplied here, once, before the array crosses to the client component --
 * rather than at every one of the ~40 call sites, where it would be easy to forget again.
 */
export function SortableTable({ rows, ...rest }: ComponentProps<typeof SortableTableClient>): JSX.Element {
  const keyed = rows.map((row) => ({
    ...row,
    cells: row.cells.map((cell, index) => (isValidElement(cell) ? cloneElement(cell, { key: index }) : cell)),
  }));
  return <SortableTableClient {...rest} rows={keyed} />;
}
