import { fetchCollectionStatus } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { CoverageCaveat } from "@/components/Banners";
import { AllSharesList } from "@/components/lists/ResourceLists";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { coverageCaveat } from "@/lib/state";

/**
 * Shares (A-R4): every current share of every server the caller may read, one searchable, sortable list. Global search's
 * "View all shares" opens it with the same term. A share is not the directory it publishes: the two carry separate ACLs.
 */
export default async function SharesPage() {
  const viewer = await currentViewer();
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const coverage = await fetchCollectionStatus(viewer.session.accessToken);

  return (
    <>
      <h1>Shares</h1>
      <p className="muted">
        Every share ADG holds, on every server. Each row opens the share, with its share ACL and who reaches it, or starts an
        access investigation of the directory it publishes. A share ADG has not read is not listed; its absence is not a
        statement about the share.
      </p>

      <CoverageCaveat caveat={coverageCaveat(coverage.ok ? coverage.data : null)} />
      <AllSharesList />
    </>
  );
}
