import type { Metadata } from "next";

import { fetchAuthConfig } from "@/lib/api/adg";
import { fetchBackendStatus } from "@/lib/api/health";
import { currentViewer } from "@/lib/auth/current";
import { resolveApiUrl, resolveServerApiUrl } from "@/lib/config";
import { CopyButton } from "@/components/CopyButton";
import { SortableTable } from "@/components/SortableTable";
import { documentTitle } from "@/lib/nav";

export const metadata: Metadata = { title: documentTitle("System status") };

// Always render on request: a cached health page would be worse than no health page.
export const dynamic = "force-dynamic";

/** Why a dependency is down is in the API's log, for everyone: the API says no more to a caller without a token. */
const detail = (dependency: { ok: boolean }): string => (dependency.ok ? "—" : "The API's log has the detail.");

export default async function StatusPage() {
  // The browser and this server component can reach the API at different addresses; the page reports both, to
  // those allowed to see them, so a misconfiguration is visible rather than mysterious.
  const browserApiUrl = resolveApiUrl();
  const serverApiUrl = resolveServerApiUrl();
  const [status, config, viewer] = await Promise.all([fetchBackendStatus(serverApiUrl), fetchAuthConfig(), currentViewer()]);
  // Internal addresses are for development authentication or an administrator. With the API unreachable the mode cannot be
  // read, so they stay hidden, and the error (which names the address) goes to the server log instead.
  const showAddresses =
    (config.ok && config.data.development) ||
    (viewer.status === "signed-in" && viewer.principal.capabilities.includes("settings:read"));

  if (!status.reachable) {
    console.error(JSON.stringify({ event: "adg.status.api_unreachable", error: status.error }));
  }

  const dependencies = status.reachable ? status.readiness.dependencies : [];

  return (
    <>
      <h1>System status</h1>
      <p className="muted">
        Whether the API and the services it depends on answer{showAddresses && ", and the addresses this web app uses"}.
      </p>
      {showAddresses && (
        <p className="muted">
          Browser API base URL: <code>{browserApiUrl}</code> (from{" "}
          <code>NEXT_PUBLIC_ADG_API_URL</code>) <CopyButton label="the browser API base URL" value={browserApiUrl} />
        </p>
      )}
      {showAddresses && serverApiUrl !== browserApiUrl && (
        <p className="muted">
          Server-side API base URL: <code>{serverApiUrl}</code> (from{" "}
          <code>ADG_INTERNAL_API_URL</code>)
        </p>
      )}

      {!status.reachable ? (
        <div className="card">
          <p className="status-bad">Backend unreachable</p>
          <p className="muted">The ADG API did not respond. The web server&apos;s log has the address it tried and the error.</p>
        </div>
      ) : (
        <>
          <div className="card">
            <h2>API</h2>
            <p>
              <span className="status-ok">Responding</span> — {status.version.name}{" "}
              {status.version.version} ({status.version.environment})
            </p>
            <p>
              Readiness:{" "}
              <span className={status.readiness.status === "ready" ? "status-ok" : "status-bad"}>
                {status.readiness.status}
              </span>
            </p>
          </div>

          <div className="card">
            <h2>Dependencies</h2>
            <SortableTable
      id="status-dependencies"
              rowHeader={null}
              columns={[
                { label: "Dependency" },
                { label: "State" },
                { label: "Latency", type: "number" },
                { label: "Detail", className: "muted" },
              ]}
              rows={dependencies.map((dependency) => ({
                key: dependency.name,
                sort: [dependency.name, dependency.ok, dependency.latency_ms, detail(dependency)],
                cells: [
                  dependency.name,
                  <span key="state" className={dependency.ok ? "status-ok" : "status-bad"}>
                    {dependency.ok ? "up" : "down"}
                  </span>,
                  <>{dependency.latency_ms} ms</>,
                  detail(dependency),
                ],
              }))}
            />
          </div>
        </>
      )}
    </>
  );
}
