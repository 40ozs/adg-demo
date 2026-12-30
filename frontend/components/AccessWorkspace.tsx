import type { JSX } from "react";

import { fetchCollectionCoverage, fetchCollectionStatus, fetchRuntime } from "@/lib/api/adg";
import { fetchAccessExplanation } from "@/lib/api/explain";
import { accessHref, ACCESS_VIEWS, parseView, type AccessQuestion, type AccessView } from "@/lib/access-view";
import { currentViewer } from "@/lib/auth/current";
import { classify, collectionCaveat } from "@/lib/state";
import { CoverageCaveat, StateMessage } from "@/components/Banners";
import { CollectionNotice } from "@/components/CollectionNotice";
import { AccessComposer } from "@/components/AccessComposer";
import { AnswerCoveragePanel } from "@/components/Coverage";
import { CautionPanel, ExplanationHeader, LayerPanel, RemovalPanel, VerdictPanel } from "@/components/Explanation";
import { ExplanationExplorer } from "@/components/ExplanationExplorer";
import { ExplanationExport } from "@/components/ExplanationExport";
import { GlobalSearch } from "@/components/GlobalSearch";
import {
  InvestigationQuestion,
  InvestigationUnavailable,
  NextStepsPanel,
  ObservedAccessPanel,
  OpenQuestionsPanel,
  RoutesPanel,
  SummaryPanel,
} from "@/components/Investigation";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { Tabs } from "@/components/Tabs";

type Params = Record<string, string | string[] | undefined>;

/** A repeated query parameter is a caller error, not a list. Take the first. */
const single = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/**
 * The Access composer and its one result (owner section 15).
 *
 * One question (who, what, how) is asked of the one `GET /api/v1/access/explain` endpoint, and the three views are three
 * readings of that single response: the Answer (verdict, certainty, evidence), the Paths (routes, both ACLs, what a
 * removal would do) and the Investigation (what was evaluated, what could not be confirmed, what to do next). Every
 * verdict, route and step arrives computed from the API; nothing here intersects a mask, expands a group or decides what
 * a Deny is worth. Only the data the selected view needs is fetched.
 *
 * `/access`, `/access/explain` and `/access/investigate` render this; the last two only choose the view a bookmarked
 * link opens on. The question and the view are in the address, so returning to the composer restores both.
 */
