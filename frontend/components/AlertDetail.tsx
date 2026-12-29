import type { JSX } from "react";
import Link from "next/link";

import type { AlertDetailResponse } from "@/lib/contracts";
import { triggerWording } from "@/lib/alerts";
import type { ReportingClock } from "@/lib/clock";
import { AlertEventsList } from "@/components/lists/AlertsList";

/**
 * One alert (D-ADG-15): every occurrence, including the ones that were not delivered, and where each delivery went.
 *
 * The occurrences are a server list (`AlertEventsList`): paged, counted exactly and sorted by the server over all of
 * them, so no ordering describes only a window of the newest ones.
 */
export function AlertDetail({ detail, clock }: { detail: AlertDetailResponse; clock: ReportingClock }): JSX.Element {
  return (
    <section className="record" aria-label="Alert detail">
      <h1>{detail.alert.summary}</h1>
      <p className="muted">
        {triggerWording(detail.alert.trigger)} · {detail.alert.trigger_description}
      </p>

      <h2>Every occurrence</h2>
      <p className="muted">
        Including the ones that were not delivered. A cooldown that left no record would be indistinguishable
        afterwards from a pipeline that dropped them.
      </p>
      <AlertEventsList alertKey={detail.alert.alert_key} clock={clock} />

      <h2>Where it went</h2>
      {detail.deliveries.length === 0 ? (
        <p className="muted">Nothing was queued for delivery, which means every occurrence was suppressed.</p>
      ) : (
        <ul>
          {detail.deliveries.map((delivery) => (
            <li key={delivery.delivery_id}>
              <strong>{delivery.sink_name}</strong> — {delivery.status} after {delivery.attempts} attempt(s)
              {delivery.last_error !== null && (
                <>
                  {" "}
                  · <span className="status-bad">{delivery.last_error}</span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <p>
        <Link href="/risks/alerts">Back to the alerts</Link>
      </p>
    </section>
  );
}
