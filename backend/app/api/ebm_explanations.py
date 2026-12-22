"""C19 ``ebm.explanation/1`` documents over answers ADG already serves (B16).

Each builder takes the native route's own response model -- the body that route serves to
this caller -- and reshapes it, so an explanation holds nothing its native route would not
give the same caller (R11). Pure functions apart from :func:`list_coverage`, which reads
the collection status for the list marker (design §9.1).

Three rules shape every line:

* **Native first (R2).** Every classified value keeps ADG's value beside the shared one,
  through a table. A native value with no row is refused by :func:`mapped`: logged, raised,
  answered 500 ``internal_error`` with no document. Never guessed.
* **Never upgrade (R5).** :func:`never_upgrade` turns a negative determination that
  complete coverage does not back into ``undetermined``, keeping the native value. It is a
  defect detector: the seeded dataset must produce none (``tests/db``).
* **Hints are the commands' own checks (R10).** :func:`decide_action` calls the demo guard's
  decision, the capability the route requires, the campaign state the service checks and
  the service's assignment predicate, in the command's order. It grants nothing.
"""

from __future__ import annotations

import datetime as dt
import logging
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Annotated, Any, Final, TypeVar
from uuid import UUID

from pydantic import Field, WithJsonSchema
from sqlalchemy.ext.asyncio import AsyncSession

from app.access_engine import (
    AccessCertainty,
    AccessOutcome,
    ConclusionImpact,
    EvidenceState,
    NextStepCode,
    PathEffect,
)
from app.api.ebm_views import audit_event_ref, entity_ref, observation_ref
from app.auth.principal import AuthenticatedPrincipal
from app.auth.roles import Capability
from app.demo_mode.policy import DEMO_ONLY_STATUS, demo_refusal
from app.domain.collection import CollectionHealth, CollectorCoverage, assess_collection
from app.domain.coverage import CoverageReport, EvidenceAge, ScopeCoverage, ScopeState
from app.domain.governance import ReviewItemStatus
from app.governance.drift import DriftVerdict
from app.history.model import Certainty
from app.ingestion.service import IngestionService
from app.models.schema import RiskFindingStatus
from app.repositories.provenance import ObservedRecord

if TYPE_CHECKING:
    from app.api.access import AccessExplanationResponse, HopEvidenceView
    from app.api.governance import ItemDetailResponse
    from app.api.risks import FindingDetailView
    from app.governance.audit import GovernanceEvent
    from app.governance.model import ReviewCampaign
    from app.repositories.risk import EvaluationBasis

__all__ = [
    "CONTRACT",
    "DECIDE_CAPABILITY",
    "DECIDE_TEMPLATE",
    "DOWNGRADE_TEXT",
    "NEWER_BASIS_OF_A_LIVE_ANSWER",
    "ListCoverageField",
    "Unmapped",
    "access_document",
    "ambiguous_access_document",
    "coverage_marker",
    "decide_action",
    "governance_document",
    "list_coverage",
    "mapped",
    "never_upgrade",
    "risk_document",
]

logger = logging.getLogger("adg.api")

CONTRACT: Final = "ebm.explanation/1"
#: The access explanation reads the collection basis that is current when it is computed:
#: no newer one can exist. Part of its ETag all the same (D-26 ruling 4), so an answer whose
#: newer_basis could change is never served under an old validator.
NEWER_BASIS_OF_A_LIVE_ANSWER: Final = "none"
DOWNGRADE_TEXT: Final = (
    "ADG answered with a settled negative that complete coverage does not back, so this "
    "explanation does not present it as settled. The native answer is kept beside it."
)
NOT_SETTLED_TEXT: Final = (
    "The answer is negative, but not every scope it reads is known to be collected "
    "completely, so it is not settled."
)
#: The command an item's ``decide`` action names, and the capability its route requires.
DECIDE_TEMPLATE: Final = "/api/v1/governance/items/{item_id}/decisions"
DECIDE_CAPABILITY: Final = Capability.GOVERNANCE_REVIEW

K = TypeVar("K")
V = TypeVar("V")


class Unmapped(Exception):
    """A native value with no row in its mapping table (R2). Answered 500 internal_error."""


def mapped(table: Mapping[K, V], value: K, vocabulary: str) -> V:
    """``table[value]``, or a logged refusal. The value is logged by name, never rendered."""
    try:
        return table[value]
    except KeyError:
        logger.error(
            "explanation.refused", extra={"vocabulary": vocabulary, "native_value": str(value)}
        )
        raise Unmapped(vocabulary) from None


# --- mapping tables (design §6.1), each round-trip tested over its native enum ----------------

