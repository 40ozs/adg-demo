import type { JSX } from "react";

import { ACCESS_PATH, type AccessView } from "@/lib/access-view";
import { Typeahead } from "@/components/Typeahead";
import styles from "@/components/explanation.module.css";

/**
 * Asking the question: the Access composer's one form.
 *
 * Who (an identity), what (a directory or share) and how (over the network or on the console), with the host-scoping
 * field behind an Advanced disclosure. A plain `GET` form and no JavaScript: it submits on Enter, the answer is
 * addressable by URL afterwards, and the selected view travels with it. Both required fields are required because the
 * API requires both; an access route that answers about everybody when a parameter is omitted is the Cartesian
 * product of the estate wearing a query string, and this form must not look like one.
 */
export function AccessComposer({
  principal = "",
  resource = "",
  host = "",
  accessPath = "remote_smb",
  view = "answer",
}: {
  principal?: string;
  resource?: string;
  host?: string;
  accessPath?: string;
  view?: AccessView;
}): JSX.Element {
  return (
    <form className={styles.launcher} method="get" action={ACCESS_PATH}>
      <input type="hidden" name="view" value={view} />

      <fieldset className={styles.launcherField}>
        <legend>Who</legend>
        <label htmlFor="access-principal">Identity</label>
        <Typeahead
          id="access-principal"
          name="principal"
          source="identity"
          required
          defaultValue={principal}
          placeholder="Name or SID"
          describedBy="access-principal-help"
        />
        <span className="muted" id="access-principal-help">
          Type the start of a name or SID to pick an identity, or enter the SID itself, for example S-1-5-21-…-1104, or
          fs01|S-1-5-32-544 for a local group. A local group is only meaningful on one computer, so it is keyed by host as well.
        </span>
      </fieldset>

      <fieldset className={styles.launcherField}>
        <legend>What</legend>
        <label htmlFor="access-resource">Directory</label>
        <Typeahead
          id="access-resource"
          name="resource"
          source="directory"
          required
          defaultValue={resource}
          placeholder="\\FS01\Finance"
          describedBy="access-resource-help"
        />
        <span className="muted" id="access-resource-help">
          Type the start of a path to pick a directory, or enter its canonical UNC path (not the local path).
        </span>
      </fieldset>

      <fieldset className={styles.launcherField}>
        <legend>How</legend>
        <label htmlFor="access-path">Access path</label>
        <select id="access-path" name="access_path" defaultValue={accessPath}>
          <option value="remote_smb">Over the network (share ACL and NTFS ACL)</option>
          <option value="local">On the console (NTFS ACL only)</option>
        </select>
        <span className="muted">
          Local access does not cross a share, so a share ACL that narrows remote access does not apply to it.
        </span>
      </fieldset>

      <details open={host !== ""}>
        <summary>Advanced</summary>
        <div className={styles.launcherField}>
          <label htmlFor="access-host">Host (optional)</label>
          <input id="access-host" name="host" defaultValue={host} placeholder="fs01" />
          <span className="muted">Scopes a bare SID to one computer, when the identity is a local group.</span>
        </div>
      </details>

      <div>
        <button className="button" type="submit">
          Check this access
        </button>
      </div>
    </form>
  );
}
