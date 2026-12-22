"use client";

import type { JSX } from "react";

import { ToastProvider, useToast } from "enterprise-ui";

/**
 * Copies one value to the clipboard and confirms with a toast.
 *
 * This is the one new, small capability this lane adds: the status page had no way to copy
 * its diagnostic URLs for pasting into a ticket. It exercises enterprise-ui's toast context —
 * the hook/context 0.2.0 component ADG had no existing equivalent of (unlike the clipboard
 * copies in `ExplanationExport`/`SimulationExport`, which already have their own tested,
 * persistent inline fallback message and are deliberately left alone; see
 * P17-PASS2-REVENDOR.md). Self-contained — wraps its own `ToastProvider` so a server page can
 * use it without the whole shell needing a toast region.
 */
function CopyButtonInner({ label, value }: { label: string; value: string }): JSX.Element {
  const { notify } = useToast();

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      notify({ tone: "success", message: `Copied ${label}.`, durationMs: 3000 });
    } catch {
      notify({ tone: "warning", message: "This browser would not give the page clipboard access." });
    }
  };

  return (
    <button type="button" className="button" onClick={() => void copy()}>
      Copy
    </button>
  );
}

export function CopyButton(props: { label: string; value: string }): JSX.Element {
  return (
    <ToastProvider>
      <CopyButtonInner {...props} />
    </ToastProvider>
  );
}