#: AccessOutcome -> (status, polarity).
OUTCOMES: Final[dict[str, tuple[str, str | None]]] = {
    AccessOutcome.GRANTED: ("determined", "positive"),
    AccessOutcome.DENIED: ("determined", "negative"),
    AccessOutcome.NO_GRANT: ("determined", "negative"),
    AccessOutcome.INDETERMINATE: ("undetermined", None),
}
DIRECTIONS: Final[dict[str, str]] = {
    AccessCertainty.CERTAIN: "exact",
    AccessCertainty.AT_LEAST: "at_least",
    AccessCertainty.AT_MOST: "at_most",
    AccessCertainty.UNCERTAIN: "uncertain",
}
#: EvidenceState -> gap kind. The state is display-only (investigation.py): whether a question
#: is a gap is decided by its impact, so a confirmed or context question is a gap too when its
#: impact bears on the answer (D-28 ruling 5, amended), with its state kept in native_code.
GAP_KINDS: Final[dict[str, str]] = {
    EvidenceState.CONFIRMED: "missing",
    EvidenceState.CONTEXT: "missing",
    EvidenceState.MISSING: "missing",
    EvidenceState.AMBIGUOUS: "ambiguous",
    EvidenceState.CONFLICTING: "conflicting",
    EvidenceState.ASSUMED: "missing",
    EvidenceState.DERIVED: "missing",
}
AFFECTS: Final[dict[str, str]] = {
    ConclusionImpact.NONE: "none",
    ConclusionImpact.EXTENT: "extent",
    ConclusionImpact.PRESENCE: "conclusion",
}
#: States whose question, when it changes nothing (impact none), is a reason rather than a gap.
SETTLED_STATES: Final = frozenset({EvidenceState.CONFIRMED, EvidenceState.CONTEXT})
NEXT_STEPS: Final[dict[str, str]] = {
    NextStepCode.RESOLVE_TRUSTEE_IDENTITY: "resolve",
    NextStepCode.SETTLE_SYSTEM_MAPPING: "resolve",
    NextStepCode.RESOLVE_SUBJECT_IDENTITY: "resolve",
    NextStepCode.COLLECT_GROUP_MEMBERSHIP: "collect",
    NextStepCode.COLLECT_SUBJECT_MEMBERSHIP: "collect",
    NextStepCode.RESCAN_RESOURCE: "collect",
    NextStepCode.REVIEW_REDUNDANT_ENTRY: "review",
    NextStepCode.REVIEW_SOLE_ROUTE: "review",
    NextStepCode.REVIEW_FINDING: "review",
    NextStepCode.INSPECT_EXPLANATION: "inspect",
}
#: HopEvidenceView.basis -> hop basis.
HOP_BASES: Final[dict[str, str]] = {
    "observed": "observed",
    "assumed": "assumed",
    "projected": "derived",
    "unrecorded": "unrecorded",
}
CONTRIBUTES: Final[dict[str, bool]] = {
    PathEffect.CONTRIBUTES: True,
    PathEffect.REDUNDANT: False,
    PathEffect.CONSTRAINED: False,
}
SCOPE_STATES: Final[dict[str, str]] = {
    ScopeState.COLLECTED: "complete",
    ScopeState.PARTIAL: "incomplete",
    ScopeState.FAILED: "incomplete",
    ScopeState.UNAVAILABLE: "unknown",
    ScopeState.RUNNING: "unknown",
}
FRESHNESS: Final[dict[str, str]] = {
    EvidenceAge.CURRENT: "current",
    EvidenceAge.STALE: "stale",
    EvidenceAge.NONE: "not_assessed",
}
#: CollectionHealth -> list coverage state (design §9.1): no_data is never "none exist".
HEALTH: Final[dict[str, str]] = {
    CollectionHealth.NO_DATA: "unknown",
    CollectionHealth.HEALTHY: "complete",
    CollectionHealth.INCOMPLETE: "incomplete",
    CollectionHealth.FAILED: "incomplete",
}
#: RiskFindingStatus -> (rule outcome, polarity of a settled determination).
FINDING_STATUSES: Final[dict[str, tuple[str, str]]] = {
    RiskFindingStatus.OPEN: ("fires", "positive"),
    RiskFindingStatus.RESOLVED: ("does_not_fire", "negative"),
}
#: DriftVerdict -> (basis_currency, newer_basis, frozen grant freshness).
DRIFT: Final[dict[str, tuple[str, str, str]]] = {
    DriftVerdict.UNCHANGED: ("unchanged", "none", "current"),
    DriftVerdict.MODIFIED: ("evidence_changed", "exists", "stale"),
    DriftVerdict.REMOVED: ("evidence_changed", "exists", "stale"),
    DriftVerdict.UNOBSERVED: ("unknown", "unknown", "not_assessed"),
}
#: History Certainty of a frozen grant -> C12 knowledge state.
KNOWLEDGE: Final[dict[str, str]] = {
    Certainty.OBSERVED: "known",
    Certainty.INFERRED: "known",
    Certainty.BACKFILLED: "known",
    Certainty.UNOBSERVED: "unknown",
}
ITEM_STATUSES: Final[dict[str, str]] = {
    ReviewItemStatus.PENDING: "undetermined",
    ReviewItemStatus.DECIDED: "determined",
}
#: (current, superseded by another) -> standing. Any other pair is refused.
STANDING: Final[dict[tuple[bool, bool], str]] = {
    (True, False): "in_force",
    (False, True): "superseded",
}


# --- shared shapes ----------------------------------------------------------------------------


