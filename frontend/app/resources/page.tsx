import Link from "next/link";

import { fetchCollectionStatus } from "@/lib/api/adg";
import { currentViewer } from "@/lib/auth/current";
import { CoverageCaveat } from "@/components/Banners";
import { ServersList } from "@/components/lists/ResourceLists";
import { SignedOutNotice } from "@/components/SignedOutNotice";
import { coverageCaveat } from "@/lib/state";

/**
 * Resources.
 *
 * Servers first, because a share's identity is scoped to one, and because a server ADG has
 * never heard from is the clearest possible statement of a gap in coverage.
 *
 * The coverage caveat sits above the table rather than only inside the empty state. A
 * populated table is the more dangerous case: twelve servers look complete whether or not a
 * collector failed on a thirteenth.
 */
export default async function ResourcesPage() {
  const viewer = await currentViewer();
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }

  const coverage = await fetchCollectionStatus(viewer.session.accessToken);

  return (
    <>
      <h1>Resources</h1>
      <p className="muted">
        Servers ADG has observed, and the shares they publish. A share is a publication of a
        directory, not the directory — the two carry separate permissions and ADG keeps them
        separate. <Link href="/resources/shares">Shares</Link> and <Link href="/resources/directories">Directories</Link> list
        every share and every directory in one searchable table each.
      </p>

      <CoverageCaveat caveat={coverageCaveat(coverage.ok ? coverage.data : null)} />
      <ServersList />
    </>
  );
}
