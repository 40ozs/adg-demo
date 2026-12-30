import type { JSX } from "react";

import { currentViewer } from "@/lib/auth/current";
import type { DirectoryKind } from "@/lib/contracts";
import { CollectionNotice } from "@/components/CollectionNotice";
import { PrincipalsList } from "@/components/lists/PrincipalsList";
import { SignedOutNotice } from "@/components/SignedOutNotice";

/**
 * The users or the groups directory.
 *
 * The server renders the frame and decides who may read it; the list is a client component over the GET-only proxy
 * (`components/lists/PrincipalsList`). The API pages by key and searches for a substring of a SID (`S-1-5-21-…`) or of a
 * display, account or UPN name (2 to 256 characters), and sorts every column over the whole directory. Old `?q=`, `?exclude_local=1` and `?p=`
 * links are translated into the address fragment on first load.
 */
export function PrincipalDirectory({ kind }: { kind: DirectoryKind }): Promise<JSX.Element> {
  return render(kind);
}

async function render(kind: DirectoryKind): Promise<JSX.Element> {
  const viewer = await currentViewer();
  if (viewer.status !== "signed-in") {
    return <SignedOutNotice viewer={viewer} />;
  }
  return (
    <>
      <h1>{kind === "users" ? "Users" : "Groups"}</h1>
      <p className="muted">
        Matches any part of a display, account or UPN name, or of a SID, case-insensitively; type at least 2 characters.{" "}
        <code className="nowrap">DOMAIN\name</code> also matches on the part after the backslash (the account name).
      </p>
      {kind === "groups" && (
        <p className="muted">
          Local groups exist on one computer, such as BUILTIN\Administrators on a file server. Domain Local groups are
          Active Directory groups and stay when local groups are excluded.
        </p>
      )}
      {await CollectionNotice({ token: viewer.session.accessToken })}
      <PrincipalsList kind={kind} />
    </>
  );
}
