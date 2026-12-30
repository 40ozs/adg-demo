/**
 * Deciding what a view should show, and — for an empty one — what emptiness means.
 *
 * This is the module the phase exists for. An ADG list with nothing in it means one of
 * several completely different things:
 *
 * - nothing is there, and collection is current;
 * - nothing is there, but a collector failed, so nobody actually looked;
 * - the request failed;
 * - the session ended;
 * - the account may not see this.
 *
 * Reading the second as the first is the specific mistake this product must never invite:
 * "no risky permissions on this share" and "no scan of this share" look identical in a
 * table and mean opposite things. So the decision is a pure function over the API result
 * and the backend's own coverage verdict, and every view renders the state it is handed
 * rather than inferring one from `items.length === 0`.
 *
 * The backend owns the coverage judgement (`app/domain/collection.py`). Nothing here
 * re-derives it, and nothing here computes permissions.
 */

import type { ApiFailure, ApiResult } from "@/lib/api/client";
import { ageSentence } from "@/lib/collection-age";
import type { CollectionStatus } from "@/lib/contracts";

export type ViewState<T> =
  | { kind: "ready"; data: T; caveat: Caveat | null }
  | { kind: "empty"; reason: EmptyReason; headline: string; explanation: string }
  | { kind: "unauthenticated"; headline: string; explanation: string }
  | { kind: "forbidden"; headline: string; explanation: string }
  | { kind: "error"; headline: string; explanation: string; failure: ApiFailure; object?: string };

/** Why a view has nothing to show. */
export type EmptyReason =
  | "nothing-collected"
  | "collection-failed"
  | "collection-incomplete"
  | "no-matches";

/** A banner shown above data that is present but cannot be read as complete. */
export interface Caveat {
  severity: "warning" | "info";
  headline: string;
  explanation: string;
}

export interface ClassifyOptions<T> {
  /** True when the payload has no rows. Supplied by the caller, which knows its own shape. */
  isEmpty: (data: T) => boolean;
  /** The backend's coverage verdict, when the view could fetch one. */
  coverage?: CollectionStatus | null;
  /** What the user was looking at, for the empty message: "shares", "identities", … A single record is "this share". */
  subject: string;
  /** The key or id the page was asked for, so a missing record is named in the error ("no record for <object>"). */
  object?: string;
}

/** The words for a read that ran out of time (computational limit): a limit on the work, never an answer about access or data. */
export const TIMEOUT_EXPLANATION =
  "The question took longer than ADG allows, so it was stopped. This is a limit on the work, not an answer: it does " +
  "not mean there is no access, and it does not mean there is nothing here. Try again, or ask a narrower question " +
  "(one server, one share, a shorter window).";

export function classify<T>(result: ApiResult<T>, options: ClassifyOptions<T>): ViewState<T> {
  if (!result.ok) {
    return fromFailure<T>(result.failure, options.subject, options.object);
  }

  const caveat = coverageCaveat(options.coverage ?? null);

  if (!options.isEmpty(result.data)) {
    return { kind: "ready", data: result.data, caveat };
  }

  return emptyState<T>(options.subject, options.coverage ?? null);
}

function fromFailure<T>(failure: ApiFailure, subject: string, object?: string): ViewState<T> {
  if (failure.kind === "unauthenticated") {
    return {
      kind: "unauthenticated",
      headline: "Your session has ended",
      explanation: "Sign in again to continue. Nothing was lost.",
    };
  }
  if (failure.kind === "forbidden") {
    return {
      kind: "forbidden",
      headline: `Your account cannot see ${subject}`,
      // The API's message names the capability required and the roles held, which is what
      // an administrator needs in order to fix it. It refuses this account; it never says the thing exists or is absent.
      explanation: `${failure.message} Ask an administrator for the access it names. This says nothing about whether what you asked for exists.`,
    };
  }
  if (failure.kind === "timeout") {
    // A computational limit, whether this page gave up waiting or the API stopped the query (C18). The API's own text
    // speaks of "a change it asked for", which a read never makes, and a socket error text says nothing to a reader.
    return { kind: "error", headline: headlineFor(failure, subject), explanation: TIMEOUT_EXPLANATION, failure };
  }
  const said = failure.detail ?? failure.message;
  // The id is shown once: the API's own sentence is dropped when it only repeats the id ("No finding <id>.").
  const rest = object !== undefined && said.includes(object) ? "" : ` ${said}`;
  const lead =
    failure.kind === "not_found" && object !== undefined
      ? `ADG holds no record for ${object}.`
      : failure.kind === "invalid_request" && object !== undefined
        ? `Nothing was looked up for ${object}.`
        : null;
  return {
    kind: "error",
    headline: headlineFor(failure, subject),
    explanation: lead === null ? said : `${lead}${rest}`,
    failure,
    ...(lead === null ? {} : { object }),
  };
}

