import type { Metadata } from "next";
import type { JSX } from "react";
import Link from "next/link";

import { redirect } from "next/navigation";

import { fetchAlertQueue, fetchRuntime, fetchWatches } from "@/lib/api/adg";
import { fetchReportingClock } from "@/lib/reporting-clock";
import { currentViewer } from "@/lib/auth/current";
import { deliveryDestinationNotice, queueNotice } from "@/lib/alerts";
import { CollectionNotice } from "@/components/CollectionNotice";
import { AlertsList } from "@/components/lists/AlertsList";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { WatchManager } from "@/components/Watches";
import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("Alerts") };

/**
 * Alerts: what ADG told somebody, what it held back, and whether any of it arrived.
 *
 * The three things above the feed are not decoration. An alert feed's failure mode is that
 * it goes quiet and nobody can tell whether the estate did or the pipeline did, so this page
 * answers that before it shows a single alert:
 *
 * - **The delivery queue.** Depth, staleness and abandonment. An abandoned delivery is an
 *   alert somebody was meant to receive and did not; a stale one usually means nothing is
 *   draining the queue.
 * - **Whether there is anywhere to deliver.** An installation with every destination
 *   disabled has a queue that only grows and no other field would say why.
 * - **The watches.** With none configured, three of the four triggers produce nothing at
 *   all — which is a configuration state and not a quiet estate.
 *
 * Unlike the risk report, the default here is **every status**. A transient alert never
 * resolves — an access control list edit cannot un-happen — so filtering to open alerts by
 * default would be a filter that does nothing for three of the four triggers while looking
 * like it does something.
 */
export default async function AlertsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const [viewer, params] = await Promise.all([currentViewer(), searchParams]);
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const token = viewer.session.accessToken;
  const canManage = viewer.principal.capabilities.includes("alerts:manage");
  // An old `?alert=<key>` link goes to the alert's own page.
  const legacyKey = single(params.alert);
  if (legacyKey !== undefined && legacyKey !== "") {
    redirect(`/risks/alerts/${encodeURIComponent(legacyKey)}`);
  }

  const runtime = fetchRuntime();
  const [queue, watches, clock, mode] = await Promise.all([
    fetchAlertQueue(token),
    fetchWatches(token),
    fetchReportingClock(runtime, new Date()),
    runtime,
  ]);
  // An unreadable mode is not a demo: the delivery-only wording is the safe one.
  const demo = mode.ok && mode.data.runtime_mode === "demo";

  const queueState = queue.ok ? queueNotice(queue.data, !demo) : null;
  const nowhere = queue.ok ? deliveryDestinationNotice(queue.data) : null;

  return (
    <>
      <h1>Alerts</h1>
      <p className="muted">
        <Link href="/risks">Back to findings</Link>
      </p>

      {queueState !== null && (
        <div
          className={`banner ${
            queueState.tone === "error"
              ? "banner-error"
              : queueState.tone === "warning"
                ? "banner-warning"
                : "banner-info"
          }`}
          role="status"
        >
          <h2>{queueState.headline}</h2>
          <p>{queueState.explanation}</p>
          {nowhere !== null && <p>{nowhere}</p>}
        </div>
      )}

      {await CollectionNotice({ token })}

      {watches.ok && (
        <WatchManager
          watches={watches.data.watches}
          kinds={watches.data.kinds}
          defaultCooldownSeconds={watches.data.default_cooldown_seconds}
          canManage={canManage}
        />
      )}

      <AlertsList clock={clock} />
    </>
  );
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