export async function AccessWorkspace({
  searchParams,
  defaultView,
}: {
  searchParams: Promise<Params>;
  defaultView: AccessView;
}): Promise<JSX.Element> {
  const [viewer, params] = await Promise.all([currentViewer(), searchParams]);
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const question: AccessQuestion = {
    principal: single(params.principal)?.trim() ?? "",
    resource: single(params.resource)?.trim() ?? "",
    host: single(params.host)?.trim() ?? "",
    accessPath: single(params.access_path)?.trim() || "remote_smb",
  };
  const view = parseView(single(params.view), defaultView);
  const composer = (
    <AccessComposer
      principal={question.principal}
      resource={question.resource}
      host={question.host}
      accessPath={question.accessPath}
      view={view}
    />
  );

  if (question.principal === "" || question.resource === "") {
    return (
      <>
        <h1>Access</h1>
        <p className="muted">
          See who can reach a resource, what an identity can reach, and the access paths that explain why. An answer is
          always about one identity and one directory. Name both.
        </p>
        {await CollectionNotice({ token: viewer.session.accessToken })}
        <div className="card">{composer}</div>
        {question.principal === "" && question.resource === "" && (
          <>
            <div className="card">
              <h2>Start from an identity or a path</h2>
              <GlobalSearch />
            </div>
            <div className="card">
              <h2>How ADG answers</h2>
              <p>
                An effective-access answer is an access check: the share ACL and the NTFS ACL are evaluated against a
                token built from the identity&apos;s memberships, in that order, and the narrower of the two wins. The
                answer carries its certainty — a directory whose descriptor no run has read is reported as unknown, never
                as &ldquo;nobody has access&rdquo;.
              </p>
              <p className="muted">
                This page never computes any of that. The engine lives in the backend (<code>app/access_engine/</code>)
                and is checked against the Windows <code>AuthzAccessCheck</code> API; a browser-side copy could only ever
                disagree with it.
              </p>
            </div>
          </>
        )}
      </>
    );
  }

  const token = viewer.session.accessToken;
  const [coverage, result, answerCoverage, runtime] = await Promise.all([
    fetchCollectionStatus(token),
    fetchAccessExplanation(token, {
      principal: question.principal,
      resource: question.resource,
      host: question.host === "" ? undefined : question.host,
      access_path: question.accessPath,
    }),
    // The scopes this answer reads, and whether an incomplete one could change it: context beside the answer. A failure
    // here leaves the answer as it was.
    view === "paths" ? null : fetchCollectionCoverage(token, { resource: question.resource }),
    view === "investigation" ? fetchRuntime() : null,
  ]);
  const coverageData = coverage.ok ? coverage.data : null;

  // An explanation is never an empty list: it is an answer, and "no access" is one of the answers rather than an
  // absence of them. The empty states this classifier exists for are attributed on the answer itself, by the verdict.
  const state = classify(result, {
    isEmpty: () => false,
    coverage: coverageData,
    subject: view === "investigation" ? "this access investigation" : "this access explanation",
  });

  if (state.kind !== "ready") {
    return (
      <>
        <h1>{view === "investigation" ? "Access investigation" : "Access explanation"}</h1>
        <p className="muted">
          <code>{question.principal}</code> against <code>{question.resource}</code>
        </p>
        <StateMessage state={state} />
        <div className="card">
          <h2>Ask about a different pair</h2>
          {composer}
        </div>
      </>
    );
  }

  const explanation = state.data;
  const tabs = (
    <Tabs
      label="Views of this access answer"
      current={view}
      tabs={ACCESS_VIEWS.map((item) => ({ id: item.id, label: item.label, hint: item.hint, href: accessHref(question, item.id) }))}
    />
  );
  const evidence = answerCoverage?.ok === true && (
    <AnswerCoveragePanel coverage={answerCoverage.data} numbered={view === "investigation"} />
  );
  const investigation = explanation.investigation ?? null;

  return (
    <>
      {view === "investigation" ? (
        <InvestigationQuestion explanation={explanation} synthetic={runtime?.ok === true && runtime.data.data_source === "synthetic"} />
      ) : (
        <ExplanationHeader explanation={explanation} />
      )}
      {tabs}

      <CoverageCaveat caveat={collectionCaveat(coverage)} />

      {view === "answer" && (
        <>
          <VerdictPanel explanation={explanation} />
          <CautionPanel explanation={explanation} />
          {evidence}
          <ExplanationExport explanation={explanation} />
        </>
      )}

      {view === "paths" && (
        <>
          <CautionPanel explanation={explanation} />
          <ExplanationExplorer explanation={explanation} />
          <LayerPanel title="The share ACL" explanation={explanation} layer="share" />
          <LayerPanel title="The NTFS ACL" explanation={explanation} layer="ntfs" />
          <RemovalPanel explanation={explanation} />
        </>
      )}

      {view === "investigation" && (
        <>
          {investigation === null ? (
            <InvestigationUnavailable explanation={explanation} />
          ) : (
            <>
              <ObservedAccessPanel explanation={explanation} investigation={investigation} />
              <RoutesPanel explanation={explanation} investigation={investigation} />
              <OpenQuestionsPanel investigation={investigation} />
              <SummaryPanel explanation={explanation} investigation={investigation} />
              <NextStepsPanel explanation={explanation} investigation={investigation} />
            </>
          )}
          {evidence}
          <details className="card">
            <summary>Every caveat on this answer, as the full explanation lists them</summary>
            <CautionPanel explanation={explanation} />
          </details>
        </>
      )}

      <details className="card">
        <summary>Ask about a different pair</summary>
        {composer}
      </details>
    </>
  );
}
