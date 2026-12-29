"use client";

import type { JSX, ReactNode } from "react";

import { usePendingNav } from "@/components/PendingNav";
import { trailFor } from "@/lib/breadcrumbs";

export { announceNavigation, NAVIGATING } from "@/components/PendingNav";

/**
 * The page body while the next page loads. Moving to another page shows the new page's title at once and a loading
 * indicator only: none of the previous page's rows, counts or description (the previous body is hidden, not dimmed).
 * A change inside the same list (sort, filter, paging) keeps the rows, dimmed (`aria-busy`), with a "Loading …" line.
 * What is pending lives in `PendingNav`, which the trail and the sidebar read too.
 */
export function pageLabel(path: string): string {
  if (path === "/") return "Overview";
  const trail = trailFor(path);
  return trail?.[trail.length - 1]?.label ?? "the page";
}

export function PageFrame({ children }: { children: ReactNode }): JSX.Element {
  const pending = usePendingNav();
  const pageChange = pending?.page === true;
  const label = pending === null ? "" : pageLabel(pending.to);
  return (
    <>
      {pageChange && label !== "the page" ? <h1 className="loading-title">{label}</h1> : null}
      <p className="loading-status" role="status" aria-live="polite" data-spinner={pageChange ? "" : undefined}>
        {pending === null ? "" : pageChange ? `Loading ${label.toLowerCase()}…` : `Loading ${label}…`}
      </p>
      <div className="page-frame" aria-busy={pending !== null} hidden={pageChange} data-page-change={pageChange ? "true" : undefined}>
        {children}
      </div>
    </>
  );
}
