// @vitest-environment jsdom
/**
 * A-7: refusal wording against the owner's eight categories. A computational or truncation refusal never reads as "no
 * access" or "denied"; two categories are not merged into one sentence; a supported next action is named; a refusal
 * discloses nothing about an object the account may not see. Wording and presentation only: no answer changes.
 */
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { EnumerationNotice, TokenSummary } from "@/components/EffectiveAccess";
import { ListError, sortRefusalText } from "@/components/lists/AdgList";
import { ApiRequestError } from "@/lib/api/browser";
import { classify, TIMEOUT_EXPLANATION } from "@/lib/state";
import { principal } from "./factories";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a>,
}));

const refusal = (details: Record<string, unknown>) => new ApiRequestError(422, "sort_not_available", "refused", [{ field: "sort", ...details }], "req");
const NOT_ACCESS = /It says nothing about who has access, and it is not a finding of no access/;

describe("a refused sort over an evaluation (dataset limit and computational limit are two sentences)", () => {
  it("over the candidate cap: a dataset limit, with the count, and not an access answer", () => {
    const text = sortRefusalText(refusal({ issue: "candidate_limit", limit: "cap", cap: 5000, candidates: 7200, narrowing: ["server= (one file server)"] }));
    expect(text).toContain("more candidates than the limit allows (limit 5,000, 7,200 found)");
    expect(text).not.toMatch(/ran out of time/);
    expect(text).toMatch(NOT_ACCESS);
    expect(text).toContain("The previous order and page are kept.");
  });

  it("over the time budget: a computational limit that does not claim the cap was passed", () => {
    const text = sortRefusalText(refusal({ issue: "candidate_limit", limit: "time_budget", cap: 5000, candidates: 4200, budget_seconds: 8, narrowing: ["server= (one file server)"] }));
    expect(text).toContain("ran out of time (4,200 candidates, 8 seconds)");
    expect(text).not.toMatch(/more candidates than the limit allows/);
    expect(text).not.toMatch(/limit 5,000/);
    expect(text).toMatch(NOT_ACCESS);
  });

  it("a cut-off walk: truncated evaluation, not an access answer", () => {
    expect(sortRefusalText(refusal({ issue: "truncated" }))).toMatch(/cut off at its limit/);
    expect(sortRefusalText(refusal({ issue: "truncated" }))).toMatch(NOT_ACCESS);
  });

  it("a column the list does not offer: unsupported, and no access claim at all", () => {
    const text = sortRefusalText(refusal({ issue: "not_offered" }));
    expect(text).toMatch(/cannot be ordered by that column yet/);
    expect(text).not.toMatch(/access/i);
  });
});

describe("a list that could not be read", () => {
  const show = (error: unknown) => render(<ListError error={error} what="directories" />);

  it("401 says the session ended and nothing was lost", () => {
    show(new ApiRequestError(401, "unauthenticated", "Authentication is required.", [], null));
    expect(screen.getByText("Your session has ended")).toBeInTheDocument();
    expect(screen.getByText("Sign in again to continue. Nothing was lost.")).toBeInTheDocument();
  });

  it("403 is a refusal of the account, names the next action, and says nothing about whether any exist", () => {
    show(new ApiRequestError(403, "forbidden", "This account lacks the 'resources:read' capability.", [], null));
    expect(screen.getByText("Your account cannot see these directories")).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Ask an administrator for the access it names.");
    expect(alert).toHaveTextContent("This says nothing about whether any directories exist.");
  });

  it("a 503 query_timeout is a limit on the work, not 'a change it asked for', and not an answer", () => {
    show(new ApiRequestError(503, "query_timeout", "The request took too long and was stopped. A change it asked for may or may not have been made: read it again before retrying.", [], "r1"));
    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("ADG did not answer in time")).toBeInTheDocument();
    expect(alert).toHaveTextContent(TIMEOUT_EXPLANATION);
    expect(alert).not.toHaveTextContent("A change it asked for");
    expect(alert).toHaveTextContent("it does not mean there is no access, and it does not mean there is nothing here");
    expect(alert).toHaveTextContent("Try again, or ask a narrower question");
  });

  it("a 422 says the search, filter or sort was not accepted and what to do", () => {
    show(new ApiRequestError(422, "validation_failed", "The request is not valid; detail says what to correct.", [], null));
    expect(screen.getByRole("alert")).toHaveTextContent("Remove the last change you made, or clear the search and filters.");
    expect(screen.getByRole("alert")).not.toHaveTextContent("detail says what to correct");
  });

  it("a request that never arrived says it is not a count of zero", () => {
    show(new TypeError("fetch failed"));
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing here is a count of zero.");
  });
});

