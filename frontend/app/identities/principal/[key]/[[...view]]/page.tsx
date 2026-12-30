import type { JSX } from "react";
import { notFound } from "next/navigation";

import { currentViewer } from "@/lib/auth/current";
import type { ApiResult } from "@/lib/api/client";
import type { CollectionStatus } from "@/lib/contracts";
import {
  PRINCIPAL_VIEW_IDS,
  principalHrefForKey,
  principalViews,
} from "@/lib/identity";
import { collectionCaveat } from "@/lib/state";
import { CoverageCaveat } from "@/components/Banners";
import { EffectiveLayer, FactSection, RawLayer } from "@/components/Layer";
import { ReachList } from "@/components/lists/AccessLists";
import {
  DirectGroupsList,
  DirectMembersList,
  EffectiveGroupsList,
  EffectiveMembersList,
  TrusteeSharesList,
} from "@/components/lists/MembershipLists";

import { collectionStatus, keyFromSegment, principalDetail } from "../data";

/**
 * One relationship view of a principal, beneath the principal's layout.
 *
 * Only this view's query runs. Membership traversal and effective access are bounded but
 * real work, and a page that eagerly loaded every view would spend most of it on views
 * nobody opened. With no view in the path, the principal's first view is shown; finding
 * which one that is reads the principal, which the layout in the same request has already
 * read.
 */
export default async function PrincipalViewPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string; view?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [viewer, route, query] = await Promise.all([currentViewer(), params, searchParams]);
  // The layout above says why there is nothing to show.
  if (viewer.status !== "signed-in") {
    return null;
  }
  const key = keyFromSegment(route.key);
  const token = viewer.session.accessToken;

  let view = route.view?.[0];
  if ((route.view?.length ?? 0) > 1 || (view !== undefined && !PRINCIPAL_VIEW_IDS.includes(view))) {
    notFound();
  }
  if (view === undefined) {
    const detail = await principalDetail(token, key);
    if (!detail.ok) {
      return null;
    }
    view = principalViews(detail.data)[0].id;
  }

  const coverage = await collectionStatus(token);
  const basePath = principalHrefForKey(key, view);

  return (
    <>
      {await panel({
        key,
        view,
        token,
        basePath,
        include: single(query.include),
        coverage,
      })}
    </>
  );
}

/* ------------------------------------------------------------------ the panels */

interface PanelOptions {
  /** The principal's storage key, from the path. */
  key: string;
  view: string;
  token: string;
  /** This view's own path, which paging and filtering stay on. */
  basePath: string;
  include: string | undefined;
  coverage: ApiResult<CollectionStatus>;
}

async function panel(options: PanelOptions): Promise<JSX.Element> {
  switch (options.view) {
    case "members":
      return directMembersPanel(options);
    case "effective-members":
      return effectiveMembersPanel(options);
    case "effective-groups":
      return effectiveGroupsPanel(options);
    case "acl-references":
      return aclReferencesPanel(options);
    case "shares":
      return reachPanel(options, "share");
    case "directories":
      return reachPanel(options, "directory");
    default:
      return directGroupsPanel(options);
  }
}

async function directGroupsPanel(options: PanelOptions): Promise<JSX.Element> {
  return (
    <FactSection title="Groups this identity is directly inside" id="panel-groups">
      <p className="muted">
        Only groups whose own membership list names this identity. Nesting is the next
        section, and the two are different answers.
      </p>
      <DirectGroupsList principalKey={options.key} />
    </FactSection>
  );
}

async function effectiveGroupsPanel(options: PanelOptions): Promise<JSX.Element> {
  return (
    <FactSection title="Every group this identity ends up inside" id="panel-effective-groups">
      <p className="muted">
        Direct memberships and every nesting hop beyond them. This is the set that becomes
        SIDs in this identity&apos;s access token.
      </p>
      <EffectiveGroupsList principalKey={options.key} />
    </FactSection>
  );
}

async function directMembersPanel(options: PanelOptions): Promise<JSX.Element> {
  return (
    <FactSection title="Direct members" id="panel-members">
      <p className="muted">
        The identities this group&apos;s own membership list names. A nested group appears
        here as one row, whatever it contains.
      </p>
      <DirectMembersList groupKey={options.key} />
    </FactSection>
  );
}

async function effectiveMembersPanel(options: PanelOptions): Promise<JSX.Element> {
  return (
    <FactSection title="Everything that ends up inside this group" id="panel-effective-members">
      <p className="muted">
        Every identity reached through nesting, with the shortest chain that puts it there.
        Filtering happens on the server, so the page count is a count of what matched.
      </p>
      <EffectiveMembersList groupKey={options.key} />
    </FactSection>
  );
}

async function aclReferencesPanel(options: PanelOptions): Promise<JSX.Element> {
  return (
    <RawLayer title="Share ACLs that name this identity" id="panel-acl-references" layer="SMB share">
      <TrusteeSharesList principalKey={options.key} />
    </RawLayer>
  );
}

async function reachPanel(
  options: PanelOptions,
  subject: "share" | "directory",
): Promise<JSX.Element> {
  const title = subject === "share" ? "Shares this identity can reach" : "Directories this identity can reach";
  return (
    <EffectiveLayer title={title} id={`panel-${subject}s`}>
      <CoverageCaveat caveat={collectionCaveat(options.coverage)} />
      <ReachList principalKey={options.key} subject={subject} />
    </EffectiveLayer>
  );
}

/** Next.js hands a repeated query parameter over as an array; one value is expected here. */
function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
