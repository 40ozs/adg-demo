import type { JSX } from "react";

import { SignedOutNoticeView, type NoticeFacts } from "@/components/SignedOutNoticeView";
import type { Viewer } from "@/lib/auth/current";

/**
 * What a page shows when there is nobody to show it to. A server component: the notice below it is a client component, and
 * only what it renders crosses to the browser (never the session, the API's raw error body, its request id or status).
 */
export function SignedOutNotice({ viewer, noun }: { viewer: Viewer; noun?: string }): JSX.Element {
  const facts: NoticeFacts =
    viewer.status === "unavailable"
      ? { kind: "unavailable", message: viewer.failure.message, detail: viewer.failure.detail ?? null }
      : {
          kind: "signed-out",
          expired: viewer.status === "signed-out" && viewer.reason === "expired",
          detail: viewer.status === "signed-out" ? (viewer.detail ?? null) : null,
        };
  return <SignedOutNoticeView facts={facts} {...(noun === undefined ? {} : { noun })} />;
}
