/**
 * How old collection is, judged by the API's own clock.
 *
 * The API calls a successful scan "healthy" however long ago it ran, so a months-old estate reads as
 * current. This adds the one fact it leaves out: how many scopes' latest runs are older than the
 * configured maximum. `now` is the API answer's `Date` header, never this server's clock.
 */

import type { CollectionAge, CollectionStatus } from "@/lib/contracts";

export function collectionAge(status: CollectionStatus, now: string, maxDays: number): CollectionAge | null {
  const cutoff = Date.parse(now) - maxDays * 86_400_000;
  let old = 0;
  let oldest: CollectionAge["oldest"] | null = null;
  let oldestAt = Infinity;
  for (const scope of status.collectors) {
    const at = scope.completed_at ?? scope.started_at;
    const time = Date.parse(at);
    // A timestamp that cannot be read says nothing about age; it is not counted as old.
    if (!(time < cutoff)) continue;
    old += 1;
    if (time < oldestAt) {
      oldestAt = time;
      oldest = { collector: scope.collector, target: scope.target, at };
    }
  }
  return oldest === null ? null : { old, scopes: status.collectors.length, maxDays, oldest };
}

/** One sentence naming how many scopes are old and the oldest, with its date. */
export function ageSentence(age: CollectionAge): string {
  const { collector, target, at } = age.oldest;
  const which = target === null ? collector : `${collector} on ${target}`;
  return (
    `${age.old} of ${age.scopes} collection ${age.scopes === 1 ? "scope was" : "scopes were"} last run more than ` +
    `${age.maxDays} ${age.maxDays === 1 ? "day" : "days"} ago. The oldest is ${which}, from ` +
    `${new Date(at).toISOString().slice(0, 10)}.`
  );
}
