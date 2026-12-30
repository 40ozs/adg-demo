"""C19 ``ebm.explanation/1`` (B16): the vendored schema, the mapping, and the routes.

Hermetic: the native answers are built in memory and the routes run against a stub database
with the native calls replaced. What needs a real estate -- the seeded dataset producing no
downgrade, the hint agreeing with real decisions per persona -- is in
``tests/db/test_ebm_explanations_db.py``.
"""

from __future__ import annotations

import dataclasses
import datetime as dt
import json
import logging
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.dialects import postgresql

from app import build_info
from app.access_engine import (
    AccessCertainty,
    AccessOutcome,
    ConclusionImpact,
    EdgeKind,
    EvidenceState,
    NextStepCode,
    NodeKind,
    PathEffect,
    PathRelation,
)
from app.api import ebm_explanations as ex
from app.api import explanations
from app.api import governance as governance_api
from app.api import risks as risks_api
from app.api.access import (
    AccessExplanationResponse,
    CausalPathView,
    ExplanationEdgeView,
    ExplanationGraphView,
    ExplanationNodeView,
    HopEvidenceView,
    InvestigationView,
    NextStepView,
    OpenQuestionView,
    ResourceRef,
    VerdictView,
)
from app.api.caching import BasisView, CacheValidator
from app.api.ebm import c15_dataset, info_document
from app.api.ebm_views import NULL_DATASET_REASON, dataset_ref
from app.api.governance import (
    DecisionView,
    DriftView,
    GrantChangeView,
    GrantView,
    ItemDetailResponse,
    ItemView,
)
from app.api.graph import PrincipalSummary
from app.api.risks import (
    EvidenceRecordView,
    FindingDetailView,
    FindingEventView,
    FindingSummaryView,
    RuleConfigView,
)
from app.auth.principal import AuthenticatedPrincipal
from app.auth.roles import ACTIVE_ROLES, Capability, Role, capabilities_for
from app.config import Settings, build_settings
from app.contracts.ebm import lock, schemas
from app.demo.genesee_press import canon as canon_module
from app.demo.genesee_press import vendor
from app.demo.genesee_press.canon import build_canon, recorded_pairs
from app.demo.genesee_press.scenarios import investigations
from app.demo_mode.datasets import CANONICAL_DATASET
from app.domain.basis import CollectionBasis
from app.domain.collection import CollectionHealth
from app.domain.coverage import (
    CoverageReport,
    EvidenceAge,
    KindCoverage,
    KindState,
    ScopeCoverage,
    ScopeState,
)
from app.domain.governance import ReviewItemStatus
from app.domain.observation import CollectorKind
from app.governance.drift import DriftVerdict
from app.governance.model import CampaignStatus
from app.governance.repository import decision_events_statement
from app.history.model import Certainty
from app.main import create_app
from app.models.schema import RiskFindingStatus
from app.repositories.risk import EvaluationBasis, evaluation_statement
from tests.api.test_authorization import ROUTE_CAPABILITIES
from tests.conftest import SessionStubDatabase, StubDatabase
from tests.contracts import test_ebm_contracts as contracts
from tests.support.auth import token_for_roles
from tests.support.ebm import errors

AT = dt.datetime(2026, 10, 1, 6, 0, tzinfo=dt.UTC)
NOW = dt.datetime(2026, 12, 3, 12, 0, tzinfo=dt.UTC)
#: The C15 dataset of a demo of the canonical dataset (a non-null C3).
DATASET = dataset_ref(vendor.lock())
SID = "S-1-5-21-1004336348-1177238915-682003330-1101"
GROUP = "S-1-5-21-1004336348-1177238915-682003330-2201"
RESOURCE = r"\\gp-eng-fs01\engineering\projects\apollo"
RUN = "00000000-0000-4000-8000-000000000001"
AD = "active_directory"
KINDS = {"adg.access_explanation", "adg.risk_finding", "adg.governance_item"}
EXAMPLES = Path(__file__).resolve().parents[2] / "vendor" / "ebm-contracts" / "examples"


@pytest.fixture
def production() -> Settings:
    return build_settings(environment="development", log_format="text")


@pytest.fixture
def hosted_demo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Settings:
    """A LIVE_READ_ONLY release, as ``test_ebm_contracts`` builds one."""
    monkeypatch.setattr(build_info, "source_revision", lambda: contracts.SOURCE)
    record = contracts._write_record(tmp_path / "demo-release.json")
    return contracts._demo_settings(CANONICAL_DATASET, record)


def _valid(document: dict[str, Any]) -> dict[str, Any]:
    problems = errors("explanation", document)
    assert not problems, problems
    return document


# --- ADG-1: the vendored contract -------------------------------------------------------------


class TestTheVendoredContract:
    def test_the_explanation_schema_is_locked_at_1_2_0(self) -> None:
        assert lock()["version"] == "1.2.0"
        assert "explanation.schema.json" in lock()["files"]
        assert schemas()["explanation"]["$id"] == "urn:ebm:contracts:explanation:1"

    def test_the_adg_examples_name_the_kinds_adg_serves(self) -> None:
        kinds = set()
        for path in sorted((EXAMPLES / "valid").glob("explanation--*.json")):
            document = json.loads(path.read_text(encoding="utf-8"))
            if document["application"] == "adg":
                assert not errors("explanation", document), path.name
                kinds.add(document["determination_kind"])
        assert kinds and kinds <= KINDS

    def test_every_invalid_example_is_refused(self) -> None:
        invalid = sorted((EXAMPLES / "invalid").glob("explanation--*.json"))
        assert invalid
        for path in invalid:
            document = json.loads(path.read_text(encoding="utf-8"))
            assert errors("explanation", document), path.name


# --- the mapping tables (R2) ------------------------------------------------------------------


TABLES = [
    (ex.OUTCOMES, AccessOutcome),
    (ex.DIRECTIONS, AccessCertainty),
    (ex.GAP_KINDS, EvidenceState),
    (ex.AFFECTS, ConclusionImpact),
    (ex.NEXT_STEPS, NextStepCode),
    (ex.CONTRIBUTES, PathEffect),
    (ex.SCOPE_STATES, ScopeState),
    (ex.FRESHNESS, EvidenceAge),
    (ex.HEALTH, CollectionHealth),
    (ex.FINDING_STATUSES, RiskFindingStatus),
    (ex.DRIFT, DriftVerdict),
    (ex.KNOWLEDGE, Certainty),
    (ex.ITEM_STATUSES, ReviewItemStatus),
]


@pytest.mark.parametrize(("table", "vocabulary"), TABLES, ids=lambda v: getattr(v, "__name__", ""))
def test_every_native_value_has_exactly_one_row(table: dict[str, Any], vocabulary: Any) -> None:
    """A table row per native value, and no row for a value ADG does not have."""
    assert set(table) == {member.value for member in vocabulary}


def test_hop_bases_cover_the_native_literal() -> None:
    literal = HopEvidenceView.model_fields["basis"].annotation
    assert set(ex.HOP_BASES) == set(literal.__args__)  # type: ignore[union-attr]


def test_an_unmapped_value_is_refused_and_logged(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.ERROR, logger="adg.api"), pytest.raises(ex.Unmapped):
        ex.mapped(ex.OUTCOMES, "maybe", "AccessOutcome")
    [record] = [r for r in caplog.records if r.getMessage() == "explanation.refused"]
    assert record.vocabulary == "AccessOutcome"  # type: ignore[attr-defined]
    assert record.native_value == "maybe"  # type: ignore[attr-defined]


def test_downgrade_text_and_reasons_fit_safe_text() -> None:
    for text in (ex.DOWNGRADE_TEXT, ex.NOT_SETTLED_TEXT):
        assert len(text) <= 2000


# --- native answers, built in memory ----------------------------------------------------------


def _basis(token: str = "basis-1") -> BasisView:
    return BasisView(
        token=token,
        runs=3,
        latest_run_id=RUN,
        latest_activity_at=AT,
        observations_applied=10,
        batches_received=3,
        is_empty=False,
    )


def _hop(edge_id: str, basis: str, record: str | None, collector: str | None) -> HopEvidenceView:
    if basis != "observed":
        return HopEvidenceView(edge_id=edge_id, basis=basis)  # type: ignore[arg-type]
    return HopEvidenceView(
        edge_id=edge_id,
        basis="observed",
        record=record,  # type: ignore[arg-type]
        record_key=f"{edge_id}-key",
        source_key="gp-collector",
        first_observed_at=AT,
        first_observed_run_id=RUN,
        last_observed_at=AT,
        last_observed_run_id=RUN,
        collector=collector,
        collection_method="full",
        last_run_status="succeeded",
    )


def access_answer(
    outcome: AccessOutcome = AccessOutcome.GRANTED,
    *,
    complete: bool = True,
    questions: tuple[OpenQuestionView, ...] = (),
    steps: tuple[NextStepView, ...] = (),
    effect: PathEffect = PathEffect.CONTRIBUTES,
) -> AccessExplanationResponse:
    """Alice reaches the Apollo folder through one group and one NTFS entry."""
    granted = outcome is AccessOutcome.GRANTED
    nodes = [
        ExplanationNodeView(id="n0", kind=NodeKind.PRINCIPAL, key=SID),
        ExplanationNodeView(id="n1", kind=NodeKind.GROUP, key=GROUP),
        ExplanationNodeView(id="n2", kind=NodeKind.NTFS_ACE, key="ace-1"),
        ExplanationNodeView(id="n3", kind=NodeKind.RESOURCE, key=RESOURCE),
    ]
    edges = [
        ExplanationEdgeView(
            id="e0", kind=EdgeKind.MEMBERSHIP, source="n0", target="n1", removable=True
        ),
        ExplanationEdgeView(
            id="e1", kind=EdgeKind.TRUSTEE, source="n1", target="n2", removable=True
        ),
        ExplanationEdgeView(id="e2", kind=EdgeKind.GRANT, source="n2", target="n3", removable=True),
    ]
    paths = [
        CausalPathView.model_construct(
            id="p0",
            layer="ntfs",
            relation=PathRelation.GRANT,
            effect=effect,
            nodes=["n0", "n1", "n2", "n3"],
            edges=["e0", "e1", "e2"],
        )
    ]
    return AccessExplanationResponse.model_construct(
        basis=_basis(),
        subject=PrincipalSummary(key=SID, sid=SID, resolved=True),
        resource=ResourceRef(key=RESOURCE, observed=True),
        share=None,
        access_path="remote_smb",
        verdict=VerdictView.model_construct(
            outcome=outcome,
            reason="Alice can modify this folder." if granted else "No entry grants Alice.",
            certainty=AccessCertainty.AT_LEAST if granted else AccessCertainty.CERTAIN,
        ),
        graph=ExplanationGraphView(nodes=nodes if granted else [], edges=edges if granted else []),
        paths=paths if granted else [],
        evidence=[
            _hop("e0", "observed", "membership_edge", AD),
            _hop("e1", "unrecorded", None, None),
            _hop("e2", "observed", "ntfs_ace", "ntfs"),
        ]
        if granted
        else [],
        investigation=InvestigationView.model_construct(
            open_questions=list(questions),
            next_steps=list(steps),
            routes_complete=True,
        ),
        complete=complete,
        truncation=[] if complete else ["max_paths"],
    )


