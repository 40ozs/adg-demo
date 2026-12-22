"""Shared-contract view shapes over state ADG already holds (ebm-contracts 1.2.0).

Pure functions, no I/O, no route of their own: C15 entity references (used by the C14
scenario adapter), C12 evidence references and the C10 operation view of a change comparison
(contracts.md: "a view shape, no wire change required in B01"). Each one carries ADG's own
value verbatim beside the shared vocabulary and never collapses "not known" into "absent".
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Mapping, Sequence
from typing import Any, Final, Literal
from uuid import UUID

from app.repositories.provenance import ObservedRecord

__all__ = [
    "COMPARISON_STATES",
    "NULL_DATASET_REASON",
    "RUN_COVERAGE",
    "SCAN_RUN_STATES",
    "audit_event_ref",
    "collection_run_ref",
    "comparison_operation",
    "dataset_ref",
    "entity_ref",
    "observation_ref",
    "scan_run_operation",
    "with_consumer_dataset",
]

EntityKind = Literal["person", "account", "group", "host", "org_unit", "organization"]

# --- C15 entity references -----------------------------------------------------------------


def dataset_ref(lock: Mapping[str, Any]) -> dict[str, str]:
    """The ``dataset`` member of every reference: the projection ADG pins, from its lock."""
    return {
        "dataset": str(lock["dataset"]),
        "contract_version": str(lock["contract_version"]),
        "projection": str(lock["projection"]),
    }


#: C15 1.2.0 (CD-B15-9): the reason every ref carries where C3 ``dataset`` is null.
NULL_DATASET_REASON: Final = "This deployment does not serve the synthetic dataset."


def entity_ref(
    dataset: Mapping[str, str] | None,
    *,
    app_type: str,
    app_id: str,
    kind: EntityKind | None = None,
    canonical_id: str | None = None,
    reason: str | None = None,
    candidates: Sequence[str] = (),
) -> dict[str, Any]:
    """A reference to one ADG object.

    ``canonical_id`` is the id carried by the projection record the object was built from,
    or None. It is never looked up by name, email, account name or SID (CANONICAL-MODEL §4.2):
    this function has no such input, so an object that did not arrive with an id is
    ``unavailable_projection``, never matched. ``candidates`` (two or more) are the ids of
    several records carrying the object's identifier: ``ambiguous``, none chosen. A
    ``dataset`` of None (the deployment's C3 is null) is only ever ``unavailable_projection``.
    """
    app_local = {"application": "adg", "type": app_type, "id": app_id}
    if dataset is None:
        return {
            "resolution": "unavailable_projection",
            "reason": NULL_DATASET_REASON,
            "app_local": app_local,
            "dataset": None,
        }
    if len(candidates) > 1:
        return {
            "resolution": "ambiguous",
            "candidates": sorted(candidates),
            "app_local": app_local,
            "dataset": dict(dataset),
        }
    if canonical_id:
        if kind is None:
            raise ValueError("an exact reference names its kind")
        return {
            "resolution": "exact",
            "canonical_id": canonical_id,
            "kind": kind,
            "app_local": app_local,
            "dataset": dict(dataset),
        }
    return {
        "resolution": "unavailable_projection",
        "reason": reason
        or "ADG's projection carries no canonical id for this object; it is ADG-owned data.",
        "app_local": app_local,
        "dataset": dict(dataset),
    }


def with_consumer_dataset(reference: Mapping[str, Any], consumer_dataset: str) -> dict[str, Any]:
    """What a consumer pinned to ``consumer_dataset`` may conclude from ``reference``.

    The datasets are compared first (C15): a mismatch is ``incompatible_dataset`` and the
    canonical id is withheld rather than trusted across versions.
    """
    # A null dataset is never compared (C15 1.2.0 L1): it is already unavailable_projection.
    if reference["dataset"] is None or reference["dataset"]["dataset"] == consumer_dataset:
        return dict(reference)
    out = {
        "resolution": "incompatible_dataset",
        "consumer_dataset": consumer_dataset,
        "dataset": dict(reference["dataset"]),
    }
    if "app_local" in reference:
        out["app_local"] = dict(reference["app_local"])
    return out


# --- C12 evidence references ---------------------------------------------------------------

#: A scan run's status -> how much of its scope its observations cover. A run that has not
#: finished, or that is not known, is ``unknown``; nothing is promoted to ``complete``.
RUN_COVERAGE: Final[dict[str | None, str]] = {
    "succeeded": "complete",
    "partial": "incomplete",
    "failed": "incomplete",
    "canceled": "incomplete",
    "pending": "unknown",
    "running": "unknown",
    None: "unknown",
}


def _instant(value: dt.datetime | None) -> str | None:
    return None if value is None else value.isoformat()


def observation_ref(record: ObservedRecord, *, snapshot_id: str | None = None) -> dict[str, Any]:
    """A stored, observed row (``app.repositories.provenance``). ADG has no knowledge state
    per row: a row exists because it was observed, so it is ``known`` with ``native_state``
    null. ADG stores no digest per row, so ``sha256`` is null (never computed for display).
    ``snapshot_id`` is the collection basis token the answer citing the row read (B16), or
    null when the caller has none."""
    return {
        "application": "adg",
        "kind": "observation",
        "native_kind": record.record,
        "id": record.key,
        "path": None,
        "sha256": None,
        "observed_at": _instant(record.last_observed_at),
        "knowledge": {"state": "known", "native_state": None},
        "coverage": RUN_COVERAGE.get(record.last_run_status, "unknown"),
        "provenance": {
            "source": record.source_key,
            "run_id": str(record.last_observed_run_id),
            "snapshot_id": snapshot_id,
        },
    }


def collection_run_ref(
    run_id: UUID, status: str, source_key: str, completed_at: dt.datetime | None
) -> dict[str, Any]:
    """A scan run (``GET /api/v1/scan-runs/{run_id}``)."""
    return {
        "application": "adg",
        "kind": "collection_run",
        "native_kind": "scan_run",
        "id": str(run_id),
        "path": f"/api/v1/scan-runs/{run_id}",
        "sha256": None,
        "observed_at": _instant(completed_at),
        "knowledge": {"state": "known", "native_state": status},
        "coverage": RUN_COVERAGE.get(status, "unknown"),
        "provenance": {"source": source_key, "run_id": str(run_id), "snapshot_id": None},
    }


def audit_event_ref(
    event_id: UUID, event_digest: str, occurred_at: dt.datetime, campaign_id: UUID | None
) -> dict[str, Any]:
    """A ``governance_audit_events`` row. ``sha256`` is the stored chain digest, copied."""
    return {
        "application": "adg",
        "kind": "audit_event",
        "native_kind": "governance_audit_event",
        "id": str(event_id),
        "path": None
        if campaign_id is None
        else f"/api/v1/governance/campaigns/{campaign_id}/audit",
        "sha256": event_digest,
        "observed_at": _instant(occurred_at),
        "knowledge": {"state": "known", "native_state": None},
        "coverage": None,
        "provenance": None,
    }


# --- C10 operation view of a change comparison ---------------------------------------------

#: ``GET /api/v1/changes/compare`` outcome -> (state, completeness) (contracts.md C10).
COMPARISON_STATES: Final[dict[str, tuple[str, str]]] = {
    "complete": ("succeeded", "complete"),
    "incomplete": ("succeeded", "incomplete"),
    "timed_out": ("timed_out", "incomplete"),
    "cancelled": ("cancelled", "incomplete"),
}


def comparison_operation(
    comparison_id: UUID, outcome: str, finished_at: dt.datetime
) -> dict[str, Any]:
    """A synchronous comparison is finished when its answer is built; it has no queue, so
    ``created_at`` is not known and is null. An incomplete success stays ``incomplete``."""
    state, completeness = COMPARISON_STATES[outcome]
    return {
        "contract": "ebm.operation/1",
        "operation_id": str(comparison_id),
        "kind": "adg.change_comparison",
        "state": state,
        "native_state": outcome,
        "completeness": completeness,
        "created_at": None,
        "finished_at": finished_at.isoformat(),
        "failure_code": None if state == "succeeded" else outcome,
        "result": None,
    }


# --- C10 operation view of a scan run (B17) ------------------------------------------------

#: Scan-run status -> (state, completeness, failure_class) (design §2.2). A partial run
#: succeeded with incomplete coverage; a failed run is an internal ``error`` as far as ADG
#: knows (the collector's own error rows say more); a cancelled run carries no class.
SCAN_RUN_STATES: Final[dict[str, tuple[str, str, str | None]]] = {
    "pending": ("queued", "unknown", None),
    "running": ("running", "unknown", None),
    "succeeded": ("succeeded", "complete", None),
    "partial": ("succeeded", "incomplete", None),
    "failed": ("failed", "incomplete", "error"),
    "canceled": ("cancelled", "incomplete", None),
}


def scan_run_operation(
    run_id: UUID, status: str, started_at: dt.datetime, completed_at: dt.datetime | None
) -> dict[str, Any]:
    """``GET /api/v1/scan-runs/{run_id}/operation``: the run as ``ebm.operation/1``."""
    state, completeness, failure_class = SCAN_RUN_STATES[status]
    finished: dt.datetime | None = None
    if state not in ("queued", "running"):
        # shortcut: a finished run with no completed_at (only seeded rows; ingestion always
        # records one) reports its start, the only instant known; store one if this matters.
        finished = completed_at or started_at
    view: dict[str, Any] = {
        "contract": "ebm.operation/1",
        "operation_id": str(run_id),
        "kind": "adg.scan_run",
        "state": state,
        "native_state": status,
        "completeness": completeness,
        "created_at": started_at.isoformat(),
        "finished_at": _instant(finished),
        "failure_code": None if state in ("queued", "running", "succeeded") else status,
        "result": None,
    }
    if failure_class is not None:
        view["failure_class"] = failure_class
    return view
