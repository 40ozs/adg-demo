// @vitest-environment jsdom
/** SEC-ADG N-2: the client notice receives only the fields it renders, never the viewer, the session or the API's raw error body. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const seen: unknown[] = [];
vi.mock("@/components/SignedOutNoticeView", () => ({
  SignedOutNoticeView: (props: unknown) => {
    seen.push(props);
    return <p>notice</p>;
  },
}));

import { SignedOutNotice } from "@/components/SignedOutNotice";

describe("SignedOutNotice passes the browser only what it shows", () => {
  it("an unavailable API: message and detail, not the envelope, code, request id or status", () => {
    seen.length = 0;
    const viewer = {
      status: "unavailable",
      failure: { kind: "server_error", status: 500, code: "internal", requestId: "r-secret", message: "The API failed.", detail: "Try later.", envelope: { error: { trace: "SECRET-TRACE" } } },
    } as never;
    render(<SignedOutNotice viewer={viewer} />);
    expect(screen.getByText("notice")).toBeInTheDocument();
    expect(seen[0]).toEqual({ facts: { kind: "unavailable", message: "The API failed.", detail: "Try later." } });
    expect(JSON.stringify(seen)).not.toMatch(/SECRET|r-secret|internal|500/);
  });

  it("signed out: whether the session expired, and the detail; nothing else", () => {
    seen.length = 0;
    render(<SignedOutNotice viewer={{ status: "signed-out", reason: "expired", detail: "Signed out elsewhere." } as never} noun="findings" />);
    expect(seen[0]).toEqual({ facts: { kind: "signed-out", expired: true, detail: "Signed out elsewhere." }, noun: "findings" });
    seen.length = 0;
    render(<SignedOutNotice viewer={{ status: "signed-out", reason: "no-session" } as never} />);
    expect(seen[0]).toEqual({ facts: { kind: "signed-out", expired: false, detail: null } });
  });
});
