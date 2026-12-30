"use client";

import { usePathname } from "next/navigation";
import type { JSX } from "react";

import { DemoEntryProvider, useDemoEntry } from "@/components/DemoEntry";

/**
 * "Explore the demo" (B12F T1): one button that signs a visitor in as the deployment's visitor
 * account, which startup holds to viewer level, and the fallback when the automatic entry did not happen.
 *
 * Signing in is a POST, never a GET (owner decision 01 §3): a page load that set a cookie on its own would mint sessions
 * for crawlers, so the browser makes the one POST, `DemoEntryProvider` does it by itself on a public demo, and the API
 * limits sign-ins per client address. This button is what is left when that attempt fails or the visitor signed out.
 *
 * Shown on the demo landing, in the signed-out notice and in the header (not twice on the landing: there the header's is
 * left out). After sign-in the visitor stays on the page they asked for, filters included; anything that is not a plain
 * page inside ADG is the Overview.
 */
export function VisitorEntry({
  account,
  errorClassName = "status-bad",
  header = false,
}: {
  account: string;
  errorClassName?: string;
  /** The header's button: no message of its own (the page body has it) and not shown on the landing. */
  header?: boolean;
}): JSX.Element {
  const provided = useDemoEntry();
  // Rendered alone (no shell around it): its own entry, with no automatic attempt.
  if (provided === null) {
    return (
      <DemoEntryProvider account={account} auto={false} signedIn={false}>
        <Button errorClassName={errorClassName} header={header} />
      </DemoEntryProvider>
    );
  }
  return <Button errorClassName={errorClassName} header={header} />;
}

function Button({ errorClassName, header }: { errorClassName: string; header: boolean }): JSX.Element | null {
  const entry = useDemoEntry();
  const pathname = usePathname();
  if (entry === null) return null;
  if (header && (entry.phase === "opening" || pathname === "/")) return null;
  if (entry.phase === "opening") return <p role="status">Opening the demo…</p>;
  return (
    <>
      {!header && entry.message !== null && (
        <>
          <p className={errorClassName} role="alert">
            {entry.message}
          </p>
          {entry.detail !== null && <p className="muted">{entry.detail}</p>}
        </>
      )}
      <button type="button" className="button" disabled={entry.busy} onClick={() => void entry.enter()}>
        {entry.busy ? "Opening the demo…" : "Explore the demo"}
      </button>
    </>
  );
}
