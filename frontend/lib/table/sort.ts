// PORT: copied from CSW frontend/src/lib/table/sort.ts @ 0663c96 (sha256 014b36b930325a3e7186906fd2248e1750ea40dec4bbfeba97e9464135e7e32a).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
/**
 * Type-aware sorting over a complete result set (design contract §8.4, owner amendment 02). A column's sort value is
 * one of: text (compared as the API compares names: case-insensitive, letters and digits first, punctuation only to
 * break a tie), a number, a time ([epoch ms, µs], `timeKey`), a boolean (false before true), or null — no orderable
 * value (missing, unknown, not reported, not supported, not applicable, never, withheld). No-values sort after every
 * value in both directions (owner decision SD-S2: Critical → Low → Unknown, and Low → Critical → Unknown); ties, and
 * the no-value group itself, break on the row's id in the sort's direction (the server's key: missing ascending,
 * value in the direction, id in the direction). Ordered states (severity, lifecycle) are numbers: their rank in a
 * documented order. Never a formatted display string.
 *
 * Only values the API sent are compared, so a field withheld from the persona cannot order anything: it is null, one
 * constant in the no-value group (SD-S4), names included.
 */
import { compareIds, compareSortable, timeKey } from "@/lib/table/compare";

export type SortValue = string | number | boolean | readonly [number, number] | null;

/** A time sort value from an ISO timestamp, null for anything else (`never`, a knowledge state, withheld). */
export const timeValue = (v: unknown): SortValue => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? timeKey(v) : null);

/** A rank in `order` (earliest = 0), null for a value not in it. */
export function rankValue(order: readonly string[], v: unknown): SortValue {
  const i = typeof v === "string" ? order.indexOf(v) : -1;
  return i < 0 ? null : i;
}

export const textValue = (v: unknown): SortValue => (typeof v === "string" && v.trim() !== "" ? v : null);
export const numberValue = (v: unknown): SortValue => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A knowledge-state field's value when `known`; undefined for every other state, `withheld` included. */
export function knownValue<T>(field: { readonly state: string; readonly value?: T } | null | undefined): T | undefined {
  return field?.state === "known" ? field.value : undefined;
}

/** The Sort menu's words for each kind of order: [ascending, descending]. */
export const SORT_LABELS = {
  text: ["A–Z", "Z–A"],
  time: ["oldest first", "newest first"],
  expiry: ["soonest first", "latest first"],
  count: ["lowest first", "highest first"],
  severity: ["least severe first", "most severe first"],
  boolean: ["No first", "Yes first"],
} as const satisfies Record<string, readonly [string, string]>;

/** The words for a documented order, by its first and last value ("Present first", "Retired first"). */
export const orderLabels = (first: string, last: string): readonly [string, string] => [`${first} first`, `${last} first`];

function compareValues(a: Exclude<SortValue, null>, b: Exclude<SortValue, null>): number {
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b)) {
    // One column yields one type; a mixed column is a programming error, ordered by type so it stays total.
    return (typeof a).localeCompare(typeof b);
  }
  return compareSortable(a as never, b as never);
}

/** `items` with a value first, ordered by it, then by id, both in the given direction; then the no-values, by id in
 * the given direction. Returns a new array. */
export function sortComplete<T>(
  items: readonly T[],
  value: (item: T, descending: boolean) => SortValue,
  idOf: (item: T) => string,
  descending: boolean,
): T[] {
  const sign = descending ? -1 : 1;
  // The direction is passed on: a composite whose missing part sorts last in both directions needs it (export Outcome).
  const keyed = items.map((x) => ({ x, k: value(x, descending), id: idOf(x) }));
  keyed.sort((a, b) => {
    if ((a.k === null) !== (b.k === null)) return a.k === null ? 1 : -1;
    const byValue = a.k === null || b.k === null ? 0 : compareValues(a.k, b.k);
    return sign * (byValue || compareIds(a.id, b.id));
  });
  return keyed.map((e) => e.x);
}
