// @vitest-environment jsdom
/**
 * R-FULL probe (reviewer, not a lane test). An engine sort accepted under a narrowing; the reader removes the
 * narrowing; the server refuses the same sort (candidate_limit). Owner §2: refuse honestly, keep the previous order,
 * explain, offer narrowing. Does the list show the "Sort not applied" refusal, or a read error?
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

import { ReachList } from "@/components/lists/AccessLists";
import { principal, rights } from "./factories";
import { envelope, mockApi, pageOf } from "./list-support";

vi.mock("next/link", () => ({
  default: ({ children, href, prefetch: _p, ...rest }: { children: React.ReactNode; href: string; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const reach = (name: string) => ({
  resource: { key: `\\\\fs01\\${name}`, path: `\\\\FS01\\${name}`, share_key: null, observed: true, owner_sid: null, dacl_present: true, dacl_protected: false, is_acl_boundary: true },
  share: null,
  access: true,
  outcome: "granted",
  rights: rights(),
  certainty: "certain",
  limiting_layer: "ntfs",
  conditions: [],
});
const TOKEN = { subject: principal(), assumption: "authenticated_user", access_path: "remote_smb", membership_complete: true, entries: [] };
const KEY = "S-1-5-21-1-2-3-1104";
const body = (names: string[]) => ({ subject: principal(), access_path: "remote_smb", token: TOKEN, ...pageOf(names.map(reach)) });

beforeEach(() => {
  window.history.replaceState(null, "", "/identities/principal#narrow.server=fs01&sort=access");
});

it("removing the narrowing under an engine sort the server then refuses shows the refusal, not a read error", async () => {
  mockApi((call) =>
    call.params.get("sort") === "access" && call.params.get("server") === null
      ? envelope("sort_not_available", 422, [{ field: "sort", issue: "candidate_limit", limit: "cap", cap: 5000, candidates: 9000, narrowing: ["server= (one file server)"] }])
      : body(["alpha"]),
  );
  const user = userEvent.setup();
  render(<ReachList principalKey={KEY} subject="directory" />);
  await screen.findAllByRole("row");
  await user.click(screen.getByRole("button", { name: "Remove narrowing Server" }));
  await waitFor(() => expect(screen.queryByText(/Sort not applied|could not be read/)).not.toBeNull());
  expect(screen.queryByText(/could not be read/)).toBeNull();
  expect(screen.getByText(/Sort not applied/)).toBeInTheDocument();
});
