import type { PrincipalSummary } from "@/lib/contracts";
import { ambiguousLabels } from "@/lib/identity";

/**
 * Whether a principal's name is ambiguous depends on the page it is shown in. The list reads a page, calls `remember`
 * once for it, and a cell asks `ambiguousIn(row)`. Held per row object, so a page that leaves memory takes it along.
 */
const BY_ROW = new WeakMap<object, Set<string>>();

export function remember<T extends object>(rows: readonly T[], principalOf: (row: T) => PrincipalSummary): readonly T[] {
  const labels = ambiguousLabels(rows.map(principalOf));
  for (const row of rows) BY_ROW.set(row, labels);
  return rows;
}

export const ambiguousIn = (row: object): Set<string> | undefined => BY_ROW.get(row);