def scope(
    collector: str,
    state: ScopeState = ScopeState.COLLECTED,
    evidence: EvidenceAge = EvidenceAge.CURRENT,
) -> ScopeCoverage:
    return ScopeCoverage(
        collector=collector,
        target=None if collector == AD else "gp-eng-fs01",
        state=state,
        evidence=evidence,
        attempted_at=AT,
        evidence_collected_at=AT,
        observations=5,
        failure_codes=(),
        shortfall=None,
    )


COMPLETE_SCOPES = (scope(AD), scope("ntfs"), scope("smb"))


def question(
    state: EvidenceState, impact: ConclusionImpact, condition: str = "unresolved_trustee"
) -> OpenQuestionView:
    return OpenQuestionView(
        condition=condition,
        message=f"A {state.value} question.",
        state=state,
        impact=impact,
        may_overstate=False,
        may_understate=True,
    )


def _gap_of(affects: str) -> dict[str, Any]:
    return {
        "gap_kind": "missing",
        "native_code": "injected",
        "affects": affects,
        "observation_ids": [],
        "path_ids": [],
        "explanation": None,
    }


SERVER = "gp-eng-fs01"
#: A failed scan of another server: in the estate's report, never in an Apollo answer's.
ELSEWHERE = dataclasses.replace(scope("ntfs", ScopeState.FAILED), target="gp-fs-03")


def report(scopes: Any, missing: tuple[str, ...] = ()) -> CoverageReport:
    """The estate's report, shaped as ``assess_coverage`` builds it (review D1).

    ``scopes`` are the resource server's and the directory's; ``ELSEWHERE`` is added. One kind
    per ``CollectorKind`` plus the expected ones: REPORTED where a scope exists, NOT_COLLECTED
    for ``missing`` (expected, never reported), NOT_CONFIGURED otherwise.
    """
    estate = (*scopes, ELSEWHERE)
    kinds = []
    for name in sorted({*(kind.value for kind in CollectorKind), *missing}):
        mine = [item for item in estate if item.collector == name]
        state = (
            KindState.REPORTED
            if mine
            else KindState.NOT_COLLECTED
            if name in missing
            else KindState.NOT_CONFIGURED
        )
        kinds.append(
            KindCoverage(
                collector=name,
                expected=name in missing or bool(mine),
                state=state,
                scopes=len(mine),
                collected=sum(1 for item in mine if item.is_complete),
            )
        )
    return CoverageReport(scopes=estate, kinds=tuple(kinds))


def access(
    answer: AccessExplanationResponse,
    scopes: Any = COMPLETE_SCOPES,
    missing: tuple[str, ...] = (),
) -> dict[str, Any]:
    coverage = None if scopes is None else report(scopes, missing).for_server(SERVER)
    return _valid(
        ex.access_document(
            answer, coverage=coverage, newer_basis="none", evaluated_at=NOW, dataset=DATASET
        )
    )


# --- adg.access_explanation -------------------------------------------------------------------


class TestAccessExplanation:
    def test_a_grant_through_a_group(self) -> None:
        document = access(access_answer())
        determination = document["determination"]
        assert (determination["status"], determination["polarity"]) == ("determined", "positive")
        assert (determination["native_value"], determination["direction"]) == (
            "granted",
            "at_least",
        )
        assert document["basis"]["snapshot_id"] == "basis-1"
        assert document["coverage"]["state"] == "complete"
        [path] = document["paths"]["items"]
        assert [hop["basis"] for hop in path["hops"]] == ["observed", "unrecorded", "observed"]
        observations = document["observations"]["items"]
        assert [item["observation_id"] for item in observations] == ["edge.0", "edge.2"]
        assert all(item["ref"]["provenance"]["snapshot_id"] == "basis-1" for item in observations)
        assert {item["stance"] for item in observations} == {"supports"}
        assert {item["freshness"]["state"] for item in observations} == {"current"}

    def test_a_redundant_path_supports_nothing(self) -> None:
        document = access(access_answer(effect=PathEffect.REDUNDANT))
        assert document["paths"]["items"][0]["contributes"] is False
        assert {item["stance"] for item in document["observations"]["items"]} == {"neutral"}

    def test_no_grant_over_complete_coverage_is_a_settled_negative(self) -> None:
        document = access(access_answer(AccessOutcome.NO_GRANT))
        determination = document["determination"]
        assert (determination["status"], determination["polarity"]) == ("determined", "negative")

    @pytest.mark.parametrize(
        ("scopes", "state"),
        [
            ((scope(AD), scope("ntfs", ScopeState.PARTIAL)), "incomplete"),
            ((scope(AD), scope("ntfs", ScopeState.FAILED, EvidenceAge.STALE)), "incomplete"),
            ((scope(AD, ScopeState.UNAVAILABLE, EvidenceAge.NONE),), "incomplete"),
            ((), "unknown"),
            (None, "unknown"),
        ],
        ids=["partial", "failed", "unavailable", "no-scope", "not-readable"],
    )
    def test_no_grant_over_anything_less_is_not_settled(self, scopes: Any, state: str) -> None:
        """R3: a partial read that finds no grant is not known absent."""
        document = access(access_answer(AccessOutcome.NO_GRANT), scopes)
        determination = document["determination"]
        assert (determination["status"], determination["polarity"]) == ("undetermined", None)
        assert determination["native_value"] == "no_grant"
        assert document["coverage"]["state"] == state
        # By mapping (R3), not by the R5 downgrade: the reason says why, no downgrade gap.
        assert determination["reasons"][-1]["native_code"].startswith("coverage:")
        assert ex.DOWNGRADE_TEXT not in [
            g["explanation"] for g in document["evidence_gaps"]["items"]
        ]

    def test_a_truncated_negative_is_not_settled(self) -> None:
        """T-R5: an injected no_grant with complete false."""
        document = access(access_answer(AccessOutcome.NO_GRANT, complete=False))
        determination = document["determination"]
        assert (determination["status"], determination["native_value"]) == (
            "undetermined",
            "no_grant",
        )
        assert document["coverage"]["truncated"] is True

    def test_an_engine_contradiction_is_downgraded(self, caplog: pytest.LogCaptureFixture) -> None:
        """R5: no_grant, complete, with an open question the conclusion rests on."""
        answer = access_answer(
            AccessOutcome.NO_GRANT,
            questions=(question(EvidenceState.MISSING, ConclusionImpact.PRESENCE),),
        )
        with caplog.at_level(logging.WARNING, logger="adg.api"):
            document = access(answer)
        determination = document["determination"]
        assert (determination["status"], determination["polarity"]) == ("undetermined", None)
        assert determination["native_value"] == "no_grant"
        assert document["evidence_gaps"]["items"][-1] == {
            "gap_kind": "incomplete_collection",
            "native_code": "no_grant",
            "affects": "unknown",
            "observation_ids": [],
            "path_ids": [],
            "explanation": ex.DOWNGRADE_TEXT,
        }
        assert [r.getMessage() for r in caplog.records].count("explanation.downgraded") == 1

    @pytest.mark.parametrize("affects", ["conclusion", "unknown"])
    def test_a_gap_that_could_change_the_answer_unsettles_it(self, affects: str) -> None:
        document = access(access_answer(AccessOutcome.NO_GRANT))
        document["evidence_gaps"]["items"].append(_gap_of(affects))
        assert ex.never_upgrade(document)["determination"]["status"] == "undetermined"

    @pytest.mark.parametrize("affects", ["none", "extent"])
    def test_a_gap_that_cannot_change_the_answer_leaves_it(self, affects: str) -> None:
        document = access(access_answer(AccessOutcome.NO_GRANT))
        document["evidence_gaps"]["items"].append(_gap_of(affects))
        assert ex.never_upgrade(document)["determination"]["status"] == "determined"

    def test_never_upgrade_leaves_a_backed_negative_alone(self) -> None:
        document = access(access_answer(AccessOutcome.NO_GRANT))
        assert ex.never_upgrade(json.loads(json.dumps(document))) == document

    @pytest.mark.parametrize(
        ("state", "kind"),
        [
            (EvidenceState.MISSING, "missing"),
            (EvidenceState.AMBIGUOUS, "ambiguous"),
            (EvidenceState.CONFLICTING, "conflicting"),
            (EvidenceState.ASSUMED, "missing"),
            (EvidenceState.DERIVED, "missing"),
        ],
    )
    def test_an_open_question_is_a_gap(self, state: EvidenceState, kind: str) -> None:
        document = access(access_answer(questions=(question(state, ConclusionImpact.EXTENT),)))
        [gap] = document["evidence_gaps"]["items"]
        assert (gap["gap_kind"], gap["affects"], gap["native_code"]) == (
            kind,
            "extent",
            "unresolved_trustee",
        )

    @pytest.mark.parametrize("state", [EvidenceState.CONFIRMED, EvidenceState.CONTEXT])
    def test_a_settled_question_is_a_reason(self, state: EvidenceState) -> None:
        document = access(access_answer(questions=(question(state, ConclusionImpact.NONE),)))
        assert document["evidence_gaps"]["items"] == []
        assert document["determination"]["reasons"] == [
            {"native_code": "unresolved_trustee", "text": f"A {state.value} question."}
        ]

    def test_an_incomplete_scope_is_a_gap_and_names_itself(self) -> None:
        stale = scope("ntfs", ScopeState.PARTIAL, EvidenceAge.STALE)
        document = access(access_answer(), (scope(AD), stale))
        assert document["coverage"]["state"] == "incomplete"
        assert [s["state"] for s in document["coverage"]["scopes"]] == ["complete", "incomplete"]
        [gap] = document["evidence_gaps"]["items"]
        assert (gap["gap_kind"], gap["affects"], gap["explanation"]) == (
            "stale",
            "unknown",
            stale.sentence,
        )
        ntfs = document["observations"]["items"][1]
        assert ntfs["freshness"]["state"] == "stale"

    def test_next_steps_keep_their_native_code(self) -> None:
        steps = tuple(NextStepView(code=code) for code in NextStepCode)
        document = access(access_answer(steps=steps))
        next_steps = document["permitted_actions"]["next_steps"]
        assert [step["native_code"] for step in next_steps] == [code.value for code in NextStepCode]
        assert document["permitted_actions"]["actions"] == []

    def test_without_collection_status_no_scope_and_no_freshness(self) -> None:
        """T-R11: collection status is collectors:read; a caller without it sees none of it."""
        document = access(access_answer(), None)
        assert document["coverage"]["scopes"] == []
        assert document["coverage"]["state"] == "unknown"
        assert {i["freshness"]["state"] for i in document["observations"]["items"]} == {
            "not_assessed"
        }
        assert document["evidence_gaps"]["items"] == []

    def test_an_ambiguous_subject_is_explained_not_refused(self) -> None:
        document = _valid(
            ex.ambiguous_access_document(
                "S-1-5-32-544",
                [{"key": "fs01|S-1-5-32-544"}, {"key": "fs02|S-1-5-32-544"}],
                token="basis-1",
                as_of=AT,
                evaluated_at=NOW,
                dataset=DATASET,
            )
        )
        assert document["subject_resolution"]["state"] == "ambiguous"
        assert document["subject_resolution"]["candidate_count"] == 2
        assert document["determination"]["native_value"] == "ambiguous_subject"
        assert document["determination"]["status"] == "undetermined"
        assert [gap["affects"] for gap in document["evidence_gaps"]["items"]] == ["conclusion"]
        assert document["observations"]["list_state"] == "partial"


