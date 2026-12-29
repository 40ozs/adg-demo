import { fetchCollectionStatus } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { CoverageCaveat } from "@/components/Banners";
import { DirectoriesList } from "@/components/lists/ResourceLists";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { coverageCaveat } from "@/lib/state";

/**
 * Directories (A-4): every current NTFS directory the caller may read, one searchable, sortable list. Global search's
 * "View all" for directories opens it with the same term. A directory is not a share: the two carry separate ACLs.
 */
export default async function DirectoriesPage() {
  const viewer = await currentViewer();
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const coverage = await fetchCollectionStatus(viewer.session.accessToken);

  return (
    <>
      <h1>Directories</h1>
      <p className="muted">
        Every directory ADG holds an NTFS descriptor for. Each row opens the directory, with its ACL and who reaches it, or
        starts an access investigation of it. A directory ADG has not read is not listed; its absence is not a statement
        about the directory.
      </p>

      <CoverageCaveat caveat={coverageCaveat(coverage.ok ? coverage.data : null)} />
      <DirectoriesList />
    </>
  );
}