def _instant(value: dt.datetime | None) -> str | None:
    return None if value is None else value.isoformat()


def _section(items: list[Any], list_state: str = "complete") -> dict[str, Any]:
    return {"list_state": list_state, "items": items}


def _unsupported() -> dict[str, Any]:
    return _section([], "not_supported")


def _resolution(state: str = "not_applicable", count: int | None = None) -> dict[str, Any]:
    return {
        "native_value": None,
        "native_vocabulary": None,
        "state": state,
        "candidate_count": count,
        "candidates": [],
    }


def _not_assessed() -> dict[str, Any]:
    return {"native_value": None, "native_vocabulary": None, "state": "not_assessed", "basis": None}


#: C19 ref ``app_local.type`` -> the projection field its id is paired with (B15 design §4).
#: Principal and group nodes are keyed by SID (a host-scoped BUILTIN key never matches); every
#: other type (folders, shares, ACEs, findings, review items) is ADG-owned.
PAIR_FIELDS: Final[dict[str, str]] = {
    "principal": "sid",
    "group": "sid",
    "assumed_trustee": "sid",
    "server": "host",
}
NOT_IN_PROJECTION: Final = (
    "Not in the vendored projection: no record ADG holds carries this identifier."
)


def _ref(dataset: Mapping[str, str] | None, app_type: str, app_id: str) -> dict[str, Any]:
    """C15 for one object: ``exact`` through the pair a held projection record carries,
    ``ambiguous`` if several do, else ``unavailable_projection`` (CD-B15-10). A null dataset
    (C3 null) never reads the projection."""
    pair = PAIR_FIELDS.get(app_type)
    if dataset is None or pair is None:
        return entity_ref(dataset, app_type=app_type, app_id=app_id)
    # Imported here: only the canonical dataset (a non-null C3) loads the Genesee Press canon.
    from app.demo.genesee_press.canon import recorded_pairs

    found = recorded_pairs().get((pair, app_id), ())
    if len(found) == 1:
        [(kind, canonical_id)] = found
        return entity_ref(
            dataset,
            app_type=app_type,
            app_id=app_id,
            kind=kind,
            canonical_id=canonical_id,
        )
    return entity_ref(
        dataset,
        app_type=app_type,
        app_id=app_id,
        reason=NOT_IN_PROJECTION,
        candidates=[canonical_id for _, canonical_id in found],
    )


def _gap(
    kind: str,
    code: str,
    affects: str,
    explanation: str | None,
    observations: Sequence[str] = (),
    paths: Sequence[str] = (),
) -> dict[str, Any]:
    return {
        "gap_kind": kind,
        "native_code": code,
        "affects": affects,
        "observation_ids": list(observations),
        "path_ids": list(paths),
        "explanation": explanation,
    }


def _actions(
    evaluated_at: dt.datetime,
    actions: Sequence[dict[str, Any]] = (),
    next_steps: Sequence[dict[str, Any]] = (),
    list_state: str = "complete",
) -> dict[str, Any]:
    return {
        "computed_by": "server_policy",
        "presentation_only": True,
        "evaluated_at": evaluated_at.isoformat(),
        "list_state": list_state,
        "actions": list(actions),
        "next_steps": list(next_steps),
    }