function headlineFor(failure: ApiFailure, subject: string): string {
  switch (failure.kind) {
    case "timeout":
      return "ADG did not answer in time";
    case "unreachable":
      return "ADG could not reach its API";
    case "not_found":
      return `Not found: ${subject}`;
    case "invalid_request":
      return `That request for ${subject} could not be understood`;
    default:
      return `ADG could not read ${subject}`;
  }
}

/**
 * The empty state, worded from the coverage verdict.
 *
 * Note what the wording does *not* do when coverage is unknown or imperfect: it never says
 * "there are none". It says nobody can tell yet.
 */
function emptyState<T>(subject: string, coverage: CollectionStatus | null): ViewState<T> {
  if (coverage === null) {
    return {
      kind: "empty",
      reason: "collection-incomplete",
      headline: `No ${subject} to show`,
      explanation:
        "ADG could not check whether collection has run, so this emptiness cannot be " +
        "interpreted. Open Collectors to see the state of the last runs.",
    };
  }

  switch (coverage.health) {
    case "no_data":
      return {
        kind: "empty",
        reason: "nothing-collected",
        headline: "Nothing has been collected yet",
        explanation:
          `This is empty because no collector has reported, not because there are no ` +
          `${subject}. Run a collector, then return here.`,
      };
    case "failed":
      return {
        kind: "empty",
        reason: "collection-failed",
        headline: `No ${subject} found — but a collector failed`,
        explanation:
          `${coverage.summary} Treat this emptiness as unknown rather than as an answer.`,
      };
    case "incomplete":
      return {
        kind: "empty",
        reason: "collection-incomplete",
        headline: `No ${subject} found — collection is incomplete`,
        explanation: `${coverage.summary} Open Collectors for the detail.`,
      };
    case "healthy":
      // Healthy by the API's verdict, but old by the clock: the emptiness is not yet an answer.
      if (coverage.age !== undefined) {
        return {
          kind: "empty",
          reason: "collection-incomplete",
          headline: `No ${subject} found — collection is old`,
          explanation: `${ageSentence(coverage.age)} This emptiness may be out of date. Open Collectors for the detail.`,
        };
      }
      return {
        kind: "empty",
        reason: "no-matches",
        headline: `No ${subject}`,
        explanation:
          `Collection is current, so ADG holds no ${subject} matching this view. This ` +
          "emptiness is an answer.",
      };
  }
}

/**
 * The banner to show *above data that is present*.
 *
 * A populated table is the more dangerous case, not the less: a list of twelve shares looks
 * complete whether or not a collector failed on a thirteenth.
 */
export function coverageCaveat(coverage: CollectionStatus | null): Caveat | null {
  if (coverage === null) {
    return null;
  }
  switch (coverage.health) {
    case "failed":
      return {
        severity: "warning",
        headline: "Part of the estate is unobserved",
        explanation: `${coverage.summary} What is shown may be only part of the picture.${ageNote(coverage)}`,
      };
    case "incomplete":
      return {
        severity: "warning",
        headline: "Collection is incomplete",
        explanation: `${coverage.summary}${ageNote(coverage)}`,
      };
    case "no_data":
      return {
        severity: "info",
        headline: "Nothing has been collected yet",
        explanation: coverage.summary,
      };
    case "healthy":
      return ageCaveat(coverage);
  }
}

/** The warning for a collection whose scopes last ran long ago, whatever the API's verdict says; null when none did. */
export function ageCaveat(coverage: CollectionStatus | null): Caveat | null {
  return coverage?.age === undefined
    ? null
    : { severity: "warning", headline: "Collection is old", explanation: ageSentence(coverage.age) };
}

/** The caveat for a whole collection-status read: what the API's verdict says, or that it could not be read. Null for no read (a demo). */
export function collectionCaveat(status: ApiResult<CollectionStatus> | null): Caveat | null {
  if (status === null) {
    return null;
  }
  return status.ok ? coverageCaveat(status.data) : unreadCaveat(status);
}

const ageNote = (coverage: CollectionStatus): string => (coverage.age === undefined ? "" : ` ${ageSentence(coverage.age)}`);

const UNREAD: Caveat = {
  severity: "warning",
  headline: "Collection status could not be read",
  explanation:
    "ADG could not check whether collection has run, so what is shown here cannot be taken as complete, and an empty list cannot be interpreted.",
};

/** The warning for a status read that failed; null when it read, when it was not asked for (a demo), or when the account may not read it (the page's own refusal says so). */
export function unreadCaveat(status: ApiResult<CollectionStatus> | null): Caveat | null {
  if (status === null || status.ok) {
    return null;
  }
  return status.failure.kind === "forbidden" || status.failure.kind === "unauthenticated" ? null : UNREAD;
}