describe("a page-level failure (classify)", () => {
  it("403 asks for the named access and does not say the thing exists or is absent", () => {
    const state = classify({ ok: false, failure: { kind: "forbidden", status: 403, message: "This account lacks the 'risks:read' capability." } }, { isEmpty: () => false, subject: "findings" });
    expect(state).toMatchObject({ kind: "forbidden", headline: "Your account cannot see findings" });
    expect(state.kind === "forbidden" && state.explanation).toContain("Ask an administrator for the access it names. This says nothing about whether what you asked for exists.");
  });

  it("a missing record is named, with the key that was asked for", () => {
    const state = classify({ ok: false, failure: { kind: "not_found", status: 404, message: "No such finding." } }, { isEmpty: () => false, subject: "this finding", object: "abc123" });
    expect(state).toMatchObject({ kind: "error", headline: "Not found: this finding" });
    expect(state.kind === "error" && state.explanation).toContain("ADG holds no record for abc123.");
  });

  it("a request that could not be understood names what it was for and what was asked", () => {
    const state = classify({ ok: false, failure: { kind: "invalid_request", status: 422, message: "Unprocessable.", detail: "String should have at least 64 characters" } }, { isEmpty: () => false, subject: "this finding", object: "deadbeef" });
    expect(state).toMatchObject({ kind: "error", headline: "That request for this finding could not be understood" });
    expect(state.kind === "error" && state.explanation).toBe("Nothing was looked up for deadbeef. String should have at least 64 characters");
  });

  it("any other failure says what could not be read", () => {
    const state = classify({ ok: false, failure: { kind: "server_error", status: 500, message: "Boom." } }, { isEmpty: () => false, subject: "this share" });
    expect(state).toMatchObject({ kind: "error", headline: "ADG could not read this share" });
  });

  it.each([
    ["the API's query deadline", { kind: "timeout", status: 503, code: "query_timeout", message: "The ADG API stopped this request because it took too long.", detail: "A change it asked for may or may not have been made" }],
    ["this page's own wait", { kind: "timeout", status: null, message: "The ADG API did not answer within 10 seconds.", detail: "The operation was aborted due to timeout" }],
  ] as const)("a timeout from %s is a computational limit with a next action, not an outage or an answer", (_name, failure) => {
    const state = classify({ ok: false, failure }, { isEmpty: () => false, subject: "findings" });
    expect(state).toMatchObject({ kind: "error", headline: "ADG did not answer in time", explanation: TIMEOUT_EXPLANATION });
  });
});

describe("a truncated or incomplete evaluation names what it is not, and what to do", () => {
  it("the trustee cut-off is a limit on the evaluation, and points at the NTFS ACL", () => {
    render(<EnumerationNotice enumeration={{ complete: false, trustees_truncated: true, unenumerable_trustees: [] }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("a limit on the evaluation, not a finding that those trustees lack access: read the directory's NTFS ACL");
  });

  it("an unenumerable trustee is 'may hold rights', never 'holds none'", () => {
    render(<EnumerationNotice enumeration={{ complete: false, trustees_truncated: false, unenumerable_trustees: [principal({ display_name: "Everyone", sid: "S-1-1-0" })] }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("identities may hold rights here that are not in the list below; their absence is not a finding of no access");
  });

  it("a token cut off at the traversal limit is a bound, and says where to look", () => {
    render(<TokenSummary token={{ entries: [], access_path: "remote_smb", assumption: "authenticated_user", membership_complete: false } as never} />);
    expect(screen.getByRole("alert")).toHaveTextContent("A narrower answer here is a bound, not a finding of no access: open the identity's effective groups");
  });
});

describe("R1: technical identifiers in banners", () => {
  it("a missing record's id is shown once, in the fixed-width font", async () => {
    const { StateMessage } = await import("@/components/Banners");
    const id = "0".repeat(64);
    const state = classify({ ok: false, failure: { kind: "not_found", status: 404, message: "Not found.", detail: `No finding ${id}.` } }, { isEmpty: () => false, subject: "this finding", object: id });
    render(<StateMessage state={state} />);
    const banner = screen.getByRole("alert");
    expect(banner.textContent?.split(id).length).toBe(2); // exactly one occurrence
    expect(banner.querySelector("code")).toHaveTextContent(id);
    expect(banner).toHaveTextContent(`ADG holds no record for ${id}.`);
  });

  it("an API sentence that says more than the id is kept", () => {
    const state = classify({ ok: false, failure: { kind: "not_found", status: 404, message: "Gone.", detail: "It was removed." } }, { isEmpty: () => false, subject: "this finding", object: "abc" });
    expect(state.kind === "error" && state.explanation).toBe("ADG holds no record for abc. It was removed.");
  });

  it("a refusal's request id is set in the fixed-width font", () => {
    render(<ListError error={new ApiRequestError(403, "forbidden", "The caller is not permitted to do this.", [], "09b82cf3dc5842c9a6ead011e33de449")} what="campaigns" />);
    expect(screen.getByText("09b82cf3dc5842c9a6ead011e33de449").tagName).toBe("CODE");
  });
});