# --- adg.risk_finding -------------------------------------------------------------------------


def finding(
    status: str = "open", events: int = 1, qualifiers: tuple[str, ...] = ()
) -> FindingDetailView:
    return FindingDetailView.model_construct(
        finding=FindingSummaryView.model_construct(
            key="a" * 64,
            rule_id="broad_write_access",
            title="Everyone can modify Apollo",
            status=status,
            severity="high",
            confidence="certain",
            qualifiers=list(qualifiers),
            last_evaluated_at=AT,
        ),
        rule=RuleConfigView.model_construct(detects="Write access granted to a broad group."),
        evidence=[EvidenceRecordView(kind="ace", key="ace-1", record={"mask": 1})],
        events=[
            FindingEventView.model_construct(
                event_type="detected", occurred_at=AT, evaluation_id=UUID(RUN), rule_version="3"
            )
        ][:events],
    )


def evaluation(
    token: str | None = "basis-1",
    complete: bool = True,
    truncation: str | None = None,
    skipped: tuple[str, ...] = (),
) -> EvaluationBasis:
    return EvaluationBasis(
        evaluation_id=UUID(RUN),
        basis_token=token,
        complete=complete,
        truncation=truncation,
        rules_skipped=skipped,
        completed_at=AT,
    )


def risk(detail: FindingDetailView, basis: EvaluationBasis | None) -> dict[str, Any]:
    return _valid(
        ex.risk_document(detail, basis, current_token="basis-1", evaluated_at=NOW, dataset=DATASET)
    )


class TestRiskFinding:
    def test_an_open_finding_is_a_firing_rule(self) -> None:
        document = risk(finding(qualifiers=("Inherited by 40 folders.",)), evaluation())
        assert document["determination"]["status"] == "determined"
        assert document["determination"]["polarity"] == "positive"
        [rule] = document["rule_evaluations"]["items"]
        assert (rule["outcome"], rule["native_severity"], rule["rule_version"]) == (
            "fires",
            "high",
            "3",
        )
        assert document["rule_evaluations"]["list_state"] == "partial"
        assert document["basis"]["newer_basis"] == "none"
        assert document["determination"]["reasons"][0]["native_code"] == "confidence:certain"

    def test_a_resolved_finding_over_a_complete_pass_is_a_settled_negative(self) -> None:
        document = risk(finding("resolved"), evaluation())
        assert (document["determination"]["status"], document["determination"]["polarity"]) == (
            "determined",
            "negative",
        )
        assert document["rule_evaluations"]["items"][0]["outcome"] == "does_not_fire"

    @pytest.mark.parametrize(
        "basis",
        [
            evaluation(complete=False),
            evaluation(truncation="max_findings"),
            evaluation(skipped=("stale_admin",)),
            None,
        ],
        ids=["incomplete", "truncated", "skipped", "no-evaluation"],
    )
    def test_a_resolved_finding_over_less_is_not_settled(self, basis: Any) -> None:
        """T-R5: does_not_fire over an incomplete pass is never a settled negative."""
        document = risk(finding("resolved", events=0 if basis is None else 1), basis)
        assert document["determination"]["status"] == "undetermined"
        assert document["determination"]["native_value"] == "resolved"
        # By mapping, not by the R5 downgrade.
        assert ex.DOWNGRADE_TEXT not in [
            g["explanation"] for g in document["evidence_gaps"]["items"]
        ]

    def test_a_skipped_rule_is_a_missing_gap(self) -> None:
        document = risk(finding(), evaluation(skipped=("stale_admin", "orphan_sid")))
        codes = [gap["native_code"] for gap in document["evidence_gaps"]["items"]]
        assert codes == ["rules_skipped:stale_admin", "rules_skipped:orphan_sid"]

    @pytest.mark.parametrize(
        ("token", "newer"), [("basis-1", "none"), ("basis-0", "exists"), (None, "unknown")]
    )
    def test_newer_basis(self, token: str | None, newer: str) -> None:
        document = risk(finding(), evaluation(token=token))
        assert (document["basis"]["snapshot_id"], document["basis"]["newer_basis"]) == (
            token,
            newer,
        )


# --- adg.governance_item ----------------------------------------------------------------------


ITEM = UUID("00000000-0000-4000-8000-0000000000aa")
FIRST = UUID("00000000-0000-4000-8000-0000000000d1")
SECOND = UUID("00000000-0000-4000-8000-0000000000d2")


def item_detail(
    verdict: DriftVerdict = DriftVerdict.UNCHANGED,
    *,
    decided: bool = True,
    certainty: str = "observed",
) -> ItemDetailResponse:
    decisions = (
        [
            DecisionView.model_construct(
                decision_id=FIRST,
                decision="certify",
                decided_by_subject="dev:reviewer",
                decided_at=AT,
                superseded_by_decision_id=SECOND,
                current=False,
            ),
            DecisionView.model_construct(
                decision_id=SECOND,
                decision="revoke",
                decided_by_subject="dev:reviewer",
                decided_at=NOW,
                superseded_by_decision_id=None,
                current=True,
            ),
        ]
        if decided
        else []
    )
    changes = (
        []
        if verdict is DriftVerdict.UNCHANGED
        else [GrantChangeView.model_construct(kind="modified", ace_key="ace-1")]
    )
    return ItemDetailResponse.model_construct(
        item=ItemView.model_construct(
            item_id=ITEM,
            campaign_id=uuid4(),
            target_kind="ntfs_resource",
            target_key=RESOURCE,
            principal_key=SID,
            grants=[
                GrantView.model_construct(
                    ace_key=key, observed_from=AT, last_confirmed_at=AT, certainty=certainty
                )
                for key in ("ace-1", "ace-2")
            ],
            evidence_digest="d" * 64,
            status="decided" if decided else "pending",
            current_decision_id=SECOND if decided else None,
            decided_at=NOW if decided else None,
            created_at=AT,
        ),
        decisions=decisions,
        drift=DriftView.model_construct(
            verdict=verdict.value, summary="The entry changed.", changes=changes
        ),
    )


DECIDE = {
    "action": "decide",
    "method": "POST",
    "path": f"/api/v1/governance/items/{ITEM}/decisions",
    "permitted": True,
    "refusal": None,
}


def governance(detail: ItemDetailResponse, audit: Any = None) -> dict[str, Any]:
    return _valid(
        ex.governance_document(
            detail, decide=DECIDE, audit=audit or {}, evaluated_at=NOW, dataset=DATASET
        )
    )


class TestGovernanceItem:
    def test_a_decided_item(self) -> None:
        document = governance(item_detail())
        determination = document["determination"]
        assert (determination["status"], determination["polarity"]) == ("determined", None)
        assert (determination["native_value"], determination["native_vocabulary"]) == (
            "revoke",
            "DecisionKind",
        )
        assert [d["standing"] for d in document["history"]["items"]] == ["superseded", "in_force"]
        assert {d["basis_currency"] for d in document["history"]["items"]} == {"unchanged"}
        assert document["basis"]["newer_basis"] == "none"
        assert document["coverage"]["state"] == "not_applicable"
        assert document["permitted_actions"]["actions"] == [DECIDE]
        assert document["permitted_actions"]["list_state"] == "partial"

    def test_a_pending_item_is_undetermined(self) -> None:
        document = governance(item_detail(decided=False))
        assert document["determination"]["status"] == "undetermined"
        assert document["determination"]["native_value"] == "pending"
        assert document["history"]["items"] == []

    @pytest.mark.parametrize(
        ("verdict", "currency", "newer"),
        [
            (DriftVerdict.MODIFIED, "evidence_changed", "exists"),
            (DriftVerdict.REMOVED, "evidence_changed", "exists"),
            (DriftVerdict.UNOBSERVED, "unknown", "unknown"),
        ],
    )
    def test_drift(self, verdict: DriftVerdict, currency: str, newer: str) -> None:
        document = governance(item_detail(verdict))
        assert document["basis"]["newer_basis"] == newer
        assert {d["basis_currency"] for d in document["history"]["items"]} == {currency}
        freshness = [o["freshness"]["state"] for o in document["observations"]["items"]]
        if verdict is DriftVerdict.UNOBSERVED:
            assert freshness == ["not_assessed", "not_assessed"]
        else:
            assert freshness == ["stale", "current"]  # only ace-1 changed
            [gap] = document["evidence_gaps"]["items"]
            assert (gap["gap_kind"], gap["observation_ids"]) == ("stale", ["grant.0"])

    def test_an_unobserved_grant_is_unknown(self) -> None:
        document = governance(item_detail(certainty="unobserved"))
        assert {o["ref"]["knowledge"]["state"] for o in document["observations"]["items"]} == {
            "unknown"
        }
        [gap] = document["evidence_gaps"]["items"]
        assert gap["gap_kind"] == "missing"

    def test_a_decision_in_neither_standing_is_refused(self) -> None:
        detail = item_detail()
        detail.decisions[0].current = True  # current and superseded at once
        with pytest.raises(ex.Unmapped):
            governance(detail)

    def test_the_audit_event_is_linked(self) -> None:
        from types import SimpleNamespace

        event = SimpleNamespace(
            event_id=uuid4(), digest="e" * 64, occurred_at=NOW, campaign_id=uuid4()
        )
        document = governance(item_detail(), {SECOND: event})
        audits = [d["audit"] for d in document["history"]["items"]]
        assert audits[0] is None
        assert audits[1]["kind"] == "audit_event"
        assert audits[1]["id"] == str(event.event_id)


