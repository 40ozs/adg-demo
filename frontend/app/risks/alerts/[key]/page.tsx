import type { Metadata } from "next";
import type { JSX } from "react";

import { fetchAlert, fetchRuntime } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { StateMessage } from "@/components/Banners";
import { CrumbLeaf } from "@/components/Breadcrumbs";
import { AlertDetail } from "@/components/AlertDetail";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { documentTitle } from "@/lib/nav";
import { fetchReportingClock } from "@/lib/reporting-clock";
import { classify } from "@/lib/state";

export const metadata: Metadata = { title: documentTitle("Alert") };

/** One alert, at its own address; the breadcrumb returns to the alerts list as it was left. */
export default async function AlertPage({ params }: { params: Promise<{ key: string }> }): Promise<JSX.Element> {
  const [viewer, { key }] = await Promise.all([currentViewer(), params]);
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }
  const [result, clock] = await Promise.all([
    fetchAlert(viewer.session.accessToken, key),
    fetchReportingClock(fetchRuntime(), new Date()),
  ]);
  const state = classify(result, { isEmpty: () => false, subject: "this alert", object: key });
  if (state.kind !== "ready") {
    return (
      <>
        <h1>Alert</h1>
        <StateMessage state={state} />
      </>
    );
  }
  return (
    <>
      <CrumbLeaf label={state.data.alert.summary} />
      <AlertDetail detail={state.data} clock={clock} />
    </>
  );
}
