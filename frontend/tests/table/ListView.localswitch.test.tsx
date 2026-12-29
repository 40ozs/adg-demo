// PORT: copied from CSW frontend/src/components/table/ListView.localswitch.test.tsx @ 0663c96 (sha256 1698bc5af5dc2dd400fb0fba8c97005678a25c5d136938aae42ca0cfbf5823a5).
// PORT: differs only by the seams declared in tests/parity/seams.ts; tests/parity/port.test.ts enforces it.
// @vitest-environment jsdom
/**
 * Regression (review R-1): switching between two filter options that are both decided locally (no `api` params) — e.g.
 * Expiration "within 7 days" -> "within 30 days" — must re-filter.
 */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ListView } from "@/components/table/ListView";

type Item = { id: string; days: number };
type Page = { items: Item[]; total: number | null; next_cursor: string | null };
const ITEMS: Item[] = Array.from({ length: 40 }, (_, i) => ({ id: `i${String(i)}`, days: i }));

describe("a browser-side filter switched to another browser-side choice (review R-1)", () => {
  it("re-filters when one local option replaces another", async () => {
    window.history.replaceState(null, "", "/x#w=w7");
    const fetch = vi.fn((_q: unknown, cursor: string | null, limit: number) => {
      const at = Number(cursor ?? 0);
      const next = at + limit < ITEMS.length ? String(at + limit) : null;
      return Promise.resolve<Page>({ items: ITEMS.slice(at, at + limit), total: ITEMS.length, next_cursor: next });
    });
    render(
      <ListView<Item, Page>
        what="items"
        noun="item"
        fetch={fetch}
        urlPrefix=""
        idOf={(x) => x.id}
        filters={[
          {
            id: "w",
            label: "Window",
            options: [
              { value: "w7", label: "Within 7", local: (x) => x.days <= 7 },
              { value: "w30", label: "Within 30", local: (x) => x.days <= 30 },
            ],
          },
        ]}
        render={(items) => <ul>{items.map((x) => <li key={x.id}>{x.id}</li>)}</ul>}
        renderLoading={() => <p>Loading</p>}
        renderError={(e) => <p role="alert">{String(e)}</p>}
      />,
    );
    await waitFor(() => {
      expect(document.querySelector(".count")?.textContent).toMatch(/^8 items/);
    });
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Window" }), "w30");
    expect(window.location.hash).toBe("#w=w30");
    // Expected: 31 items. If the view is stale it still says 8 under a "Within 30" chip.
    await waitFor(() => {
      expect(document.querySelector(".count")?.textContent).toMatch(/^31 items/);
    }, { timeout: 1500 });
  });
});