def _document(
    *,
    kind: str,
    native_path: str,
    subject: dict[str, Any],
    basis: dict[str, Any],
    determination: dict[str, Any],
    coverage: dict[str, Any],
    observations: dict[str, Any],
    gaps: dict[str, Any],
    permitted_actions: dict[str, Any],
    subject_resolution: dict[str, Any] | None = None,
    related: Sequence[dict[str, Any]] = (),
    rules: dict[str, Any] | None = None,
    paths: dict[str, Any] | None = None,
    history: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return never_upgrade(
        {
            "contract": CONTRACT,
            "application": "adg",
            "determination_kind": kind,
            "native_path": native_path,
            "subject": subject,
            "subject_resolution": subject_resolution or _resolution("resolved", 1),
            "related": list(related),
            "basis": basis,
            "determination": determination,
            "coverage": coverage,
            "observations": observations,
            "rule_evaluations": rules or _unsupported(),
            "paths": paths or _unsupported(),
            "evidence_gaps": gaps,
            "history": history or _unsupported(),
            "permitted_actions": permitted_actions,
        }
    )


def _determination(
    native_value: str | None,
    vocabulary: str | None,
    status: str,
    polarity: str | None,
    label: str,
    *,
    direction: str = "not_applicable",
    native_direction: str | None = None,
    reasons: Sequence[dict[str, str]] = (),
    computed_at: dt.datetime | None = None,
) -> dict[str, Any]:
    return {
        "native_value": native_value,
        "native_vocabulary": vocabulary,
        "status": status,
        "polarity": polarity,
        "direction": direction,
        "native_direction": native_direction,
        "label": label,
        "reasons": list(reasons),
        "confers_approval": False,
        "computed_at": _instant(computed_at),
    }


def never_upgrade(document: dict[str, Any]) -> dict[str, Any]:
    """R5: a settled negative that complete coverage does not back becomes undetermined.

    N1 asks for complete coverage and a complete gap list with no gap that could change the
    conclusion. A native answer that fails it is an engine inconsistency: the native value
    stays, the status drops to ``undetermined`` and an ``incomplete_collection`` gap of
    unknown effect says why. Logged, because the seeded dataset must produce none.
    """
    determination = document["determination"]
    if (determination["status"], determination["polarity"]) != ("determined", "negative"):
        return document
    gaps = document["evidence_gaps"]
    backed = (
        document["coverage"]["state"] == "complete"
        and gaps["list_state"] == "complete"
        and not any(gap["affects"] in ("conclusion", "unknown") for gap in gaps["items"])
    )
    if backed:
        return document
    logger.warning(
        "explanation.downgraded",
        extra={
            "kind": document["determination_kind"],
            "native_value": determination["native_value"],
        },
    )
    determination.update(status="undetermined", polarity=None)
    gaps["items"].append(
        _gap(
            "incomplete_collection",
            str(determination["native_value"]),
            "unknown",
            DOWNGRADE_TEXT,
        )
    )
    return document


# --- adg.access_explanation -------------------------------------------------------------------


def _record(hop: HopEvidenceView) -> ObservedRecord:
    """The stored row an observed ``HopEvidenceView`` was rendered from, for the C12 mapper.

    An observed hop always carries its row (``_observed_view``); one that does not is refused.
    """
    if (
        hop.record is None
        or hop.record_key is None
        or hop.source_key is None
        or hop.first_observed_at is None
        or hop.first_observed_run_id is None
        or hop.last_observed_at is None
        or hop.last_observed_run_id is None
    ):
        return mapped({}, hop.edge_id, "HopEvidenceView.record")
    return ObservedRecord(
        record=hop.record,
        key=hop.record_key,
        source_key=hop.source_key,
        first_observed_at=hop.first_observed_at,
        first_observed_run_id=UUID(hop.first_observed_run_id),
        last_observed_at=hop.last_observed_at,
        last_observed_run_id=UUID(hop.last_observed_run_id),
        collector=hop.collector,
        collection_method=hop.collection_method,
        last_run_status=hop.last_run_status,
    )


def _access_basis(answer: AccessExplanationResponse, newer_basis: str) -> dict[str, Any]:
    return {
        "snapshot_id": answer.basis.token,
        "native_kind": "adg.collection_basis",
        "as_of": _instant(answer.basis.latest_activity_at),
        "newer_basis": newer_basis,
        "collection_runs": [],
    }


def access_document(
    answer: AccessExplanationResponse,
    *,
    coverage: CoverageReport | None,
    newer_basis: str,
    evaluated_at: dt.datetime,
    dataset: Mapping[str, str] | None,
) -> dict[str, Any]:
    """``GET /api/v1/access/explain`` as ``adg.access_explanation``.

    ``coverage`` is the coverage report of the scopes the answer reads
    (``/collection/coverage?resource=``'s relevant report), or None for a caller who may not
    read collection status: coverage is then ``unknown`` and no scope is named. Coverage is
    complete only when that report says so (``CoverageReport.complete``): an expected collector
    kind that never reported is a scope and a gap of its own.
    """
    token = answer.basis.token
    verdict = answer.verdict
    status, polarity = mapped(OUTCOMES, verdict.outcome, "AccessOutcome")
    edges = {edge.id: edge for edge in answer.graph.edges}
    nodes = {node.id: node for node in answer.graph.nodes}
    evidence = {hop.edge_id: hop for hop in answer.evidence}
    contributing = {
        edge_id
        for path in answer.paths
        if mapped(CONTRIBUTES, path.effect, "PathEffect")
        for edge_id in path.edges
    }
    scope_list = list(coverage.scopes) if coverage is not None else []
    missing_kinds = list(coverage.missing_kinds) if coverage is not None else []
    by_collector: dict[str, list[ScopeCoverage]] = {}
    for scope in scope_list:
        by_collector.setdefault(scope.collector, []).append(scope)

    observations: list[dict[str, Any]] = []
    observation_of: dict[str, str] = {}
    for index, hop in enumerate(answer.evidence):
        if mapped(HOP_BASES, hop.basis, "HopEvidenceView.basis") != "observed":
            continue
        observation_id = f"edge.{index}"
        observation_of[hop.edge_id] = observation_id
        matches = by_collector.get(hop.collector or "", [])
        # One scope per collector among those an answer reads; anything else is not assessed.
        freshness = _not_assessed()
        if len(matches) == 1:
            age = matches[0].evidence
            state = mapped(FRESHNESS, age, "EvidenceAge")
            freshness = {
                "native_value": age.value,
                "native_vocabulary": "EvidenceAge",
                "state": state,
                "basis": None if state == "not_assessed" else "run_relative",
            }
        observations.append(
            {
                "observation_id": observation_id,
                "visibility": "visible",
                "ref": observation_ref(_record(hop), snapshot_id=token),
                "role": hop.record,
                "stance": "supports" if hop.edge_id in contributing else "neutral",
                "freshness": freshness,
                "resolution": _resolution(),
                "first_observed_at": _instant(hop.first_observed_at),
                "last_observed_at": _instant(hop.last_observed_at),
            }
        )

    paths = []
    for path in answer.paths:
        hops = []
        for position, edge_id in enumerate(path.edges):
            edge = mapped(edges, edge_id, "ExplanationEdgeView.id")
            hop = mapped(evidence, edge_id, "HopEvidenceView.edge_id")
            source = mapped(nodes, edge.source, "ExplanationNodeView.id")
            target = mapped(nodes, edge.target, "ExplanationNodeView.id")
            hops.append(
                {
                    "position": position,
                    "relation": edge.kind.value,
                    "from": _ref(dataset, source.kind.value, source.key),
                    "to": _ref(dataset, target.kind.value, target.key),
                    "basis": mapped(HOP_BASES, hop.basis, "HopEvidenceView.basis"),
                    "native_basis": hop.basis,
                    "observation_ids": [observation_of[edge_id]]
                    if edge_id in observation_of
                    else [],
                }
            )
        paths.append(
            {
                "path_id": path.id,
                "native_kind": path.relation.value,
                "native_role": path.effect.value,
                "contributes": mapped(CONTRIBUTES, path.effect, "PathEffect"),
                "hops": hops,
            }
        )

    reasons: list[dict[str, str]] = []
    gaps: list[dict[str, Any]] = []
    investigation = answer.investigation
    for question in investigation.open_questions if investigation else ():
        kind = mapped(GAP_KINDS, question.state, "EvidenceState")
        affects = mapped(AFFECTS, question.impact, "ConclusionImpact")
        if question.state in SETTLED_STATES:
            if affects == "none":
                reasons.append({"native_code": question.condition, "text": question.message})
                continue
            code = f"{question.state.value}:{question.condition}"
        else:
            code = question.condition
        gaps.append(_gap(kind, code, affects, question.message))
    truncated = not answer.complete or bool(answer.truncation)
    if investigation is not None and not investigation.routes_complete:
        truncated = True
    if truncated:
        # The verdict reads whole ACLs; only the listing of routes was cut short.
        gaps.append(
            _gap(
                "truncated",
                ",".join(answer.truncation) or "incomplete",
                "extent",
                "More routes to these rights exist than this explanation lists.",
            )
        )
    for scope in scope_list:
        if not scope.is_complete:
            stale = scope.evidence is EvidenceAge.STALE
            gaps.append(
                _gap(
                    "stale" if stale else "incomplete_collection",
                    scope.state.value,
                    "unknown",
                    scope.sentence,
                )
            )
    for absent in missing_kinds:
        gaps.append(
            _gap(
                "incomplete_collection",
                f"{absent.state.value}:{absent.collector}",
                "unknown",
                absent.sentence,
            )
        )

    scope_views = [
        {
            "native_value": scope.state.value,
            "native_vocabulary": "ScopeState",
            "scope": scope.label,
            "state": mapped(SCOPE_STATES, scope.state, "ScopeState"),
            "could_change_answer": not scope.is_complete,
        }
        for scope in scope_list
    ] + [
        {
            "native_value": absent.state.value,
            "native_vocabulary": "KindState",
            "scope": absent.collector,
            "state": "unknown",
            "could_change_answer": True,
        }
        for absent in missing_kinds
    ]
    if truncated:
        coverage_state = "incomplete"
    elif coverage is None or not coverage.scopes:
        # Not consulted (the caller may not read collection status, or the runs moved past
        # the answer's basis), or no collector has reported a scope this answer reads.
        coverage_state = "unknown"
    elif coverage.complete:  # the engine's own verdict, never upgraded past
        coverage_state = "complete"
    else:
        coverage_state = "incomplete"
    if polarity == "negative" and coverage_state != "complete":
        # R3: a partial read that finds no grant is not "known absent". A mapping rule, not
        # the R5 downgrade, which stays for answers the engine itself contradicts.
        status, polarity = "undetermined", None
        reasons.append({"native_code": f"coverage:{coverage_state}", "text": NOT_SETTLED_TEXT})

    next_steps: list[dict[str, Any]] = [
        {
            "native_code": step.code.value,
            "kind": mapped(NEXT_STEPS, step.code, "NextStepCode"),
            "path": None,
            "observation_ids": [],
        }
        for step in (investigation.next_steps if investigation else ())
    ]
    related = [_ref(dataset, "ntfs_resource", answer.resource.key)]
    if answer.share is not None:
        related.append(_ref(dataset, "smb_share", answer.share.key))
    return _document(
        kind="adg.access_explanation",
        native_path="/api/v1/access/explain",
        subject=_ref(dataset, "principal", answer.subject.key),
        related=related,
        basis=_access_basis(answer, newer_basis),
        determination=_determination(
            verdict.outcome.value,
            "AccessOutcome",
            status,
            polarity,
            verdict.reason,
            direction=mapped(DIRECTIONS, verdict.certainty, "AccessCertainty"),
            native_direction=verdict.certainty.value,
            reasons=reasons,
        ),
        coverage={
            "native_value": "complete" if answer.complete else "incomplete",
            "native_vocabulary": "AccessExplanationResponse.complete",
            "state": coverage_state,
            "truncated": truncated,
            "truncation_native": ",".join(answer.truncation) or None,
            "scopes": scope_views,
        },
        # The observations are those of the listed paths: cut short with them.
        observations=_section(observations, "partial" if truncated else "complete"),
        paths=_section(paths, "partial" if truncated else "complete"),
        gaps=_section(gaps),
        # Remediation can act on this subject and is not listed (as ruling 6 for governance).
        permitted_actions=_actions(evaluated_at, next_steps=next_steps, list_state="partial"),
    )


def ambiguous_access_document(
    identifier: str,
    candidates: Sequence[Mapping[str, Any]],
    *,
    token: str,
    as_of: dt.datetime | None,
    evaluated_at: dt.datetime,
    dataset: Mapping[str, str] | None,
) -> dict[str, Any]:
    """A bare SID several hosts share, explained rather than refused (design §6.1).

    The native route answers 409 with the candidates; this answers 200 and lists them. No
    access was computed, so every section is ``partial`` and empty: absence proves nothing.
    """
    if len(candidates) < 2:  # resolve_principal answers 409 only for two or more
        mapped({}, len(candidates), "PrincipalResolution.candidates")
    refs = [_ref(dataset, "principal", str(candidate["key"])) for candidate in candidates]
    return _document(
        kind="adg.access_explanation",
        native_path="/api/v1/access/explain",
        subject=_ref(dataset, "principal", identifier),
        subject_resolution={
            "native_value": "ambiguous",
            "native_vocabulary": "PrincipalResolution",
            "state": "ambiguous",
            "candidate_count": len(refs),
            "candidates": refs,
        },
        basis={
            "snapshot_id": token,
            "native_kind": "adg.collection_basis",
            "as_of": _instant(as_of),
            "newer_basis": NEWER_BASIS_OF_A_LIVE_ANSWER,
            "collection_runs": [],
        },
        determination=_determination(
            "ambiguous_subject",
            "PrincipalResolution",
            "undetermined",
            None,
            f"{identifier} names {len(refs)} identities; add the host to ask about one.",
        ),
        coverage={
            "native_value": None,
            "native_vocabulary": None,
            "state": "unknown",
            "truncated": False,
            "truncation_native": None,
            "scopes": [],
        },
        observations=_section([], "partial"),
        paths=_section([], "partial"),
        gaps=_section(
            [
                _gap(
                    "ambiguous",
                    "ambiguous_subject",
                    "conclusion",
                    "A BUILTIN SID is identical on every Windows computer; it names a group "
                    "only together with its host.",
                )
            ]
        ),
        permitted_actions=_actions(evaluated_at),
    )


# --- adg.risk_finding -------------------------------------------------------------------------


def risk_document(
    detail: FindingDetailView,
    evaluation: EvaluationBasis | None,
    *,
    current_token: str,
    evaluated_at: dt.datetime,
    dataset: Mapping[str, str] | None,
) -> dict[str, Any]:
    """``GET /api/v1/risks/findings/{key}`` as ``adg.risk_finding``.

    ``evaluation`` is the pass that last decided the finding (its latest event). A finding
    exists only where a rule fired, so the rule list is ``partial``; a resolved finding is
    a settled negative only when that pass covered everything and skipped no rule.
    """
    finding = detail.finding
    outcome, polarity = mapped(FINDING_STATUSES, finding.status, "RiskFindingStatus")
    last = detail.events[-1] if detail.events else None
    token = None if evaluation is None else evaluation.basis_token
    newer_basis = "unknown" if token is None else "none" if token == current_token else "exists"

    gaps: list[dict[str, Any]] = []
    if evaluation is None:
        state, truncated = "unknown", False
    else:
        truncated = evaluation.truncation is not None
        state = "complete" if evaluation.complete and not truncated else "incomplete"
        if truncated:
            gaps.append(_gap("truncated", "truncation", "unknown", None))
        elif not evaluation.complete:
            gaps.append(_gap("incomplete_collection", "scope_complete", "unknown", None))
        gaps += [
            _gap(
                "missing",
                f"rules_skipped:{rule}",
                "unknown",
                f"Rule {rule} did not run in this pass; anything it would find is not here.",
            )
            for rule in evaluation.rules_skipped
        ]
    settled = polarity == "positive" or (state == "complete" and not gaps)
    observations = [
        {
            "observation_id": f"evidence.{index}",
            "visibility": "visible",
            "ref": {
                "application": "adg",
                "kind": "observation",
                "native_kind": item.kind,
                "id": item.key,
                "path": None,
                "sha256": None,
                "observed_at": None,
                "knowledge": {"state": "known", "native_state": None},
                "coverage": None,
                "provenance": None,
            },
            "role": "finding_evidence",
            "stance": "supports" if polarity == "positive" else "neutral",
            "freshness": _not_assessed(),
            "resolution": _resolution(),
            "first_observed_at": None,
            "last_observed_at": None,
        }
        for index, item in enumerate(detail.evidence)
    ]
    reasons = [
        {"native_code": f"confidence:{finding.confidence}", "text": text}
        for text in finding.qualifiers
    ]
    return _document(
        kind="adg.risk_finding",
        native_path=f"/api/v1/risks/findings/{finding.key}",
        subject=_ref(dataset, "risk_finding", finding.key),
        basis={
            "snapshot_id": token,
            "native_kind": "adg.collection_basis",
            "as_of": None if evaluation is None else _instant(evaluation.completed_at),
            "newer_basis": newer_basis,
            "collection_runs": [],
        },
        determination=_determination(
            finding.status,
            "RiskFindingStatus",
            "determined" if settled else "undetermined",
            polarity if settled else None,
            finding.title,
            reasons=reasons,
            computed_at=finding.last_evaluated_at,
        ),
        coverage={
            "native_value": None if evaluation is None else str(evaluation.complete).lower(),
            "native_vocabulary": None if evaluation is None else "risk_evaluations.scope_complete",
            "state": state,
            "truncated": truncated,
            "truncation_native": None if evaluation is None else evaluation.truncation,
            "scopes": [],
        },
        observations=_section(observations),
        rules=_section(
            [
                {
                    "rule_id": finding.rule_id,
                    "rule_version": None if last is None else last.rule_version,
                    "policy": None,
                    "outcome": outcome,
                    "native_outcome": finding.status,
                    "native_severity": finding.severity,
                    "conditions": [],
                    "explanation": detail.rule.detects,
                    "evaluated_at": _instant(finding.last_evaluated_at),
                    "run_id": None if last is None else str(last.evaluation_id),
                }
            ],
            "partial",
        ),
        gaps=_section(gaps),
        # A remediation plan can cite this finding; that command is not listed (ruling 6).
        permitted_actions=_actions(evaluated_at, list_state="partial"),
    )


# --- adg.governance_item ----------------------------------------------------------------------


def decide_action(
    settings: Any,
    caller: AuthenticatedPrincipal,
    campaign: ReviewCampaign,
    item_id: UUID,
    answer_refusal: str | None,
) -> dict[str, Any]:
    """The ``decide`` command for one item, as the command would answer this caller now.

    In the command's own order: the demo guard (403 ``demo_only``, before authentication),
    the route's capability (403), the campaign state (409), the assignment (403). Each
    refusal carries the error code the command answers with as its native code.
    """
    refusal: tuple[str, str] | None = None
    if demo_refusal(settings, "POST", DECIDE_TEMPLATE) is not None:
        refusal = ("demo_read_only", DEMO_ONLY_STATUS)
    elif not caller.can(DECIDE_CAPABILITY):
        refusal = ("missing_permission", "forbidden")
    elif not campaign.accepts_decisions:
        refusal = ("state_not_eligible", "conflict")
    elif answer_refusal is not None:
        refusal = ("missing_permission", "forbidden")
    return {
        "action": "decide",
        "method": "POST",
        "path": DECIDE_TEMPLATE.format(item_id=item_id),
        "permitted": refusal is None,
        "refusal": None if refusal is None else {"code": refusal[0], "native_code": refusal[1]},
    }


def governance_document(
    detail: ItemDetailResponse,
    *,
    decide: dict[str, Any],
    audit: Mapping[UUID, GovernanceEvent],
    evaluated_at: dt.datetime,
    dataset: Mapping[str, str] | None,
) -> dict[str, Any]:
    """``GET /api/v1/governance/items/{item_id}`` as ``adg.governance_item``.

    The determination is the reviewer's decision, a human answer rather than an evidence
    claim, so it has no polarity. The basis is the frozen evidence the item is about; drift
    says whether the estate has since moved under it.
    """
    item, drift = detail.item, detail.drift
    currency, newer_basis, moved = mapped(DRIFT, drift.verdict, "DriftVerdict")
    changed = {change.ace_key for change in drift.changes}
    status = mapped(ITEM_STATUSES, item.status, "ReviewItemStatus")
    current = next((d for d in detail.decisions if d.decision_id == item.current_decision_id), None)
    if status == "determined" and current is None:
        mapped({}, item.current_decision_id, "ItemView.current_decision_id")

    observations = []
    unknown: list[str] = []
    stale: list[str] = []
    for index, grant in enumerate(item.grants):
        observation_id = f"grant.{index}"
        knowledge = mapped(KNOWLEDGE, grant.certainty, "Certainty")
        freshness_state = moved
        if moved == "stale" and grant.ace_key not in changed:
            freshness_state = "current"  # the item drifted, this entry did not
        if knowledge == "unknown":
            unknown.append(observation_id)
        if freshness_state == "stale":
            stale.append(observation_id)
        observations.append(
            {
                "observation_id": observation_id,
                "visibility": "visible",
                "ref": {
                    "application": "adg",
                    "kind": "observation",
                    "native_kind": "review_grant",
                    "id": grant.ace_key,
                    "path": None,
                    "sha256": None,
                    "observed_at": _instant(grant.last_confirmed_at),
                    "knowledge": {"state": knowledge, "native_state": grant.certainty},
                    "coverage": None,
                    "provenance": None,
                },
                "role": "frozen_grant",
                "stance": "neutral",
                "freshness": {
                    "native_value": drift.verdict,
                    "native_vocabulary": "DriftVerdict",
                    "state": freshness_state,
                    "basis": None if freshness_state == "not_assessed" else "newer_snapshot",
                },
                "resolution": _resolution(),
                "first_observed_at": _instant(grant.observed_from),
                "last_observed_at": _instant(grant.last_confirmed_at),
            }
        )
    gaps = []
    if unknown:
        gaps.append(_gap("missing", "certainty:unobserved", "unknown", None, unknown))
    if stale:
        gaps.append(_gap("stale", f"drift:{drift.verdict}", "unknown", drift.summary, stale))

    history = []
    for decision in detail.decisions:
        event = audit.get(decision.decision_id)
        history.append(
            {
                "decision_id": str(decision.decision_id),
                "native_kind": "adg.review_decision",
                "native_outcome": decision.decision,
                "decided_at": _instant(decision.decided_at),
                "actor": {"kind": "user", "id": decision.decided_by_subject},
                "standing": mapped(
                    STANDING,
                    (decision.current, decision.superseded_by_decision_id is not None),
                    "DecisionView.current",
                ),
                "basis_currency": currency,
                "native_validity": drift.verdict,
                "superseded_by": None
                if decision.superseded_by_decision_id is None
                else str(decision.superseded_by_decision_id),
                "evidence_basis": {
                    "native_kind": "adg.review_item_evidence_digest",
                    "value": item.evidence_digest,
                },
                "audit": None
                if event is None
                else audit_event_ref(
                    event.event_id, event.digest, event.occurred_at, event.campaign_id
                ),
            }
        )

    native = item.status if current is None else current.decision
    return _document(
        kind="adg.governance_item",
        native_path=f"/api/v1/governance/items/{item.item_id}",
        subject=_ref(dataset, "review_item", str(item.item_id)),
        related=[
            _ref(dataset, "principal", item.principal_key),
            _ref(dataset, item.target_kind, item.target_key),
        ],
        basis={
            "snapshot_id": item.evidence_digest,
            "native_kind": "adg.review_item_evidence_digest",
            "as_of": _instant(item.created_at),
            "newer_basis": newer_basis,
            "collection_runs": [],
        },
        determination=_determination(
            native,
            "ReviewItemStatus" if current is None else "DecisionKind",
            status,
            None,
            "Not yet decided." if current is None else f"Decided: {current.decision}.",
            computed_at=item.decided_at,
        ),
        coverage={
            "native_value": None,
            "native_vocabulary": None,
            "state": "not_applicable",
            "truncated": False,
            "truncation_native": None,
            "scopes": [],
        },
        observations=_section(observations),
        gaps=_section(gaps),
        history=_section(history),
        # Only decide is listed; the item's other command (remediation) is not.
        permitted_actions=_actions(evaluated_at, [decide], list_state="partial"),
    )


# --- the list coverage marker (design §9.1) ---------------------------------------------------


def coverage_marker(health: CollectionHealth) -> dict[str, Any]:
    """C19 ``$defs/coverage`` for a list of collected state."""
    return {
        "native_value": health.value,
        "native_vocabulary": "CollectionHealth",
        "state": mapped(HEALTH, health, "CollectionHealth"),
        "truncated": False,
        "truncation_native": None,
        "scopes": [],
    }


async def list_coverage(
    session: AsyncSession, caller: AuthenticatedPrincipal
) -> dict[str, Any] | None:
    """The marker for a list: ``/collection/status``'s health, from the same runs. Called by
    each list route after its own validation, so a refused request reads nothing.

    None for a caller who may not read collection status (``collectors:read``): the list
    then says nothing about coverage rather than something that route withholds.
    """
    if not caller.can(Capability.COLLECTORS_READ):
        return None
    latest = await IngestionService(session).latest_run_per_scope()
    status = assess_collection(
        CollectorCoverage(
            collector=item.collector,
            status=item.status,
            started_at=item.started_at,
            completed_at=item.completed_at,
            error_count=item.error_count,
            target=item.target,
            downgrade_reason=item.downgrade_reason,
        )
        for item in latest
    )
    return coverage_marker(status.health)


#: The list member: C19 ``$defs/coverage``, the one field B16 adds to existing bodies.
ListCoverageField = Annotated[
    dict[str, Any] | None,
    WithJsonSchema(
        {"anyOf": [{"$ref": "urn:ebm:contracts:explanation:1#/$defs/coverage"}, {"type": "null"}]}
    ),
    Field(
        description=(
            "Whether the collection behind this list is complete (ebm.explanation/1 "
            "coverage, from /api/v1/collection/status): unknown before anything was "
            "collected, so an empty list is never read as none exist. Null for a caller "
            "without collectors:read."
        )
    ),
]
