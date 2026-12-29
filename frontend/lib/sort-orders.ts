/**
 * The documented presentation orders (D-ADG-5): how a column of named values is ordered when the whole set is
 * ordered here (a complete-response table) and what each order means. The server sorts the large lists with the same
 * orders (`i-adg/B/SORT-KEYS.csv`).
 *
 * **An order is a presentation order, never a risk or privilege hierarchy.** The first value is the first click's
 * first row, nothing more. Tone lives in `lib/status.ts` and is independent of every order here. A value outside an
 * order (unknown, unavailable, withheld, not applicable) sorts last in both directions: the table's sort, not these
 * arrays, puts it there (`rankValue` returns null for it).
 */

export interface DocumentedOrder {
  readonly values: readonly string[];
  /** What the order means, stated beside the column in the table's description and in the docs. */
  readonly meaning: string;
}

const order = (values: readonly string[], meaning: string): DocumentedOrder => ({ values, meaning });

export const ORDERS = {
  severity: order(["critical", "high", "medium", "low", "informational"], "The rule's assigned severity, most severe first. A finding is not scored; severities are never added up."),
  confidence: order(["confirmed", "probable", "possible"], "How firmly the rule establishes the finding, strongest first."),
  findingStatus: order(["open", "resolved"], "Lifecycle: open before resolved."),
  alertState: order(["open", "notice", "resolved"], "Lifecycle: open, then notice (a transient alert), then resolved."),
  runStatus: order(["failed", "partial", "canceled", "running", "pending", "succeeded"], "Worst outcome first: failed, partial, canceled, running, pending, succeeded. Not a ranking of importance."),
  campaignStatus: order(["draft", "active", "closed", "canceled"], "Lifecycle position (draft, active, closed, canceled), not priority."),
  itemStatus: order(["pending", "decided"], "Review progress: pending before decided."),
  itemEvidence: order(["observed", "inferred", "backfilled", "unobserved"], "How the item's history is known (provenance), in the order the schema declares. Not the access engine's certainty."),
  certainty: order(["certain", "at_most", "at_least", "uncertain"], "How exactly the engine bounds the answer: certain first, uncertain last."),
  verdict: order(["granted", "denied", "no_grant"], "The engine's answer. Indeterminate is unknown, not a value, and sorts last."),
  limitingLayer: order(["both", "smb_share", "ntfs", "none"], "Which ACL layer narrowed the right: both, share, NTFS, none. Unknown sorts last."),
  completeness: order(["none", "partial", "in_progress", "complete"], "Collection state, worst first."),
  scopeState: order(["failed", "unavailable", "partial", "running", "collected"], "A collector scope's latest attempt, worst first."),
  aceType: order(["deny", "allow"], "The canonical evaluation order of access control entries: deny before allow. Not a severity."),
  acePermission: order(["read", "change", "full"], "Share permission levels in the order Windows names them. Not a risk ranking."),
  aceSource: order(["explicit", "inherited"], "Explicit entries before inherited ones."),
  edgeKind: order(
    ["directory_group_member", "primary_group", "local_group_member", "well_known_implicit"],
    "How the membership is known; a presentation order only.",
  ),
  direction: order(["gained", "lost", "unchanged"], "Whether access increased, decreased or stayed the same."),
} as const satisfies Record<string, DocumentedOrder>;

export type OrderName = keyof typeof ORDERS;

/** The sentence a rights-mask order carries wherever the Rights column sorts. */
export const RIGHTS_ORDER_NOTE =
  "Rights sort by their numeric access mask, then by label. This is a deterministic order only: it is not a privilege or risk ranking.";

/** `value`'s place in `name`, or null when it is not on the order (it sorts last in both directions). */
export function rankOf(name: OrderName, value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const index = (ORDERS[name].values as readonly string[]).indexOf(value);
  return index === -1 ? null : index;
}
