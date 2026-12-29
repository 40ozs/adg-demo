/**
 * The Access composer's address (D-ADG-12, D-ADG-13, owner section 15): one workspace per (who, what, how), three
 * views of the one `GET /api/v1/access/explain` answer. The question and the view are in the query string, so the
 * answer is a link an auditor can paste into a ticket; `/access/explain` and `/access/investigate` keep working and
 * open the same workspace on the Answer and Investigation views. Nothing here computes access: it names views and
 * builds addresses.
 */

export const ACCESS_PATH = "/access";

export const ACCESS_VIEWS = [
  { id: "answer", label: "Answer", hint: "The verdict in words, its certainty and the evidence it rests on." },
  { id: "paths", label: "Paths", hint: "The routes the rights arrive by, both ACLs, and what removing each relationship would do." },
  { id: "investigation", label: "Investigation", hint: "What was evaluated, the route, what could not be confirmed, and what to look at next." },
] as const;

export type AccessView = (typeof ACCESS_VIEWS)[number]["id"];

/** The view named in the query, or `fallback` for a missing or unknown one (a mistyped link opens the default view). */
export function parseView(value: string | undefined, fallback: AccessView): AccessView {
  return ACCESS_VIEWS.find((view) => view.id === value)?.id ?? fallback;
}

export interface AccessQuestion {
  principal: string;
  resource: string;
  host: string;
  accessPath: string;
}

/** The workspace address for one question and view; empty options stay out of the link. */
export function accessHref(question: AccessQuestion, view: AccessView): string {
  const params = new URLSearchParams({ principal: question.principal, resource: question.resource });
  if (question.host !== "") params.set("host", question.host);
  params.set("access_path", question.accessPath);
  params.set("view", view);
  return `${ACCESS_PATH}?${params.toString()}`;
}

const OPENS_ON: Readonly<Record<string, AccessView>> = { "/access": "answer", "/access/explain": "answer", "/access/investigate": "investigation" };

/**
 * The composer address's query for the question in `search`, on the page at `pathname`, with the view that page shows
 * made explicit; "" when the page is not a composer page or holds no question. A breadcrumb back to Access carries it,
 * so returning to the composer from `/access/explain` or `/access/investigate` restores the inputs and the view.
 */
export function composerQuery(pathname: string, search: string): string {
  const opensOn = OPENS_ON[pathname];
  const params = new URLSearchParams(search);
  if (opensOn === undefined || (!params.has("principal") && !params.has("resource"))) return "";
  params.set("view", parseView(params.get("view") ?? undefined, opensOn));
  return `?${params.toString()}`;
}
