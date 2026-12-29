import type { Metadata } from "next";
import type { JSX } from "react";

import { fetchFinding, fetchRuntime } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { fetchReportingClock } from "@/lib/reporting-clock";
import { StateMessage } from "@/components/Banners";
import { CrumbLeaf } from "@/components/Breadcrumbs";
import { FindingDetail } from "@/components/Risks";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { documentTitle } from "@/lib/nav";
import { classify } from "@/lib/state";

export const metadata: Metadata = { title: documentTitle("Finding") };

/**
 * One finding (D-ADG-15): its evidence, how sure the rule is, and what to do. Its own address, so it can be linked
 * and pasted into a ticket; the breadcrumb leads back to the findings list as it was left (filters, search, sort,
 * page, columns and scroll position).
 */
export default async function FindingPage({
  params,
}: {
  params: Promise<{ key: string }>;
}): Promise<JSX.Element> {
  const [viewer, { key }] = await Promise.all([currentViewer(), params]);
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }
  const [result, clock] = await Promise.all([
    fetchFinding(viewer.session.accessToken, key),
    fetchReportingClock(fetchRuntime(), new Date()),
  ]);
  const state = classify(result, { isEmpty: () => false, subject: "this finding", object: key });
  if (state.kind !== "ready") {
    return (
      <>
        <h1>Finding</h1>
        <StateMessage state={state} />
      </>
    );
  }
  return (
    <>
      <CrumbLeaf label={state.data.finding.title} />
      <FindingDetail detail={state.data} clock={clock} />
    </>
  );
}
