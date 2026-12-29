import "@testing-library/jest-dom/vitest";

import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// Component tests share one jsdom per file; without this, a query in the second test
// matches elements the first one left behind and the failure looks like a duplicate render.
afterEach(() => {
  cleanup();
  // The copied table modules keep list state in the URL fragment and column choices in localStorage: each
  // test starts from a clean page. Node-environment files have no window.
  if (typeof window !== "undefined") {
    window.history.replaceState(null, "", "/");
    // eslint-disable-next-line no-restricted-properties -- test isolation: clears column choices between tests
    window.localStorage.clear();
  }
});
