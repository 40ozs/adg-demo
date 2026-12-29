/**
 * Legacy query links to fragment state (D-ADG-12). Before the shared list, a list page kept its filters, paging
 * trail and open record in the query string (`/risks?severity=high&finding=...`); the shared list keeps them in the
 * URL fragment (`lib/table/state.ts`). Links in the wild, bookmarks, the demo guide and the browser-session suite
 * still use the old form, so a list page calls `applyLegacyLink()` once on load: the old query is rewritten into the
 * fragment with `replaceState` (no history entry), and anything that cannot be carried is named so the page can say
 * "Link corrected". This module only translates; each list page (lane F2) owns its filter ids and says so here.
 *
 * Inventory (grep of `searchParams` and links under app/, components/, lib/paging.ts), by page:
 *   /risks               severity, rule, status, trail; place, principal stay (a scope); finding goes to /risks/finding/<key>
 *   /risks/alerts        trigger, status, trail; alert goes to /risks/alerts/<key>
 *   /changes             days, show, trail; kind and key select a record's history and stay in the query
 *   /identities/users    q, exclude_local, p      (components/PrincipalDirectory.tsx; groups the same)
 *   /identities/groups   q, exclude_local, p
 *   /simulations         cursor
 *   /governance/campaigns/[id]  status; mine, view, target, principal stay (the server render reads them)
 * `/search?q=` is a search page rather than a list and is not translated.
 */

import { decodeTrail } from "@/lib/paging";

interface PageRule {
  readonly path: RegExp;
  /** Legacy query name to fragment key. */
  readonly fragment: Readonly<Record<string, string>>;
  /** The legacy query name holding a cursor trail; it becomes `page` (a trail's length is its page number). */
  readonly trail?: string;
  /** Names that stay in the query because the server needs them to select a record, not a view of a list. */
  readonly keep?: readonly string[];
  /** Names with no fragment equivalent; named as dropped. */
  readonly drop?: readonly string[];
}

const RULES: readonly PageRule[] = [
  // `place` and `principal` scope the list (a place or an identity), as `kind` and `key` do on /changes: they stay in
  // the query. `finding` and `alert` open a record's own page, which the route sends them to before the list loads.
  { path: /^\/risks$/, fragment: { severity: "severity", rule: "rule", status: "status" }, trail: "trail" },
  { path: /^\/risks\/alerts$/, fragment: { trigger: "trigger", status: "status" }, trail: "trail" },
  { path: /^\/changes$/, fragment: { days: "days", show: "show" }, trail: "trail", keep: ["kind", "key"] },
  { path: /^\/identities\/(users|groups)$/, fragment: { q: "q", exclude_local: "exclude_local" }, trail: "p" },
  { path: /^\/simulations$/, fragment: {}, drop: ["cursor"] },
  {
    path: /^\/governance\/campaigns\/[^/]+$/,
    fragment: { status: "status" },
    // The scope of the page (mine, target, principal) and the drift view are read by the server render: they stay.
    keep: ["mine", "view", "target", "principal"],
  },
];

/** A finding's own page. Plain module on purpose: the server page `app/risks/page.tsx` redirects to it, and a function exported from a "use client" module cannot be called on the server. */
export const findingHref = (key: string): string => `/risks/finding/${encodeURIComponent(key)}`;

export interface LegacyTranslation {
  /** The query to leave on the address ("" when none), with a leading "?". */
  readonly search: string;
  /** The fragment to put on the address, with a leading "#". */
  readonly hash: string;
  /** What could not be carried over, in words for a "Link corrected" notice. */
  readonly dropped: readonly string[];
}

/**
 * The translation of `search` for `pathname`, or null when the address has no legacy list state. State already in
 * `hash` wins over the query: an address is translated once, and the fragment is the newer form.
 */
export function translateLegacyLink(pathname: string, search: string, hash: string): LegacyTranslation | null {
  const rule = RULES.find((candidate) => candidate.path.test(pathname));
  if (rule === undefined) return null;
  const query = new URLSearchParams(search);
  const names = [...rule.trail === undefined ? [] : [rule.trail], ...Object.keys(rule.fragment), ...(rule.drop ?? [])];
  if (!names.some((name) => query.has(name))) return null;

  const fragment = new URLSearchParams(hash.replace(/^#/, ""));
  const rest = new URLSearchParams();
  const dropped: string[] = [];
  const take = (name: string): string | null => {
    const values = query.getAll(name);
    if (values.length > 1) dropped.push(`all but the first ${name}`);
    return values[0] ?? null;
  };

  for (const [name, value] of query) {
    if (rule.keep?.includes(name)) rest.append(name, value);
    else if (!names.includes(name)) rest.append(name, value);
  }
  for (const [legacy, key] of Object.entries(rule.fragment)) {
    const value = take(legacy);
    if (value === null) continue;
    if (fragment.has(key)) dropped.push(`${legacy} (the address already says)`);
    else if (value === "") dropped.push(legacy);
    else fragment.set(key, value);
  }
  if (rule.trail !== undefined && query.has(rule.trail)) {
    const raw = query.getAll(rule.trail);
    const trail = decodeTrail(raw.length === 1 ? raw[0] : raw);
    if (trail.rejected) dropped.push("page");
    else if (!fragment.has("page") && trail.cursors.length > 0) fragment.set("page", String(trail.cursors.length + 1));
  }
  for (const name of rule.drop ?? []) {
    if (query.has(name)) dropped.push(name);
  }

  const q = rest.toString();
  const h = fragment.toString();
  return { search: q === "" ? "" : `?${q}`, hash: h === "" ? "" : `#${h}`, dropped: [...new Set(dropped)] };
}

/**
 * Rewrite the current address in place when it carries a legacy link, and return what was dropped (null when the
 * address was already current). Client only; `replaceState` adds no history entry, so Back leaves the page.
 */
export function applyLegacyLink(): readonly string[] | null {
  const { pathname, search, hash } = window.location;
  const translated = translateLegacyLink(pathname, search, hash);
  if (translated === null) return null;
  window.history.replaceState(window.history.state, "", `${pathname}${translated.search}${translated.hash}`);
  return translated.dropped;
}

/**
 * A link into a list with its state in the fragment (`/risks#severity=high`): the form every list reads, so a link from
 * the overview or the demo guide needs no translation. Empty values are left out.
 */
export function listHref(path: string, state: Readonly<Record<string, string | null | undefined>>): string {
  const fragment = new URLSearchParams();
  for (const [key, value] of Object.entries(state)) {
    if (value !== null && value !== undefined && value !== "") fragment.set(key, value);
  }
  const text = fragment.toString();
  return text === "" ? path : `${path}#${text}`;
}
