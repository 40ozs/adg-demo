import type { JSX } from "react";

import { VisitorEntry } from "@/app/login/LoginForm";

/**
 * The landing page of a public demo (D-ADG-10A): what the product is, what the demo is, and one action. The
 * account detail lives where an account is chosen (the sign-in page); a deployment's configuration is never
 * written here. The sentence about the other accounts is shown only where the server offers some (`others`).
 */
export function DemoLanding({ account, others }: { account: string; others: boolean }): JSX.Element {
  return (
    <div className="card">
      <h1>Access auditing and governance</h1>
      <p>
        ADG explains who can reach what in a Windows estate, why, and what changed. This demo is a read-only
        tour of a fictional organization with synthetic data; nothing you do in it is stored. The button opens a real
        session with the demo&apos;s viewer account.
      </p>
      <VisitorEntry account={account} />
      {others && (
        <p className="muted">
          The other demo accounts are in the header. Each is a real account with its own roles, and choosing a name grants
          nothing until you sign in. They are read-only here because this demo stores nothing, not because an account lacks
          rights: the planner account can also read reviews, what-if proposals and change plans, which the viewer account
          cannot.
        </p>
      )}
    </div>
  );
}
