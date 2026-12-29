/**
 * How the development accounts are worded in the header's persona list.
 *
 * Presentation only. The API publishes just the account names (`/auth/config`), and the roles an account holds are
 * fixed by the deployment's `ADG_DEV_AUTH_USERS`; this table names the seven accounts of the default list the way the
 * deployment names them, so an option reads "<Display name> (<Role>)" like CSW's. It grants nothing and checks
 * nothing: choosing an option still calls the existing `POST /api/auth/dev-login`, and once signed in the header
 * shows the display name and roles the API itself returned for the session (`/auth/me`), whatever this table says.
 * An account outside the default list is offered under its own name, with no role claimed.
 */

/** What the shell and the signed-out notice say when the API cannot be reached (a plain module: the server shell renders it). */
export const API_DOWN_SENTENCE = "ADG cannot reach its API. Nobody can sign in until the API answers.";

export const ROLE_LABELS: Readonly<Record<string, string>> = {
  viewer: "Viewer",
  auditor: "Auditor",
  admin: "Admin",
  reviewer: "Reviewer",
  governance_admin: "Governance admin",
  remediation_planner: "Remediation planner",
  remediation_approver: "Remediation approver",
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

/** The seven default development accounts: account name, display name, role (as `app/config.py` declares them). */
export const DEFAULT_ACCOUNTS: Readonly<Record<string, { display: string; role: string }>> = {
  viewer: { display: "Development Viewer", role: "viewer" },
  auditor: { display: "Development Auditor", role: "auditor" },
  admin: { display: "Development Administrator", role: "admin" },
  reviewer: { display: "Development Reviewer", role: "reviewer" },
  governance: { display: "Development Governance Administrator", role: "governance_admin" },
  planner: { display: "Development Remediation Planner", role: "remediation_planner" },
  approver: { display: "Development Remediation Approver", role: "remediation_approver" },
};

/** An option of the persona list: "<Display name> (<Role>)". */
export function accountOptionLabel(account: string): string {
  const known = DEFAULT_ACCOUNTS[account];
  return known === undefined ? account : `${known.display} (${roleLabel(known.role)})`;
}

/** The roles of a signed-in principal, as the statement words them: "(Viewer)", "(Auditor, Admin)", "(no role)". */
export function rolesStatement(roles: readonly string[]): string {
  return roles.length === 0 ? "no role" : roles.map(roleLabel).join(", ");
}
