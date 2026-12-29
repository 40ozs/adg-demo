import type { JSX } from "react";

import { accessVerdict, rightsNotes } from "@/lib/access";
import type { AccessCertainty, EnumerationView, FindingView, RightsView, TokenView } from "@/lib/contracts";

/**
 * The verdict cell.
 *
 * The certainty is never dropped and never abbreviated into the word alone: "None
 * established" and "No" are two different answers and are written as two different
 * answers.
 */
export function Verdict({
  access,
  certainty,
}: {
  access: boolean;
  certainty: AccessCertainty;
}): JSX.Element {
  const verdict = accessVerdict(access, certainty);
  return (
    <>
      <span className={`verdict verdict-${verdict.tone}`}>{verdict.word}</span>
      <span className="verdict-note">{verdict.explanation}</span>
    </>
  );
}

/** A rights mask: the label for reading, the mask for comparing, the notes for both. */
export function Rights({ rights }: { rights: RightsView }): JSX.Element {
  const notes = rightsNotes(rights);
  return (
    <>
      <span>{rights.label}</span> <code>{rights.mask}</code>
      {notes.length > 0 && <div className="ace-notes status-warn">{notes.join(" · ")}</div>}
    </>
  );
}

/**
 * How the subject's access token was built.
 *
 * `membership_complete: false` means the traversal hit a limit, so the token is a lower
 * bound and so is every answer computed from it. That has to be on the page with the
 * answers, not somewhere else.
 */
export function TokenSummary({ token }: { token: TokenView }): JSX.Element {
  return (
    <div className={token.membership_complete ? "banner banner-info" : "banner banner-warning"} role={token.membership_complete ? "status" : "alert"}>
      <h2>The token these answers were computed against</h2>
      <p>
        {token.entries.length} SID(s) in the token, for access over{" "}
        <code>{token.access_path}</code> with the <code>{token.assumption}</code> assumption.
      </p>
      {!token.membership_complete && (
        <p>
          The membership traversal hit a limit, so this token is a lower bound: the subject
          may belong to groups that are not in it, and every answer below may therefore be
          narrower than the truth. A narrower answer here is a bound, not a finding of no access:
          open the identity&apos;s effective groups to see how far the walk got.
        </p>
      )}
    </div>
  );
}

/** Whether the principal list is everyone, and which trustees could not be expanded. */
export function EnumerationNotice({
  enumeration,
}: {
  enumeration: EnumerationView;
}): JSX.Element | null {
  if (enumeration.complete && !enumeration.trustees_truncated) {
    return null;
  }
  return (
    <div className="banner banner-warning" role="alert">
      <h2>This is not everybody</h2>
      {enumeration.trustees_truncated && (
        <p>
          The ACL names more distinct trustees than the engine expands in one answer, so
          some were not evaluated at all. This is a limit on the evaluation, not a finding that
          those trustees lack access: read the directory&apos;s NTFS ACL for every trustee it names.
        </p>
      )}
      {enumeration.unenumerable_trustees.length > 0 && (
        <p>
          Members could not be listed for:{" "}
          {enumeration.unenumerable_trustees
            .map((trustee) => trustee.display_name ?? trustee.sid)
            .join(", ")}
          . Each one means identities may hold rights here that are not in the list below; their absence is not a finding
          of no access.
        </p>
      )}
      {enumeration.unenumerable_trustees.length === 0 && !enumeration.trustees_truncated && (
        <p>The engine could not establish that the list below is complete.</p>
      )}
    </div>
  );
}

/** Gaps in what was collected, each with the direction it could push an answer. */
export function FindingsNotice({ findings }: { findings: readonly FindingView[] }): JSX.Element | null {
  if (findings.length === 0) {
    return null;
  }
  return (
    <div className="banner banner-warning" role="alert">
      <h2>What could make these answers wrong</h2>
      <ul>
        {findings.map((finding) => (
          <li key={finding.condition}>
            {finding.message}{" "}
            <span className="muted">
              (
              {[
                finding.may_overstate ? "could overstate access" : null,
                finding.may_understate ? "could understate access" : null,
              ]
                .filter(Boolean)
                .join("; ") || "recorded for context"}
              )
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