# --- T-R1: no invented scores -----------------------------------------------------------------


def _walk(value: Any, key: str = "") -> Iterator[tuple[str, Any]]:
    if isinstance(value, dict):
        for name, item in value.items():
            yield name, item
            yield from _walk(item, name)
    elif isinstance(value, list):
        for item in value:
            yield from _walk(item, key)


def test_no_document_carries_a_score_or_a_rank() -> None:
    """T-R1: nothing numeric is invented. Integers are positions and counts only."""
    documents = [
        access(
            access_answer(questions=(question(EvidenceState.MISSING, ConclusionImpact.EXTENT),))
        ),
        risk(finding(), evaluation()),
        governance(item_detail(DriftVerdict.MODIFIED)),
    ]
    for document in documents:
        for name, value in _walk(document):
            assert not any(word in name for word in ("score", "rank", "probability", "weight"))
            assert not isinstance(value, float), name
            if isinstance(value, int) and not isinstance(value, bool):
                assert name in {"position", "candidate_count"}, name


# --- permitted actions: the decide hint (R10, D-12) -------------------------------------------


def caller(*roles: Role, subject: str = "dev:someone") -> AuthenticatedPrincipal:
    held = frozenset(roles)
    return AuthenticatedPrincipal(
        subject=subject,
        source="development",
        roles=held,
        granted=capabilities_for(held),
    )


def campaign(active: bool = True) -> Any:
    from types import SimpleNamespace

    status = CampaignStatus.ACTIVE if active else CampaignStatus.DRAFT
    return SimpleNamespace(accepts_decisions=status is CampaignStatus.ACTIVE)


class TestTheDecideHint:
    def test_the_hint_names_the_decide_route_and_its_capability(self) -> None:
        assert ("POST", ex.DECIDE_TEMPLATE) in ROUTE_CAPABILITIES
        assert ROUTE_CAPABILITIES[("POST", ex.DECIDE_TEMPLATE)] == ex.DECIDE_CAPABILITY.value

    def test_the_command_order(self, production: Settings, hosted_demo: Settings) -> None:
        reviewer = caller(Role.REVIEWER)
        planner = caller(Role.REMEDIATION_PLANNER)
        refusals = [
            (hosted_demo, reviewer, campaign(), None, ("demo_read_only", "demo_only")),
            (hosted_demo, planner, campaign(False), "x", ("demo_read_only", "demo_only")),
            (production, planner, campaign(False), "x", ("missing_permission", "forbidden")),
            (production, reviewer, campaign(False), "x", ("state_not_eligible", "conflict")),
            (production, reviewer, campaign(), "x", ("missing_permission", "forbidden")),
        ]
        for settings, who, state, refusal, expected in refusals:
            action = ex.decide_action(settings, who, state, ITEM, refusal)
            assert action["permitted"] is False
            assert (action["refusal"]["code"], action["refusal"]["native_code"]) == expected
        allowed = ex.decide_action(production, reviewer, campaign(), ITEM, None)
        assert allowed == DECIDE

    @pytest.mark.parametrize(
        "role", [Role.REMEDIATION_PLANNER, Role.GOVERNANCE_ADMIN, Role.AUDITOR]
    )
    async def test_without_review_the_command_refuses_as_the_hint_says(
        self, production: Settings, role: Role
    ) -> None:
        """The real command, before any database: 403 forbidden, the hint's native code."""
        hint = ex.decide_action(production, caller(role), campaign(), ITEM, None)
        status, code = await _decide(production, role)
        assert hint["refusal"]["native_code"] == code == "forbidden"
        assert status == 403

    async def test_on_a_release_the_command_refuses_as_the_hint_says(
        self, hosted_demo: Settings
    ) -> None:
        """D-12 / OD-8: a LIVE_READ_ONLY release offers no writes, to anyone."""
        for role in (Role.REVIEWER, Role.REMEDIATION_PLANNER, Role.VIEWER):
            hint = ex.decide_action(hosted_demo, caller(role), campaign(), ITEM, None)
            status, code = await _decide(hosted_demo, role)
            assert (hint["refusal"]["code"], hint["refusal"]["native_code"]) == (
                "demo_read_only",
                code,
            )
            assert status == 403


async def _decide(settings: Settings, role: Role) -> tuple[int, str]:
    app = create_app(settings)
    app.state.database = ExplodingDatabase()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.post(
            f"/api/v1/governance/items/{ITEM}/decisions",
            json={"decision": "certify"},
            headers={"Authorization": f"Bearer {token_for_roles(settings, role)}"},
        )
    return response.status_code, response.json()["error"]["code"]


class ExplodingDatabase(StubDatabase):
    def __init__(self) -> None:
        from app.db import ConnectivityResult

        super().__init__(ConnectivityResult(ok=True, latency_ms=1.0))

    def session(self) -> Any:
        raise AssertionError("a refused command opened a session")


def test_every_active_role_reads_collection_status() -> None:
    """Every persona that can read an explanation also reads collection status today, so the
    scopes are the same for all of them; the gate stays, for a role that does not."""
    for role in ACTIVE_ROLES:
        assert Capability.COLLECTORS_READ in capabilities_for(frozenset({role})), role


# --- the routes -------------------------------------------------------------------------------


EXPLANATIONS = {
    "/api/v1/explanations/access": "/api/v1/access/explain",
    "/api/v1/explanations/risk-findings/{key}": "/api/v1/risks/findings/{key}",
    "/api/v1/explanations/governance-items/{item_id}": "/api/v1/governance/items/{item_id}",
}


def test_each_explanation_requires_its_native_routes_capability() -> None:
    """T-R11 at the gate: a persona the native route refuses, the explanation refuses."""
    for path, native in EXPLANATIONS.items():
        assert ROUTE_CAPABILITIES[("GET", path)] == ROUTE_CAPABILITIES[("GET", native)]


BASIS = CollectionBasis(
    runs=3,
    latest_run_id=RUN,
    latest_activity_at=AT,
    observations_applied=10,
    batches_received=3,
)


@pytest.fixture
def stubbed(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """The access route's reads replaced: the basis, the native answer, the scopes."""
    state: dict[str, Any] = {"answer": access_answer(), "basis": BASIS}

    class Basis:
        def __init__(self, session: Any) -> None:
            pass

        async def current(self) -> CollectionBasis:
            basis: CollectionBasis = state["basis"]
            return basis

    async def build(session: Any, basis: Any, **_: Any) -> AccessExplanationResponse:
        answer: AccessExplanationResponse = state["answer"]
        return answer

    async def coverage(session: Any, settings: Any) -> Any:
        from types import SimpleNamespace

        basis = state.get("coverage_basis", state["basis"])
        return SimpleNamespace(report=report(COMPLETE_SCOPES), basis=basis)

    monkeypatch.setattr(explanations, "CollectionBasisRepository", Basis)
    monkeypatch.setattr(explanations, "build_explanation", build)
    monkeypatch.setattr(explanations, "collection_coverage", coverage)
    return state


@pytest.fixture
async def client(production: Settings) -> AsyncIterator[AsyncClient]:
    app = create_app(production)
    app.state.database = SessionStubDatabase()
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://testserver",
        headers={"Authorization": f"Bearer {token_for_roles(production, Role.ADMIN)}"},
    ) as active:
        yield active


QUERY = {"principal": SID, "resource": RESOURCE}


