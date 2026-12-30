/**
 * How old collection is, by the API's clock: the helper, and its one place of use (`fetchCollectionStatus`).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/client";
import { ageSentence, collectionAge } from "@/lib/collection-age";
import type { CollectionStatus } from "@/lib/contracts";

const NOW = "Tue, 15 Sep 2026 00:00:00 GMT";

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/api/client", () => ({ apiRequest }));

function scope(collector: string, target: string | null, startedAt: string, completedAt: string | null = null) {
  return {
    collector,
    status: "succeeded",
    started_at: startedAt,
    completed_at: completedAt,
    error_count: 0,
    target,
    downgrade_reason: null,
    trustworthy: true,
    concern: null,
  };
}

function status(...collectors: CollectionStatus["collectors"]): CollectionStatus {
  return { health: "healthy", summary: "Collection is current.", concerns: [], collectors };
}

describe("collectionAge", () => {
  it("is null when every latest run is within the maximum", () => {
    expect(collectionAge(status(scope("ntfs", "FS01", "2026-09-10T00:00:00Z")), NOW, 7)).toBeNull();
    expect(collectionAge(status(), NOW, 7)).toBeNull();
  });

  it("counts the scopes past the maximum and names the oldest with its date", () => {
    const age = collectionAge(
      status(
        scope("ntfs", "FS01", "2026-03-04T01:00:00Z", "2026-03-04T02:00:00Z"),
        scope("shares", null, "2026-06-01T00:00:00Z"),
        scope("directory", null, "2026-09-14T00:00:00Z"),
      ),
      NOW,
      7,
    );

    expect(age).toEqual({
      old: 2,
      scopes: 3,
      maxDays: 7,
      oldest: { collector: "ntfs", target: "FS01", at: "2026-03-04T02:00:00Z" },
    });
    expect(ageSentence(age!)).toBe(
      "2 of 3 collection scopes were last run more than 7 days ago. The oldest is ntfs on FS01, from 2026-03-04.",
    );
  });

  it("uses completed_at, else started_at, and the answer's date rather than any other clock", () => {
    const run = scope("ntfs", "FS01", "2026-09-01T00:00:00Z", "2026-09-14T00:00:00Z");
    expect(collectionAge(status(run), NOW, 7)).toBeNull();
    expect(collectionAge(status({ ...run, completed_at: null }), NOW, 7)).not.toBeNull();
    expect(collectionAge(status(run), "Tue, 15 Sep 2027 00:00:00 GMT", 7)).not.toBeNull();
  });

  it("does not count a timestamp it cannot read, and says nothing for an unreadable date", () => {
    expect(collectionAge(status(scope("ntfs", null, "not a time")), NOW, 7)).toBeNull();
    expect(collectionAge(status(scope("ntfs", null, "2026-01-01T00:00:00Z")), "garbage", 7)).toBeNull();
  });

  it("words one scope and one day in the singular", () => {
    const age = collectionAge(status(scope("ntfs", null, "2026-09-01T00:00:00Z")), NOW, 1);
    expect(ageSentence(age!)).toBe("1 of 1 collection scope was last run more than 1 day ago. The oldest is ntfs, from 2026-09-01.");
  });
});

describe("fetchCollectionStatus", () => {
  const OLD = status(scope("ntfs", "FS01", "2026-03-04T00:00:00Z"));
  const answer = (path: string, runtime: ApiResult<unknown>, collection: ApiResult<unknown>) =>
    path === "/runtime" ? runtime : collection;
  const production = { ok: true, data: { runtime_mode: "production" } } as const;

  async function read(runtime: ApiResult<unknown>, collection: ApiResult<unknown>) {
    apiRequest.mockImplementation((path: string) => Promise.resolve(answer(path, runtime, collection)));
    const { fetchCollectionStatus } = await import("@/lib/api/adg");
    return fetchCollectionStatus("token");
  }

  beforeEach(() => {
    apiRequest.mockReset();
    vi.unstubAllEnvs();
  });

  it("adds the age outside a demo, and leaves health alone", async () => {
    const result = await read(production, { ok: true, data: OLD, date: NOW });

    expect(result.ok && result.data.health).toBe("healthy");
    expect(result.ok && result.data.age?.old).toBe(1);
  });

  it("adds nothing in a demo", async () => {
    const result = await read({ ok: true, data: { runtime_mode: "demo" } }, { ok: true, data: OLD, date: NOW });

    expect(result.ok && result.data.age).toBeUndefined();
  });

  it("still adds the age when the mode cannot be read: an unreadable /runtime is not a demo", async () => {
    const result = await read({ ok: false, failure: { kind: "unreachable", status: null, message: "" } }, { ok: true, data: OLD, date: NOW });

    expect(result.ok && result.data.age?.old).toBe(1);
  });

  it("adds nothing when the answer has no date", async () => {
    const result = await read(production, { ok: true, data: OLD });

    expect(result.ok && result.data.age).toBeUndefined();
  });

  it("measures against the API answer's Date, never this server's clock", async () => {
    vi.useFakeTimers();
    try {
      // Local time says 2030, when everything is old; the API says two days after the run, when nothing is.
      vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
      const fresh = await read(production, { ok: true, data: OLD, date: "Fri, 06 Mar 2026 00:00:00 GMT" });
      expect(fresh.ok && fresh.data.age).toBeUndefined();

      // Local time says 2020, before the run; the API says September, when it is old.
      vi.setSystemTime(new Date("2020-01-01T00:00:00Z"));
      const old = await read(production, { ok: true, data: OLD, date: NOW });
      expect(old.ok && old.data.age?.old).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the maximum age from ADG_COLLECTION_MAX_AGE_DAYS", async () => {
    vi.stubEnv("ADG_COLLECTION_MAX_AGE_DAYS", "400");

    const result = await read(production, { ok: true, data: OLD, date: NOW });

    expect(result.ok && result.data.age).toBeUndefined();
  });
});
