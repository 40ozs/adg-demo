// PORT: copied from CSW frontend/src/lib/table/prefs.ts @ 0663c96 (sha256 562abef52a03f86843f6b53ccc987cdaec802d55062c5a88b532b5ddd9e8daee).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
/**
 * Column preferences per table and browser (design contract §8.2, implementation plan decision 2):
 * `localStorage["ebm.<app>.table.<tableId>.v1"] = {order, hidden, widths}`. Only column choices are stored, never
 * data, and nothing is sent to a server. A stored value is validated on load: unknown ids dropped, new columns
 * appended in their default position, mandatory columns never hidden, widths integers within 72–1200 px; a malformed
 * value is ignored.
 */

export const MIN_WIDTH = 72;
export const MAX_WIDTH = 1200;

export interface ColumnSpec {
  readonly id: string;
  readonly label: string;
  readonly mandatory?: boolean | undefined;
  /** Shown until the user hides it (default true). */
  readonly visible?: boolean | undefined;
}

export interface ColumnPrefs {
  readonly order: readonly string[];
  readonly hidden: readonly string[];
  readonly widths: Readonly<Record<string, number>>;
}

export function defaultPrefs(columns: readonly ColumnSpec[]): ColumnPrefs {
  return {
    order: columns.map((c) => c.id),
    hidden: columns.filter((c) => c.visible === false).map((c) => c.id),
    widths: {},
  };
}

export function validatePrefs(columns: readonly ColumnSpec[], raw: unknown): ColumnPrefs {
  const d = defaultPrefs(columns);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return d;
  const byId = new Map(columns.map((c) => [c.id, c]));
  const value = raw as Record<string, unknown>;
  const ids = (list: unknown): string[] | null =>
    Array.isArray(list)
      ? [...new Set(list.filter((id): id is string => typeof id === "string" && byId.has(id)))]
      : null;
  const order = ids(value.order) ?? [...d.order];
  const hidden = ids(value.hidden) ?? [...d.hidden];
  const widths: Record<string, number> = {};
  if (typeof value.widths === "object" && value.widths !== null && !Array.isArray(value.widths)) {
    for (const [id, w] of Object.entries(value.widths as Record<string, unknown>)) {
      if (byId.has(id) && Number.isInteger(w) && (w as number) >= MIN_WIDTH && (w as number) <= MAX_WIDTH)
        widths[id] = w as number;
    }
  }
  return {
    order: [...order, ...d.order.filter((id) => !order.includes(id))],
    hidden: hidden.filter((id) => byId.get(id)?.mandatory !== true),
    widths,
  };
}

export const prefsKey = (app: string, tableId: string) => `ebm.${app}.table.${tableId}.v1`;

export function loadPrefs(key: string, columns: readonly ColumnSpec[]): ColumnPrefs {
  try {
    // Column choices only, never inventory data (contract §8.2).
    // eslint-disable-next-line no-restricted-properties
    return validatePrefs(columns, JSON.parse(window.localStorage.getItem(key) ?? "null"));
  } catch {
    return defaultPrefs(columns);
  }
}

export function savePrefs(key: string, prefs: ColumnPrefs): void {
  try {
    // eslint-disable-next-line no-restricted-properties
    window.localStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    // Storage refused (a private window): the choice lasts for this page only.
  }
}

export const clampWidth = (w: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(w)));