class TestTheAccessRoute:
    async def test_it_serves_a_valid_document_with_a_weak_etag(
        self, client: AsyncClient, stubbed: dict[str, Any]
    ) -> None:
        response = await client.get("/api/v1/explanations/access", params=QUERY)
        assert response.status_code == 200, response.text
        _valid(response.json())
        assert response.headers["etag"].startswith('W/"')
        assert response.headers["x-request-id"]
        assert response.json()["coverage"]["state"] == "complete"

    async def test_scopes_of_a_newer_run_are_not_read_as_the_answers(
        self, client: AsyncClient, stubbed: dict[str, Any]
    ) -> None:
        """N1: a scan landing between the basis read and the scope read; coverage unknown."""
        stubbed["coverage_basis"] = dataclasses.replace(BASIS, runs=BASIS.runs + 1)
        response = await client.get("/api/v1/explanations/access", params=QUERY)
        assert response.status_code == 200, response.text
        coverage = _valid(response.json())["coverage"]
        assert (coverage["state"], coverage["scopes"]) == ("unknown", [])

    async def test_a_revalidation_is_a_304(
        self, client: AsyncClient, stubbed: dict[str, Any]
    ) -> None:
        first = await client.get("/api/v1/explanations/access", params=QUERY)
        again = await client.get(
            "/api/v1/explanations/access",
            params=QUERY,
            headers={"If-None-Match": first.headers["etag"]},
        )
        assert again.status_code == 304
        assert again.headers["etag"] == first.headers["etag"]

    async def test_the_etag_changes_with_newer_basis(
        self, client: AsyncClient, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """D-26 ruling 4: over the same basis, a different newer_basis is a different ETag."""
        first = await client.get("/api/v1/explanations/access", params=QUERY)
        monkeypatch.setattr(explanations, "NEWER_BASIS_OF_A_LIVE_ANSWER", "exists")
        second = await client.get(
            "/api/v1/explanations/access",
            params=QUERY,
            headers={"If-None-Match": first.headers["etag"]},
        )
        assert second.status_code == 200
        assert second.headers["etag"] != first.headers["etag"]
        assert (
            second.headers["x-adg-collection-basis"]
            == first.headers["x-adg-collection-basis"]
            == BASIS.token
        )
        assert second.json()["basis"]["newer_basis"] == "exists"

    async def test_the_etag_and_body_follow_collectors_read(
        self, client: AsyncClient, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A caller without collectors:read gets no scopes, under a different ETag."""
        first = await client.get("/api/v1/explanations/access", params=QUERY)
        monkeypatch.setattr(
            AuthenticatedPrincipal,
            "can",
            lambda self, capability: capability is not Capability.COLLECTORS_READ,
        )
        second = await client.get(
            "/api/v1/explanations/access",
            params=QUERY,
            headers={"If-None-Match": first.headers["etag"]},
        )
        assert second.status_code == 200
        assert second.headers["etag"] != first.headers["etag"]
        assert first.json()["coverage"]["scopes"]
        assert second.json()["coverage"]["scopes"] == []

    def test_the_validator_covers_newer_basis_and_the_caller(self) -> None:
        native = CacheValidator(BASIS, "")
        tags = {
            explanation_tag(native, newer, readable)
            for newer in ("none", "exists", "unknown")
            for readable in (True, False)
        }
        assert len(tags) == 6
        assert explanation_tag(native, "none", True) == explanation_tag(native, "none", True)

    async def test_an_ambiguous_sid_is_a_200(
        self, client: AsyncClient, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from fastapi import HTTPException

        async def ambiguous(session: Any, basis: Any, **_: Any) -> Any:
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "two",
                    "candidates": [
                        {"key": "fs01|S-1-5-32-544", "host_key": "fs01"},
                        {"key": "fs02|S-1-5-32-544", "host_key": "fs02"},
                    ],
                },
            )

        monkeypatch.setattr(explanations, "build_explanation", ambiguous)
        response = await client.get(
            "/api/v1/explanations/access", params={**QUERY, "principal": "S-1-5-32-544"}
        )
        assert response.status_code == 200, response.text
        assert _valid(response.json())["subject_resolution"]["candidate_count"] == 2

    async def test_a_404_stays_a_404(
        self, client: AsyncClient, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from fastapi import HTTPException

        async def unknown(session: Any, basis: Any, **_: Any) -> Any:
            raise HTTPException(status_code=404, detail="Nothing is stored about this principal.")

        monkeypatch.setattr(explanations, "build_explanation", unknown)
        response = await client.get("/api/v1/explanations/access", params=QUERY)
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "not_found"

    async def test_an_unmapped_value_is_a_500_with_no_document(
        self, client: AsyncClient, stubbed: dict[str, Any]
    ) -> None:
        """R2: refused, logged, and answered internal_error; nothing guessed."""
        answer = access_answer()
        answer.verdict.outcome = "maybe"  # type: ignore[assignment]
        stubbed["answer"] = answer
        response = await client.get("/api/v1/explanations/access", params=QUERY)
        assert response.status_code == 500
        body = response.json()
        assert body["error"]["code"] == "internal_error"
        assert "maybe" not in response.text


def explanation_tag(native: CacheValidator, newer: str, readable: bool) -> str:
    return explanations.explanation_validator(
        native, {**QUERY, "collectors_read": readable}, newer
    ).etag


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/explanations/access?principal=S-1-5-18&resource=x&cursor=1",
        f"/api/v1/explanations/risk-findings/{'a' * 64}?expand=all",
        f"/api/v1/explanations/governance-items/{ITEM}?q=x",
    ],
)
async def test_an_unknown_query_name_is_refused(production: Settings, path: str) -> None:
    """C8: refused with 422, before any database is opened."""
    app = create_app(production)
    app.state.database = ExplodingDatabase()
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        response = await client.get(
            path, headers={"Authorization": f"Bearer {token_for_roles(production, Role.ADMIN)}"}
        )
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "validation_failed"
    assert not errors("error-envelope", response.json())


# --- new SQL compiles for PostgreSQL ----------------------------------------------------------


def _sql(statement: Any) -> str:
    return str(statement.compile(dialect=postgresql.dialect()))  # type: ignore[no-untyped-call]


def test_the_evaluation_statement_compiles_for_postgresql() -> None:
    sql = _sql(evaluation_statement(UUID(RUN)))
    assert "FROM risk_evaluations" in sql
    assert "risk_evaluations.evaluation_id = %(evaluation_id_1)s" in sql
    for column in ("basis_token", "scope_complete", "error", "rules_skipped", "completed_at"):
        assert f"risk_evaluations.{column}" in sql


def test_the_decision_events_statement_compiles_for_postgresql() -> None:
    sql = _sql(decision_events_statement(ITEM, [FIRST, SECOND]))
    assert "FROM governance_audit_events" in sql
    # F4: on the item's audit index (ix_governance_audit_events_item).
    assert "governance_audit_events.item_id = %(item_id_1)s" in sql
    assert "governance_audit_events.decision_id IN (__[POSTCOMPILE_decision_id_1])" in sql
    assert "governance_audit_events.event_type = %(event_type_1)s" in sql


# --- the list coverage marker (design §9.1) ---------------------------------------------------


@pytest.mark.parametrize(
    ("health", "state"),
    [
        (CollectionHealth.NO_DATA, "unknown"),
        (CollectionHealth.HEALTHY, "complete"),
        (CollectionHealth.INCOMPLETE, "incomplete"),
        (CollectionHealth.FAILED, "incomplete"),
    ],
)
def test_the_list_marker(health: CollectionHealth, state: str) -> None:
    marker = ex.coverage_marker(health)
    assert not errors("explanation.coverage", marker)
    assert (marker["state"], marker["native_value"]) == (state, health.value)


class TestTheRiskAndGovernanceRoutes:
    async def test_the_risk_route(
        self, client: AsyncClient, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def native(key: str, session: Any, settings: Any) -> FindingDetailView:
            return finding()

        class Report:
            def __init__(self, session: Any) -> None:
                pass

            async def evaluation_basis(self, evaluation_id: UUID) -> EvaluationBasis:
                return evaluation(token=BASIS.token)

        monkeypatch.setattr(risks_api, "risk_finding", native)
        monkeypatch.setattr(explanations, "RiskReportRepository", Report)
        response = await client.get(f"/api/v1/explanations/risk-findings/{'a' * 64}")
        assert response.status_code == 200, response.text
        document = _valid(response.json())
        assert document["basis"]["newer_basis"] == "none"
        assert "etag" not in response.headers  # the native route has none

    @pytest.mark.parametrize(
        ("role", "refusal"),
        [(Role.REVIEWER, None), (Role.GOVERNANCE_ADMIN, "missing_permission")],
    )
    async def test_the_governance_route(
        self,
        production: Settings,
        monkeypatch: pytest.MonkeyPatch,
        role: Role,
        refusal: str | None,
    ) -> None:
        from types import SimpleNamespace

        async def native(item_id: UUID, session: Any) -> ItemDetailResponse:
            return item_detail()

        class Service:
            def __init__(self, session: Any) -> None:
                pass

            async def get_item(self, item_id: UUID) -> Any:
                return SimpleNamespace(campaign_id=uuid4())

            async def get_campaign(self, campaign_id: UUID) -> Any:
                return campaign()

            async def answer_refusal(self, item: Any, subject: str) -> str | None:
                # Admits only the caller's own subject: a hint asking about anyone else fails.
                return None if subject == "dev:custom" else "assigned to another reviewer"

        class Repository:
            def __init__(self, session: Any) -> None:
                pass

            async def decision_events(self, item_id: UUID, ids: Any) -> dict[UUID, Any]:
                assert item_id == ITEM
                return {}

        monkeypatch.setattr(governance_api, "get_item", native)
        monkeypatch.setattr(explanations, "GovernanceService", Service)
        monkeypatch.setattr(explanations, "GovernanceRepository", Repository)
        app = create_app(production)
        app.state.database = SessionStubDatabase()
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as active:
            response = await active.get(
                f"/api/v1/explanations/governance-items/{ITEM}",
                headers={"Authorization": f"Bearer {token_for_roles(production, role)}"},
            )
        assert response.status_code == 200, response.text
        [action] = _valid(response.json())["permitted_actions"]["actions"]
        assert (action["refusal"] or {}).get("code") == refusal


class TestTheListMarkerRead:
    async def test_without_collection_status_the_marker_is_null_and_reads_nothing(self) -> None:
        """T-R11: a caller without collectors:read gets null, and no query is issued."""
        held = frozenset({Role.VIEWER})
        stripped = AuthenticatedPrincipal(
            subject="dev:nobody",
            source="development",
            roles=held,
            granted=capabilities_for(held) - {Capability.COLLECTORS_READ},
        )
        assert await ex.list_coverage(object(), stripped) is None  # type: ignore[arg-type]

    @pytest.mark.parametrize(
        ("runs", "state"),
        [((), "unknown"), (("succeeded",), "complete"), (("succeeded", "failed"), "incomplete")],
    )
    async def test_the_marker_is_collection_status_health(
        self, monkeypatch: pytest.MonkeyPatch, runs: tuple[str, ...], state: str
    ) -> None:
        from types import SimpleNamespace

        from app.domain.observation import ScanStatus

        latest = tuple(
            SimpleNamespace(
                collector=collector,
                status=ScanStatus(status),
                started_at=AT,
                completed_at=AT,
                error_count=0,
                target=None,
                downgrade_reason=None,
            )
            for collector, status in zip(("ad", "smb"), runs, strict=False)
        )

        class Ingestion:
            def __init__(self, session: Any) -> None:
                pass

            async def latest_run_per_scope(self) -> Any:
                return latest

        monkeypatch.setattr(ex, "IngestionService", Ingestion)
        marker = await ex.list_coverage(object(), caller(Role.VIEWER))  # type: ignore[arg-type]
        assert marker is not None
        assert marker["state"] == state
        assert not errors("explanation.coverage", marker)


def test_every_list_declaring_the_marker_documents_it() -> None:
    """The /coverage signal of x-ebm-query points at a member the 200 schema declares."""
    document = json.loads(
        (Path(__file__).resolve().parents[3] / "docs/contracts/v1/openapi.json").read_text("utf-8")
    )
    schemas = document["components"]["schemas"]
    marked = [
        (path, item["get"])
        for path, item in document["paths"].items()
        if "get" in item
        and {"pointer": "/coverage"}
        in item["get"].get("x-ebm-query", {}).get("incomplete_signals", [])
    ]
    with_marker = [path for path, _ in marked if path != "/api/v1/risks/findings"]
    assert len(with_marker) == 12  # 10, and /api/v1/directories (A-4), /api/v1/shares (A-R4)
    for path, operation in marked:
        ref = operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"]
        member = schemas[ref.rsplit("/", 1)[-1]]["properties"]["coverage"]
        if path == "/api/v1/risks/findings":
            continue  # its own CoverageView, unchanged
        assert member["anyOf"][0] == {"$ref": "urn:ebm:contracts:explanation:1#/$defs/coverage"}
        assert "coverage" not in schemas[ref.rsplit("/", 1)[-1]].get("required", [])


async def test_evaluation_basis_reads_completeness_as_the_engine_states_it() -> None:
    """Complete only when scope_complete and no truncation (``error``), as the risk report."""
    from types import SimpleNamespace

    from app.repositories.risk import RiskReportRepository

    def row(scope_complete: bool, error: str | None) -> Any:
        return SimpleNamespace(
            evaluation_id=UUID(RUN),
            basis_token="basis-1",
            scope_complete=scope_complete,
            error=error,
            rules_skipped=None,
            completed_at=AT,
        )

    class Session:
        def __init__(self, found: Any) -> None:
            self.found = found

        async def execute(self, statement: Any) -> Any:
            return SimpleNamespace(one_or_none=lambda: self.found)

    async def read(found: Any) -> EvaluationBasis | None:
        return await RiskReportRepository(Session(found)).evaluation_basis(UUID(RUN))  # type: ignore[arg-type]

    assert await read(None) is None
    complete = await read(row(True, None))
    assert complete is not None and complete.complete and complete.rules_skipped == ()
    for found in (row(False, None), row(True, "max_findings")):
        basis = await read(found)
        assert basis is not None and not basis.complete


def test_may_answer_is_the_decide_paths_assignment_check() -> None:
    """The three refusals of the decide path, and the one admission."""
    from types import SimpleNamespace

    from app.governance.service import may_answer

    item = SimpleNamespace(item_id=ITEM, campaign_id=uuid4(), assignment_id=uuid4())
    mine = SimpleNamespace(reviewer_subject="dev:reviewer", is_active=True)
    revoked = SimpleNamespace(reviewer_subject="dev:reviewer", is_active=False)
    unassigned = SimpleNamespace(item_id=ITEM, campaign_id=uuid4(), assignment_id=None)
    assert may_answer(item, mine, "dev:reviewer") is None  # type: ignore[arg-type]
    assert "another reviewer" in may_answer(item, mine, "dev:other")  # type: ignore[arg-type,operator]
    assert "revoked" in may_answer(item, revoked, "dev:reviewer")  # type: ignore[arg-type,operator]
    assert "assigned to nobody" in may_answer(unassigned, None, "dev:reviewer")  # type: ignore[arg-type,operator]


# --- R2 round (review F1-F8, nits) ------------------------------------------------------------


def engine_question(condition: str, *, granted: bool) -> OpenQuestionView:
    """An open question as the engine classifies it: its real state and impact."""
    from app.access_engine.conditions import AccessCondition, AccessFinding
    from app.access_engine.investigation import _impact, _state

    finding = AccessFinding(condition=AccessCondition(condition))
    return OpenQuestionView(
        condition=condition,
        message=f"The engine's {condition}.",
        state=_state(finding),
        impact=_impact(finding, granted=granted),
        may_overstate=finding.may_overstate,
        may_understate=finding.may_understate,
    )


class TestF1QuestionsThatBearOnTheAnswerAreGaps:
    @pytest.mark.parametrize("state", [EvidenceState.CONFIRMED, EvidenceState.CONTEXT])
    @pytest.mark.parametrize(
        ("impact", "affects"),
        [(ConclusionImpact.EXTENT, "extent"), (ConclusionImpact.PRESENCE, "conclusion")],
    )
    def test_a_settled_state_with_impact_is_a_gap(
        self, state: EvidenceState, impact: ConclusionImpact, affects: str
    ) -> None:
        document = access(access_answer(questions=(question(state, impact),)))
        [gap] = document["evidence_gaps"]["items"]
        assert (gap["gap_kind"], gap["affects"], gap["native_code"]) == (
            "missing",
            affects,
            f"{state.value}:unresolved_trustee",
        )
        assert document["determination"]["reasons"] == []

    @pytest.mark.parametrize(
        ("condition", "granted", "affects"),
        [
            ("system_mapping_confirmed", True, "extent"),
            ("system_mapping_confirmed", False, "conclusion"),
            ("subject_disabled", True, "conclusion"),
            ("subject_disabled", False, None),
            ("resource_not_under_share", True, "conclusion"),
            ("resource_not_under_share", False, None),
        ],
    )
    def test_the_named_engine_questions(
        self, condition: str, granted: bool, affects: str | None
    ) -> None:
        """The reviewer's three conditions, on granted and on indeterminate answers."""
        outcome = AccessOutcome.GRANTED if granted else AccessOutcome.INDETERMINATE
        document = access(
            access_answer(outcome, questions=(engine_question(condition, granted=granted),))
        )
        gaps = document["evidence_gaps"]["items"]
        reasons = [reason["native_code"] for reason in document["determination"]["reasons"]]
        if affects is None:  # impact none: changes nothing, so a reason
            assert gaps == [] and reasons == [condition]
        else:
            [gap] = gaps
            assert gap["affects"] == affects and gap["native_code"].endswith(f":{condition}")
            assert condition not in reasons


class TestR4TheShapesThePostgreSQLTestsRead:
    """Why Genesee holds no settled negative, and the fixture that does (R4)."""

    def test_an_unobserved_trustee_makes_the_answer_indeterminate_not_negative(self) -> None:
        """Genesee's Engineering share names Proj-Zephyr-RW, a group with no membership edges:
        a subject with no grant is indeterminate, over complete coverage, by the engine."""
        question = engine_question("trustee_membership_unobserved", granted=False)
        document = access(access_answer(AccessOutcome.INDETERMINATE, questions=(question,)))
        determination = document["determination"]
        assert (determination["status"], determination["polarity"]) == ("undetermined", None)
        assert determination["native_value"] == "indeterminate"
        assert document["coverage"]["state"] == "complete"
        [gap] = document["evidence_gaps"]["items"]
        assert (gap["native_code"], gap["affects"]) == (
            "trustee_membership_unobserved",
            "conclusion",
        )
        assert not [
            reason
            for reason in determination["reasons"]
            if reason["native_code"].startswith("coverage:")
        ]

    def test_a_certain_no_grant_with_the_fixtures_questions_is_a_settled_negative(self) -> None:
        """The PostgreSQL fixture's answer: Payroll's protected DACL, Everyone assumed."""
        questions = tuple(
            engine_question(condition, granted=False)
            for condition in ("protected_dacl", "assumed_token_sids")
        )
        document = access(access_answer(AccessOutcome.NO_GRANT, questions=questions))
        determination = document["determination"]
        assert (determination["status"], determination["polarity"]) == ("determined", "negative")
        assert {gap["affects"] for gap in document["evidence_gaps"]["items"]} <= {"none"}


class TestF2CoverageIsTheEnginesOwn:
    def test_a_kind_that_never_reported_is_not_complete(self) -> None:
        """The reviewer's probe: ad and ntfs collected, smb expected and never reported."""
        engine = report((scope(AD), scope("ntfs")), ("smb",)).for_server(SERVER)
        assert engine.complete is False and "never reported: smb" in engine.headline
        document = access(access_answer(), (scope(AD), scope("ntfs")), ("smb",))
        assert document["coverage"]["state"] == "incomplete"
        assert document["coverage"]["scopes"][-1] == {
            "native_value": "not_collected",
            "native_vocabulary": "KindState",
            "scope": "smb",
            "state": "unknown",
            "could_change_answer": True,
        }
        [gap] = document["evidence_gaps"]["items"]
        assert (gap["gap_kind"], gap["native_code"], gap["affects"]) == (
            "incomplete_collection",
            "not_collected:smb",
            "unknown",
        )

    def test_a_negative_over_it_is_not_settled(self) -> None:
        document = access(
            access_answer(AccessOutcome.NO_GRANT), (scope(AD), scope("ntfs")), ("smb",)
        )
        assert document["determination"]["status"] == "undetermined"

    def test_reported_and_unconfigured_kinds_and_other_servers_are_not_read(self) -> None:
        """D1: the estate holds REPORTED and NOT_CONFIGURED kinds and another server's failed
        scan; none of them is a gap or a scope of an answer about gp-eng-fs01 (DX1, DX5)."""
        estate = report(COMPLETE_SCOPES)
        assert {kind.state for kind in estate.kinds} == {
            KindState.REPORTED,
            KindState.NOT_CONFIGURED,
        }
        assert not estate.complete  # ELSEWHERE failed: the estate is not, the answer is
        document = access(access_answer(AccessOutcome.NO_GRANT))
        assert document["coverage"]["state"] == "complete"
        assert {view["scope"] for view in document["coverage"]["scopes"]} == {
            item.label for item in COMPLETE_SCOPES
        }
        assert document["evidence_gaps"]["items"] == []
        assert document["determination"]["polarity"] == "negative"

    def test_all_three_kind_states_at_once(self) -> None:
        """Only the NOT_COLLECTED kind is a gap beside REPORTED and NOT_CONFIGURED ones."""
        engine = report((scope(AD), scope("ntfs")), ("smb",))
        assert {kind.state for kind in engine.kinds} == set(KindState)
        document = access(access_answer(), (scope(AD), scope("ntfs")), ("smb",))
        assert [gap["native_code"] for gap in document["evidence_gaps"]["items"]] == [
            "not_collected:smb"
        ]

    def test_no_scopes_read_exactly_unknown(self) -> None:
        """D2 (DX2): nothing collected for this server is unknown, not incomplete."""
        for answer in (access_answer(), access_answer(AccessOutcome.NO_GRANT)):
            assert access(answer, ())["coverage"]["state"] == "unknown"


@pytest.mark.parametrize(
    "state", [EvidenceState.MISSING, EvidenceState.AMBIGUOUS, EvidenceState.CONFLICTING]
)
def test_an_unsettled_question_is_a_gap_even_at_impact_none(state: EvidenceState) -> None:
    """D2 (DX4): missing, ambiguous and conflicting questions are always gaps."""
    document = access(access_answer(questions=(question(state, ConclusionImpact.NONE),)))
    [gap] = document["evidence_gaps"]["items"]
    assert (gap["native_code"], gap["affects"]) == ("unresolved_trustee", "none")
    assert "unresolved_trustee" not in [
        reason["native_code"] for reason in document["determination"]["reasons"]
    ]


def test_f5_access_and_risk_actions_are_partial() -> None:
    assert access(access_answer())["permitted_actions"]["list_state"] == "partial"
    assert risk(finding(), evaluation())["permitted_actions"]["list_state"] == "partial"


def test_f6_observations_of_truncated_paths_are_partial() -> None:
    document = access(access_answer(complete=False))
    assert document["observations"]["list_state"] == "partial"
    assert access(access_answer())["observations"]["list_state"] == "complete"


def test_n2_an_ambiguous_subject_needs_two_candidates() -> None:
    with pytest.raises(ex.Unmapped):
        ex.ambiguous_access_document(
            "S-1-5-32-544",
            [{"key": "fs01|S-1-5-32-544"}],
            token="t",
            as_of=AT,
            evaluated_at=NOW,
            dataset=DATASET,
        )


def test_t_r8_no_document_names_a_withheld_value() -> None:
    """ADG withholds no field on these routes, so nothing is ever marked withheld."""
    documents = [
        access(
            access_answer(questions=(question(EvidenceState.MISSING, ConclusionImpact.EXTENT),))
        ),
        access(access_answer(), None),
        access(access_answer(AccessOutcome.NO_GRANT), (scope(AD),), ("smb",)),
        risk(finding("resolved"), evaluation(skipped=("x",))),
        governance(item_detail(DriftVerdict.MODIFIED)),
        governance(item_detail(certainty="unobserved")),
    ]
    for document in documents:
        values = [value for _, value in _walk(document)]
        assert "withheld" not in values


SENTINEL = "SENTINEL-b16-7f3a"


class TestTheSentinelNeverReachesABody:
    """T-R12: a value from an exception or an unmapped input never appears in a response."""

    async def test_an_exception_in_the_native_answer(
        self, client: AsyncClient, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def broken(session: Any, basis: Any, **_: Any) -> Any:
            raise RuntimeError(SENTINEL)

        monkeypatch.setattr(explanations, "build_explanation", broken)
        response = await client.get("/api/v1/explanations/access", params=QUERY)
        assert response.status_code == 500
        assert response.json()["error"]["code"] == "internal_error"
        assert SENTINEL not in response.text

    async def test_an_unmapped_risk_status(
        self, client: AsyncClient, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def native(key: str, session: Any, settings: Any) -> FindingDetailView:
            return finding(status=SENTINEL)

        monkeypatch.setattr(risks_api, "risk_finding", native)
        response = await client.get(f"/api/v1/explanations/risk-findings/{'a' * 64}")
        assert response.status_code == 500
        assert response.json()["error"]["code"] == "internal_error"
        assert SENTINEL not in response.text

    async def test_an_unmapped_drift_verdict(
        self, client: AsyncClient, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from types import SimpleNamespace

        detail = item_detail()
        detail.drift.verdict = SENTINEL

        async def native(item_id: UUID, session: Any) -> ItemDetailResponse:
            return detail

        class Service:
            def __init__(self, session: Any) -> None:
                pass

            async def get_item(self, item_id: UUID) -> Any:
                return SimpleNamespace(campaign_id=uuid4())

            async def get_campaign(self, campaign_id: UUID) -> Any:
                return campaign()

            async def answer_refusal(self, item: Any, subject: str) -> str | None:
                return None

        class Repository:
            def __init__(self, session: Any) -> None:
                pass

            async def decision_events(self, item_id: UUID, ids: Any) -> dict[UUID, Any]:
                return {}

        monkeypatch.setattr(governance_api, "get_item", native)
        monkeypatch.setattr(explanations, "GovernanceService", Service)
        monkeypatch.setattr(explanations, "GovernanceRepository", Repository)
        response = await client.get(f"/api/v1/explanations/governance-items/{ITEM}")
        assert response.status_code == 500
        assert response.json()["error"]["code"] == "internal_error"
        assert SENTINEL not in response.text


def _without_clock(document: dict[str, Any]) -> dict[str, Any]:
    copied: dict[str, Any] = json.loads(json.dumps(document))
    copied["permitted_actions"].pop("evaluated_at")
    return copied


async def test_t_r13_two_calls_on_one_basis_are_equal_but_for_the_clock(
    client: AsyncClient, stubbed: dict[str, Any]
) -> None:
    first = await client.get("/api/v1/explanations/access", params=QUERY)
    second = await client.get("/api/v1/explanations/access", params=QUERY)
    assert first.status_code == second.status_code == 200
    assert _without_clock(first.json()) == _without_clock(second.json())
    assert first.headers["etag"] == second.headers["etag"]


#: One change per input the body depends on (validator_for's contract: each changes the tag).
VARIANTS: dict[str, dict[str, Any]] = {
    "principal": {"principal": GROUP},
    "resource": {"resource": RESOURCE + "\\sub"},
    "host": {"host": "gp-eng-fs01"},
    "access_path": {"access_path": "local"},
    "assumption": {"assumption": "anonymous"},
    "max_depth": {"max_depth": 1},
    "max_nodes": {"max_nodes": 1},
    "max_edges": {"max_edges": 1},
    "max_paths": {"max_paths": 1},
    "max_causal_paths": {"max_causal_paths": 1},
    "max_removal_targets": {"max_removal_targets": 1},
}


async def test_every_input_of_the_answer_changes_the_etag(
    client: AsyncClient, stubbed: dict[str, Any]
) -> None:
    """RV03/RV04: a 304 never stands in for an answer to a different question."""
    base = await client.get("/api/v1/explanations/access", params=QUERY)
    tags = {"base": base.headers["etag"]}
    for name, change in VARIANTS.items():
        response = await client.get("/api/v1/explanations/access", params={**QUERY, **change})
        assert response.status_code == 200, (name, response.text)
        tags[name] = response.headers["etag"]
    assert len(set(tags.values())) == len(tags), tags


MARKED_LISTS = {
    "/api/v1/servers",
    "/api/v1/servers/{server}/shares",
    "/api/v1/shares/{share}/acl",
    "/api/v1/shares/{share}/root-acl",
    "/api/v1/resources/{resource}/acl",
    "/api/v1/principals/{trustee}/shares",
    "/api/v1/principals",
    "/api/v1/groups/{identifier}/members",
    "/api/v1/access/principals/{identifier}/resources",
    "/api/v1/access/principals/{identifier}/shares",
}


def test_every_marked_list_reads_the_marker(production: Settings) -> None:
    """RV07: each of the ten routes (or the module helper it calls) builds its marker."""
    from fastapi.routing import APIRoute, iter_route_contexts

    endpoints = {
        context.path_format: context.original_route.endpoint
        for context in iter_route_contexts(list(create_app(production).routes))
        if isinstance(context.original_route, APIRoute)
        and "GET" in (context.original_route.methods or ())
    }
    assert set(endpoints) >= MARKED_LISTS
    for path in MARKED_LISTS:
        source = contracts._route_source(endpoints[path])
        assert "list_coverage(session, caller)" in source, path


# --- B15: C19 refs through the recorded pair (CD-B15-10, plan §2 ADG steps 3-4) -------------

[APOLLO] = [item for item in investigations() if item["id"] == "apollo"]
APOLLO_SID: str = APOLLO["person"]["sid"]
APOLLO_ACCOUNT: str = (
    build_canon().employees_by_id[APOLLO["person"]["employee_id"]].account_canonical_id
)
HELD_GROUP = build_canon().group("sec-share-design-write")


def held_answer() -> AccessExplanationResponse:
    """``access_answer`` with a held person and a held catalogue group on its chain."""
    answer = access_answer()
    swap = {SID: APOLLO_SID, GROUP: HELD_GROUP.sid}
    nodes = [
        node.model_copy(update={"key": swap.get(node.key, node.key)}) for node in answer.graph.nodes
    ]
    return answer.model_copy(
        update={
            "subject": PrincipalSummary(key=APOLLO_SID, sid=APOLLO_SID, resolved=True),
            "graph": answer.graph.model_copy(update={"nodes": nodes}),
        }
    )


def held_item() -> ItemDetailResponse:
    detail = item_detail()
    return detail.model_copy(
        update={"item": detail.item.model_copy(update={"principal_key": APOLLO_SID})}
    )


def _refs(node: Any) -> list[dict[str, Any]]:
    """Every C15 reference in a document (subject, related, candidates, hop ends)."""
    found: list[dict[str, Any]] = []
    if isinstance(node, dict):
        if isinstance(node.get("resolution"), str):
            found.append(node)
        for value in node.values():
            found += _refs(value)
    elif isinstance(node, list):
        for value in node:
            found += _refs(value)
    return found


def _documents(dataset: dict[str, str] | None) -> list[dict[str, Any]]:
    return [
        ex.access_document(
            held_answer(), coverage=None, newer_basis="none", evaluated_at=NOW, dataset=dataset
        ),
        ex.ambiguous_access_document(
            "S-1-5-32-544",
            [{"key": "fs01|S-1-5-32-544"}, {"key": "fs02|S-1-5-32-544"}],
            token="basis-1",
            as_of=AT,
            evaluated_at=NOW,
            dataset=dataset,
        ),
        ex.risk_document(
            finding(), evaluation(), current_token="basis-1", evaluated_at=NOW, dataset=dataset
        ),
        ex.governance_document(
            held_item(), decide=DECIDE, audit={}, evaluated_at=NOW, dataset=dataset
        ),
    ]


class TestB15C19Refs:
    def test_the_apollo_subject_is_exact_with_the_projections_account(self) -> None:
        document = _valid(
            ex.access_document(
                held_answer(), coverage=None, newer_basis="none", evaluated_at=NOW, dataset=DATASET
            )
        )
        assert document["subject"] == {
            "resolution": "exact",
            "canonical_id": APOLLO_ACCOUNT,
            "kind": "account",
            "app_local": {"application": "adg", "type": "principal", "id": APOLLO_SID},
            "dataset": DATASET,
        }
        [path] = document["paths"]["items"]
        membership, trustee, grant = path["hops"]
        assert membership["from"]["canonical_id"] == APOLLO_ACCOUNT
        assert (membership["to"]["kind"], membership["to"]["canonical_id"]) == (
            "group",
            HELD_GROUP.canonical_id,
        )
        assert trustee["from"] == membership["to"]
        # The ACE and the folder are ADG-owned: never a canonical id.
        for ref in (trustee["to"], grant["from"], grant["to"], *document["related"]):
            assert ref["resolution"] == "unavailable_projection" and "canonical_id" not in ref

    def test_the_governance_principal_is_exact(self) -> None:
        document = _valid(
            ex.governance_document(
                held_item(), decide=DECIDE, audit={}, evaluated_at=NOW, dataset=DATASET
            )
        )
        principal, target = document["related"]
        assert (principal["resolution"], principal["canonical_id"]) == ("exact", APOLLO_ACCOUNT)
        assert target["resolution"] == "unavailable_projection"
        assert document["subject"]["resolution"] == "unavailable_projection"

    def test_every_ref_carrying_a_held_pair_is_exact_and_no_other(self) -> None:
        """Completeness (probe ``b15.c19_mapped``): a resolver that maps the subject and drops
        the rest fails here."""
        pairs = recorded_pairs()
        exact = 0
        for document in _documents(DATASET):
            _valid(document)
            for ref in _refs(document):
                field = ex.PAIR_FIELDS.get(ref["app_local"]["type"])
                held = pairs.get((field, ref["app_local"]["id"])) if field else None
                if held:
                    [(kind, canonical_id)] = held
                    assert (ref["resolution"], ref["kind"], ref["canonical_id"]) == (
                        "exact",
                        kind,
                        canonical_id,
                    )
                    exact += 1
                else:
                    assert ref["resolution"] == "unavailable_projection", ref
                    assert "canonical_id" not in ref
        assert exact == 5  # subject, two hop ends of the person, group twice; governance principal

    def test_a_sid_absent_from_the_projection_is_unavailable(self) -> None:
        ref = ex._ref(DATASET, "principal", SID)
        assert ref["resolution"] == "unavailable_projection"
        assert ref["reason"] == ex.NOT_IN_PROJECTION and ref["dataset"] == DATASET

    @pytest.mark.parametrize("app_type", ["principal", "group", "assumed_trustee"])
    @pytest.mark.parametrize("sid", ["S-1-1-0", "S-1-5-11", "S-1-5-32-544", "fs01|S-1-5-32-544"])
    def test_a_well_known_or_builtin_sid_is_unavailable(self, app_type: str, sid: str) -> None:
        ref = ex._ref(DATASET, app_type, sid)
        assert ref["resolution"] == "unavailable_projection" and "canonical_id" not in ref
        assert ref["reason"] == ex.NOT_IN_PROJECTION

    def test_a_non_catalogue_group_is_never_matched(self) -> None:
        outside = [g for g in vendor.records("groups.jsonl") if not g["legacy_name"]]
        assert len(outside) == 303 and all(g["sid"] is None for g in outside)
        paired = {cid for found in recorded_pairs().values() for _, cid in found}
        assert not paired & {g["canonical_id"] for g in outside}
        for group in outside:
            for app_id in (group["canonical_id"], group["name"], "None"):
                assert ex._ref(DATASET, "group", app_id)["resolution"] == "unavailable_projection"

    def test_an_adg_owned_type_never_reads_the_projection(self) -> None:
        """A held SID under an ADG-owned type (a review item, a folder) is not paired."""
        for app_type in ("review_item", "ntfs_resource", "smb_share", "risk_finding", "ntfs_ace"):
            ref = ex._ref(DATASET, app_type, APOLLO_SID)
            assert ref["resolution"] == "unavailable_projection"
            assert ref["reason"] != ex.NOT_IN_PROJECTION  # named as ADG-owned instead

    def test_a_held_file_server_name_is_exact(self) -> None:
        host = next(h for h in vendor.records("hosts.jsonl") if h["role"] == "file_server")
        ref = ex._ref(DATASET, "server", host["name"])
        assert (ref["resolution"], ref["kind"], ref["canonical_id"]) == (
            "exact",
            "host",
            host["canonical_id"],
        )
        dc = next(h for h in vendor.records("hosts.jsonl") if h["role"] != "file_server")
        assert ex._ref(DATASET, "server", dc["name"])["resolution"] == "unavailable_projection"

    def test_two_records_carrying_one_sid_are_ambiguous_none_chosen(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        planted = {("sid", SID): (("group", "grp_00AT72KZTM5Q"), ("account", "acc_2NTM6Z0MYWEJ"))}
        monkeypatch.setattr(canon_module, "recorded_pairs", lambda: planted)
        ref = ex._ref(DATASET, "principal", SID)
        assert ref == {
            "resolution": "ambiguous",
            "candidates": ["acc_2NTM6Z0MYWEJ", "grp_00AT72KZTM5Q"],
            "app_local": {"application": "adg", "type": "principal", "id": SID},
            "dataset": DATASET,
        }
        assert not errors("entity-reference", ref)
        document = _valid(
            ex.access_document(
                access_answer(),
                coverage=None,
                newer_basis="none",
                evaluated_at=NOW,
                dataset=DATASET,
            )
        )
        assert document["subject"]["resolution"] == "ambiguous"

    def test_the_bare_sid_ambiguity_path_still_answers_undetermined(self) -> None:
        document = _valid(_documents(DATASET)[1])
        assert document["determination"]["status"] == "undetermined"
        assert [gap["gap_kind"] for gap in document["evidence_gaps"]["items"]] == ["ambiguous"]
        assert document["subject_resolution"]["state"] == "ambiguous"
        for ref in [document["subject"], *document["subject_resolution"]["candidates"]]:
            assert ref["resolution"] == "unavailable_projection" and "canonical_id" not in ref

    def test_a_null_c3_serves_only_null_dataset_refs(self) -> None:
        for document in _documents(None):
            _valid(document)
            refs = _refs(document)
            assert refs
            for ref in refs:
                assert ref["dataset"] is None
                assert ref["resolution"] == "unavailable_projection" and "canonical_id" not in ref
                assert ref["reason"] == NULL_DATASET_REASON

    def test_a_null_dataset_never_reads_the_projection(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Production data is never paired against the synthetic projection."""

        def refuse() -> None:
            raise AssertionError("the projection was read")

        monkeypatch.setattr(canon_module, "recorded_pairs", refuse)
        assert ex._ref(None, "principal", APOLLO_SID)["dataset"] is None

    def test_the_c15_dataset_is_null_exactly_when_no_projection_is_served(
        self, production: Settings, hosted_demo: Settings
    ) -> None:
        """CD-B15-9, stated as the rule rather than as the coupling it used to be.

        C15's ``dataset`` answers *which synthetic-enterprise projection the canonical ids come
        from*, and it is null exactly when the deployment serves none. Until D-08 that was the
        same thing as "C3 is null", because the only deployment with C3 provenance was a
        projection of synthetic-enterprise. It is no longer: the reference estate now has C3
        provenance **of its own** (`app.demo_mode.reference`, a constructed estate with its own
        1.0.0 baseline) and still serves no synthetic-enterprise projection, so its C15 stays
        null and every reference to a canonical entity stays ``unavailable_projection``.

        The deviation that leaves is recorded rather than hidden: ``entity-reference``'s null
        branch is *described* as "the producing deployment serves no synthetic dataset (its C3
        dataset is null)", and the parenthetical no longer follows from the clause. Validation
        is unaffected - a null dataset is valid with ``unavailable_projection``, which is the
        only resolution the estate's refs carry.
        """
        for settings in (
            production,
            hosted_demo,
            contracts._demo_settings(CANONICAL_DATASET, None),
        ):
            c3 = info_document(settings)["dataset"]
            assert (c15_dataset(settings) is None) is (c3 is None)
        assert c15_dataset(hosted_demo) == DATASET

        reference = contracts._demo_settings("adg-reference-estate", None)
        assert c15_dataset(reference) is None
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(build_info, "source_revision", lambda: contracts.SOURCE)
            assert info_document(reference)["dataset"] is not None  # C3 provenance of its own
            assert c15_dataset(reference) is None  # and no SE projection

    async def test_a_production_route_labels_every_ref_null(
        self, client: AsyncClient, stubbed: dict[str, Any]
    ) -> None:
        stubbed["answer"] = held_answer()
        response = await client.get("/api/v1/explanations/access", params=QUERY)
        assert response.status_code == 200, response.text
        refs = _refs(_valid(response.json()))
        assert refs and all(ref["dataset"] is None for ref in refs)

    async def test_a_canonical_demo_route_serves_the_exact_subject(
        self, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        settings = contracts._demo_settings(CANONICAL_DATASET, None)
        stubbed["answer"] = held_answer()

        async def native(key: str, session: Any, settings: Any) -> FindingDetailView:
            return finding()

        class Report:
            def __init__(self, session: Any) -> None:
                pass

            async def evaluation_basis(self, evaluation_id: UUID) -> EvaluationBasis:
                return evaluation(token=BASIS.token)

        monkeypatch.setattr(risks_api, "risk_finding", native)
        monkeypatch.setattr(explanations, "RiskReportRepository", Report)
        app = create_app(settings)
        app.state.database = SessionStubDatabase()
        headers = {"Authorization": f"Bearer {token_for_roles(settings, Role.ADMIN)}"}
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver", headers=headers
        ) as active:
            access = await active.get("/api/v1/explanations/access", params=QUERY)
            risk = await active.get(f"/api/v1/explanations/risk-findings/{'a' * 64}")
        assert access.status_code == 200, access.text
        subject = _valid(access.json())["subject"]
        assert (subject["resolution"], subject["canonical_id"]) == ("exact", APOLLO_ACCOUNT)
        # The risk route labels by the deployment's own settings, not the process-wide ones.
        assert risk.status_code == 200, risk.text
        assert _valid(risk.json())["subject"]["dataset"] == DATASET

    async def test_a_canonical_demo_labels_the_governance_and_bare_sid_documents(
        self, stubbed: dict[str, Any], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Review F1: the two other C19 wirings carry the deployment's non-null dataset."""
        from types import SimpleNamespace

        from fastapi import HTTPException

        settings = contracts._demo_settings(CANONICAL_DATASET, None)

        async def native(item_id: UUID, session: Any) -> ItemDetailResponse:
            return held_item()

        class Service:
            def __init__(self, session: Any) -> None:
                pass

            async def get_item(self, item_id: UUID) -> Any:
                return SimpleNamespace(campaign_id=uuid4())

            async def get_campaign(self, campaign_id: UUID) -> Any:
                return campaign()

            async def answer_refusal(self, item: Any, subject: str) -> str | None:
                return None

        class Repository:
            def __init__(self, session: Any) -> None:
                pass

            async def decision_events(self, item_id: UUID, ids: Any) -> dict[UUID, Any]:
                return {}

        async def ambiguous(session: Any, basis: Any, **_: Any) -> Any:
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "two",
                    "candidates": [
                        {"key": "fs01|S-1-5-32-544", "host_key": "fs01"},
                        {"key": "fs02|S-1-5-32-544", "host_key": "fs02"},
                    ],
                },
            )

        monkeypatch.setattr(governance_api, "get_item", native)
        monkeypatch.setattr(explanations, "GovernanceService", Service)
        monkeypatch.setattr(explanations, "GovernanceRepository", Repository)
        monkeypatch.setattr(explanations, "build_explanation", ambiguous)
        app = create_app(settings)
        app.state.database = SessionStubDatabase()
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as active:
            governance = await active.get(
                f"/api/v1/explanations/governance-items/{ITEM}",
                headers={"Authorization": f"Bearer {token_for_roles(settings, Role.REVIEWER)}"},
            )
            bare = await active.get(
                "/api/v1/explanations/access",
                params={**QUERY, "principal": "S-1-5-32-544"},
                headers={"Authorization": f"Bearer {token_for_roles(settings, Role.ADMIN)}"},
            )
        assert governance.status_code == 200, governance.text
        document = _valid(governance.json())
        principal, _ = document["related"]
        assert (principal["resolution"], principal["canonical_id"]) == ("exact", APOLLO_ACCOUNT)
        assert all(ref["dataset"] == DATASET for ref in _refs(document))
        assert bare.status_code == 200, bare.text
        document = _valid(bare.json())
        assert document["subject_resolution"]["state"] == "ambiguous"
        refs = _refs(document)
        assert len(refs) == 3 and all(ref["dataset"] == DATASET for ref in refs)
