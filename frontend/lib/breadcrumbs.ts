/**
 * The route-to-breadcrumb map (D-ADG-12): one table, so every page below Overview names where it is, and a list
 * crumb always leads back to its list, whose previous state the return link restores (`lib/list-return.ts`).
 *
 * A trail is Overview, the parent lists, then the current page as text. A page whose record has a name says it with
 * `<CrumbLeaf label="...">` (components/Breadcrumbs.tsx); until then the generic noun stands in. A page that
 * draws a richer trail of its own (a resource's server, share and directories) is marked `own`, and the shell then
 * adds nothing, so there is never a second trail.
 */

export interface TrailCrumb {
  readonly label: string;
  /** Null for the current page, which is text rather than a link to itself. */
  readonly href: string | null;
  /** The crumb is a list page: its link restores the list's last filters, search, sort and page. */
  readonly list?: boolean;
  /** The crumb is the Access composer: its link carries this page's question and view (`composerQuery`). */
  readonly composer?: boolean;
}

interface RouteTrail {
  readonly path: RegExp;
  readonly parents: readonly TrailCrumb[];
  readonly leaf: string;
  readonly own?: boolean;
}

const OVERVIEW: TrailCrumb = { label: "Overview", href: "/" };
const list = (label: string, href: string): TrailCrumb => ({ label, href, list: true });
const FINDINGS = list("Findings", "/risks");
const ALERTS = list("Alerts", "/risks/alerts");
const ACCESS = list("Access", "/access");
// The explain and investigate addresses are the composer with a question: Access from them keeps that question.
const ACCESS_WITH_QUESTION: TrailCrumb = { ...ACCESS, composer: true };
const CHANGES = list("Changes", "/changes");
const IDENTITIES = list("Identities", "/identities");
const RESOURCES = list("Resources", "/resources");
const REVIEWS = list("Reviews", "/governance");
const WHAT_IF = list("What-if", "/simulations");

const ROUTES: readonly RouteTrail[] = [
  { path: /^\/risks$/, parents: [OVERVIEW], leaf: "Findings" },
  { path: /^\/risks\/alerts$/, parents: [OVERVIEW], leaf: "Alerts" },
  { path: /^\/risks\/alerts\/[^/]+$/, parents: [OVERVIEW, ALERTS], leaf: "Alert" },
  { path: /^\/risks\/finding\/[^/]+$/, parents: [OVERVIEW, FINDINGS], leaf: "Finding" },
  { path: /^\/access$/, parents: [OVERVIEW], leaf: "Access" },
  { path: /^\/access\/explain$/, parents: [OVERVIEW, ACCESS_WITH_QUESTION], leaf: "Explain" },
  { path: /^\/access\/investigate$/, parents: [OVERVIEW, ACCESS_WITH_QUESTION], leaf: "Investigate" },
  { path: /^\/changes$/, parents: [OVERVIEW], leaf: "Changes" },
  { path: /^\/changes\/compare$/, parents: [OVERVIEW, CHANGES], leaf: "Compare" },
  { path: /^\/changes\/impact$/, parents: [OVERVIEW, CHANGES], leaf: "Why access changed" },
  { path: /^\/identities$/, parents: [OVERVIEW], leaf: "Identities" },
  { path: /^\/identities\/users$/, parents: [OVERVIEW], leaf: "Users" },
  { path: /^\/identities\/groups$/, parents: [OVERVIEW], leaf: "Groups" },
  { path: /^\/identities\/principal(\/.*)?$/, parents: [OVERVIEW, IDENTITIES], leaf: "Identity" },
  { path: /^\/resources$/, parents: [OVERVIEW], leaf: "Resources" },
  { path: /^\/resources\/directories$/, parents: [OVERVIEW, RESOURCES], leaf: "Directories" },
  { path: /^\/resources\/shares$/, parents: [OVERVIEW, RESOURCES], leaf: "Shares" },
  // Their own trails: server, share, then each directory (lib/resources.ts `resourceBreadcrumb`).
  { path: /^\/resources\/(server|share|directory)$/, parents: [OVERVIEW, RESOURCES], leaf: "", own: true },
  { path: /^\/governance$/, parents: [OVERVIEW], leaf: "Reviews" },
  { path: /^\/governance\/(campaigns|items)\/[^/]+$/, parents: [OVERVIEW, REVIEWS], leaf: "", own: true },
  { path: /^\/simulations$/, parents: [OVERVIEW], leaf: "What-if" },
  { path: /^\/simulations\/new$/, parents: [OVERVIEW, WHAT_IF], leaf: "New proposal" },
  { path: /^\/simulations\/[^/]+$/, parents: [OVERVIEW, WHAT_IF], leaf: "Proposal" },
  { path: /^\/collectors$/, parents: [OVERVIEW], leaf: "Collectors" },
  { path: /^\/settings$/, parents: [OVERVIEW], leaf: "Settings" },
  { path: /^\/status$/, parents: [OVERVIEW], leaf: "System status" },
  { path: /^\/search$/, parents: [OVERVIEW], leaf: "Search" },
  { path: /^\/demo$/, parents: [OVERVIEW], leaf: "Demo guide" },
];

/**
 * The trail for `pathname`, or null for Overview, the sign-in page, a page that draws its own trail (`own`), and any
 * path the map does not know (no trail rather than a guessed one). `leaf` names the current record when the page
 * knows it.
 */
export function trailFor(pathname: string, leaf?: string | null): TrailCrumb[] | null {
  const route = ROUTES.find((candidate) => candidate.path.test(pathname));
  if (route === undefined || route.own === true) return null;
  return [...route.parents, { label: leaf ?? route.leaf, href: null }];
}

/** Whether the page at `pathname` draws its own trail, so the shell draws none. */
export function drawsOwnTrail(pathname: string): boolean {
  return ROUTES.find((candidate) => candidate.path.test(pathname))?.own === true;
}
