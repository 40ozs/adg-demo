"use client";

import { createContext, useContext } from "react";

/**
 * The capabilities of the signed-in viewer, for the shared list (`ListView` withholds a sort on a column the viewer
 * cannot read, SD-S4). The shell supplies them from `/auth/me`; a list outside a provider gets null and withholds
 * nothing, which is the server's decision to make anyway: this is a courtesy, never an authorization check.
 */
const PermissionsContext = createContext<readonly string[] | null>(null);

export function PermissionsProvider({
  permissions,
  children,
}: {
  permissions: readonly string[] | null;
  children: React.ReactNode;
}) {
  return <PermissionsContext value={permissions}>{children}</PermissionsContext>;
}

export function usePermissions(): readonly string[] | null {
  return useContext(PermissionsContext);
}
