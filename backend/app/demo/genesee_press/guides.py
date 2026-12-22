r"""The guided walkthroughs (ebm-contracts 1.1.0 C14 ``guide``, B14 design §7.1).

Five guides over the objects the golden scenarios, the Apollo investigation and the recovery
drill already name, so the guide, the scenario list and the tests describe the same folders,
people, groups and instants. Step paths are concrete: SIDs, UNC paths and instants come from
the dataset, never from an engine result (C14 rule 9); a value an earlier step returns (a
comparison id, a run id) is a binding the client fills in.

Every outcome is an authored statement naming the test that asserts it on this dataset
(D-B14-1); ``TestTheGuidedWalkthroughs`` in ``tests/db/test_genesee_press_demo.py`` also walks
every step as every listed persona. A guide whose objects do not resolve is withheld, never
served half-built.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Final
from urllib.parse import quote

from app.changes.service import COMPARISON_WINDOW_MS
from app.demo.genesee_press import vendor
from app.demo.genesee_press.canon import Canon
from app.demo_mode.datasets import (
    DemoComparison,
    DemoGuide,
    DemoInvestigation,
    DemoScenario,
    ScenarioSubject,
)

__all__ = ["BUILDERS", "GUIDE_IDS", "build_guides"]

logger = logging.getLogger(__name__)

GUIDE_IDS: Final = (
    "adg-guide-nested-group-access",
    "adg-guide-ambiguous-identity",
    "adg-guide-incomplete-coverage",
    "adg-guide-permission-change-comparison",
    "adg-guide-comparison-recovery",
)

ACL: Final = ("GET", "/api/v1/resources/{resource}/acl")
PAIR_PATHS: Final = ("GET", "/api/v1/access/paths/principals/{identifier}/resources/{resource}")
MEMBERSHIP_PATHS: Final = ("GET", "/api/v1/principals/{identifier}/membership-paths")
SCAN_RUN: Final = ("GET", "/api/v1/scan-runs/{run_id}")
SCAN_RUNS: Final = ("GET", "/api/v1/scan-runs")
EXPLAIN: Final = ("GET", "/api/v1/access/explain")
COVERAGE: Final = ("GET", "/api/v1/collection/coverage")
STATUS: Final = ("GET", "/api/v1/collection/status")
RISK_SUMMARY: Final = ("GET", "/api/v1/risks/summary")
COMPARE: Final = ("GET", "/api/v1/changes/compare")
IMPACT: Final = ("GET", "/api/v1/changes/impact")

SYSTEM_SID: Final = "S-1-5-18"
SHARED: Final = r"\\GP-FS-01\Shared"
#: The share of the point-in-time comparison: on 2026-09-15 its Campaigns folder's All Staff
#: entry was replaced by one for MKT-Demand-Gen (estate.py), between the first scan and the
#: latest.
MARKETING_SHARE: Final = "GP-MKT-FS01|Marketing"
MARKETING: Final = r"\\GP-MKT-FS01\Marketing"

_TESTS: Final = "backend/tests/db/test_genesee_press_demo.py"
WALK: Final = f"{_TESTS}::TestTheGuidedWalkthroughs::test_every_step_answers_every_listed_persona"
SIGNED_IN: Final = "Signed in as one of the listed personas."
RESET: Final = "The demo database holds the canonical Genesee Press reset."


def _test(node: str) -> str:
    return f"{_TESTS}::{node}"


def _path(route: tuple[str, str], **values: str) -> str:
    """The route template with each ``{name}`` percent-encoded; ``_`` stays a placeholder."""
    return re.sub(r"\{(\w+)\}", lambda m: quote(values[m[1]], safe=""), route[1])


def _step(
    route: tuple[str, str],
    title: str,
    instruction: str,
    *,
    values: Mapping[str, str] | None = None,
    query: Mapping[str, Any] | None = None,
    outcomes: Sequence[str] = (),
    evidence: Sequence[str] = (),
) -> dict[str, Any]:
    return {
        "title": title,
        "instruction": instruction,
        "request": {
            "method": route[0],
            "path": _path(route, **(values or {})),
            "query": dict(query or {}),
        },
        "ui_path": None,
        "persona": None,
        "mutates": False,
        "outcomes": list(outcomes),
        "evidence": list(evidence),
    }


def _numbered(*steps: dict[str, Any]) -> tuple[dict[str, Any], ...]:
    return tuple({"n": n, **step} for n, step in enumerate(steps, start=1))


def _bound(step: int, pointer: str) -> dict[str, Any]:
    return {"from_step": step, "pointer": pointer}


def _run_link(step: int, pointer: str) -> dict[str, Any]:
    """The collection run that observed what step ``step`` shows (segment 4 of the path)."""
    return {
        "rel": "scan-run",
        "kind": "collection_run",
        "method": "GET",
        "path": _path(SCAN_RUN, run_id="_"),
        "path_bindings": [{"segment": 4, **_bound(step, pointer)}],
        "ref": None,
    }


def _outcome(identifier: str, statement: str, *nodes: str) -> dict[str, Any]:
    return {"id": identifier, "statement": statement, "asserted_by": [*map(_test, nodes), WALK]}


def _limit(code: str, text: str) -> dict[str, str]:
    return {"code": code, "text": text}


def _capabilities(*routes: tuple[str, str]) -> frozenset[str]:
    needed = {
        ACL: "resources:read",
        PAIR_PATHS: "access:read",
        MEMBERSHIP_PATHS: "identities:read",
        SCAN_RUN: "collectors:read",
        SCAN_RUNS: "collectors:read",
        EXPLAIN: "access:read",
        COVERAGE: "collectors:read",
        STATUS: "collectors:read",
        RISK_SUMMARY: "risks:read",
        COMPARE: "changes:read",
        IMPACT: "access:read",
    }
    return frozenset(needed[route] for route in routes)


def _guide(
    key: str,
    title: str,
    summary: str,
    *,
    objective: str,
    minutes: int,
    ui_path: str | None,
    steps: tuple[dict[str, Any], ...],
    outcomes: Sequence[dict[str, Any]],
    evidence_links: Sequence[dict[str, Any]],
    limitations: Sequence[dict[str, str]],
    routes: Sequence[tuple[str, str]],
    se_scenario_keys: Sequence[str],
    subjects: Sequence[ScenarioSubject] = (),
    resources: Sequence[str] = (),
    hosts: Sequence[tuple[str, str]] = (),
) -> DemoGuide:
    return DemoGuide(
        key=key,
        title=title,
        summary=summary,
        objective=objective,
        estimated_minutes=minutes,
        ui_path=ui_path,
        preconditions=(SIGNED_IN, RESET),
        steps=steps,
        outcomes=tuple(outcomes),
        evidence_links=tuple(evidence_links),
        limitations=tuple(limitations),
        routes=tuple(routes),
        capabilities=_capabilities(*routes),
        se_scenario_keys=tuple(se_scenario_keys),
        subjects=tuple(subjects),
        resources=tuple(resources),
        hosts=tuple(hosts),
    )


# --- the five guides --------------------------------------------------------------------------


class _Sources:
    """The dataset objects the guides are built from."""

    def __init__(
        self,
        canon: Canon,
        scenarios: Sequence[DemoScenario],
        investigations: Sequence[DemoInvestigation],
        comparisons: Sequence[DemoComparison],
    ) -> None:
        self.canon = canon
        self.scenarios = {item.key: item for item in scenarios}
        self.investigations = {item.key: item for item in investigations}
        self.comparisons = {item.key: item for item in comparisons}

    def group(self, name: str) -> ScenarioSubject:
        group = self.canon.group(name)
        return ScenarioSubject("group", name, group.sid, group.canonical_id)


def _nested_group_access(src: _Sources) -> DemoGuide:
    scenario = src.scenarios["G"]
    [person] = [s for s in scenario.subjects if s.kind == "person"]
    granted = src.group("Share_Engineering_Modify")
    folder = scenario.resource
    return _guide(
        "adg-guide-nested-group-access",
        "Nested group access: a six-level chain",
        f"Why {person.name} can modify a protected engineering folder whose ACL names one group.",
        objective=(
            f"Explain how {person.name} reaches {folder}, whose ACL names only "
            f"{granted.name}, through six nested groups, and how ADG says the answer is complete."
        ),
        minutes=6,
        ui_path="/resources/directory",
        steps=_numbered(
            _step(
                ACL,
                "Read the folder's ACL",
                "Look at which trustees the protected folder's NTFS ACL names, and when each "
                "entry was last observed.",
                values={"resource": folder},
                evidence=("acl-entries", "scan-run"),
            ),
            _step(
                PAIR_PATHS,
                "Trace the person's paths to the folder",
                "Look at whether the answer is complete and at the groups each NTFS path runs "
                "through.",
                values={"identifier": person.sid, "resource": folder},
                outcomes=("six-group-chain",),
            ),
            _step(
                MEMBERSHIP_PATHS,
                "See every membership chain into the granted group",
                f"Compare the chains into {granted.name}; one detours through APP-GitHub-Users, "
                "an application group that became a file-share dependency.",
                values={"identifier": person.sid},
                query={"group": granted.sid},
            ),
        ),
        outcomes=[
            _outcome(
                "six-group-chain",
                f"The answer is complete. One NTFS path runs from {person.name} through "
                "ENG-Payments-Oncall, ENG-Payments, Engineering-Backend, Engineering and "
                f"Engineering-FS to {granted.name}; every NTFS chain ends at {granted.name}, "
                "and the longest, eight nodes long, runs through seven groups by a detour via "
                "the application group APP-GitHub-Users.",
                "TestTheGoldenScenariosThroughTheApi::test_g_the_six_group_chain",
            )
        ],
        evidence_links=[
            {
                "rel": "acl-entries",
                "kind": "observation",
                "method": "GET",
                "path": _path(ACL, resource=folder),
                "ref": None,
            },
            _run_link(1, "/entries/0/provenance/last_observed_run_id"),
        ],
        limitations=[
            _limit(
                "bounded_traversal",
                "Traversal is bounded: complete=false would mean the paths shown are a subset, "
                "never the whole answer.",
            )
        ],
        routes=(ACL, PAIR_PATHS, MEMBERSHIP_PATHS, SCAN_RUN),
        se_scenario_keys=("gp-golden-g",),
        subjects=scenario.subjects,
        resources=(folder,),
    )


def _ambiguous_identity(src: _Sources) -> DemoGuide:
    seed = src.investigations["apollo"]
    person = seed.principal
    question = {"principal": person.sid, "resource": seed.resource}
    return _guide(
        "adg-guide-ambiguous-identity",
        "Ambiguous identity investigation",
        f"What ADG can and cannot confirm about {person.name}'s access to the Apollo folder, "
        "and about SYSTEM over a share.",
        objective=(
            "Explain which parts of an access answer rest on observed evidence, which "
            "identities ADG cannot confirm, and why it names them instead of guessing."
        ),
        minutes=7,
        ui_path="/access/investigate",
        steps=_numbered(
            _step(
                EXPLAIN,
                "Ask why the person has access",
                "Look at the verdict's certainty, the open questions, and whether any of them "
                "reaches the conclusion.",
                query=question,
                outcomes=("access-qualified", "unconfirmed-named"),
                evidence=("hop-evidence", "scan-run"),
            ),
            _step(
                ACL,
                "Read the folder's ACL",
                "Find the entry whose trustee no scan has described (resolved=false).",
                values={"resource": seed.resource},
            ),
            _step(
                EXPLAIN,
                "Ask about SYSTEM over a share",
                f"Ask the same question for SYSTEM ({SYSTEM_SID}) over {SHARED}.",
                query={"principal": SYSTEM_SID, "resource": SHARED},
                outcomes=("system-ambiguous",),
            ),
        ),
        outcomes=[
            _outcome(
                "access-qualified",
                "Access is granted and conclusive, with certainty at_least: the effective "
                "rights are Modify, read from observed ACLs, and the answer is complete.",
                "TestTheAccessInvestigation::test_access_is_observed_and_qualified_not_certain",
            ),
            _outcome(
                "unconfirmed-named",
                "Two things stay open and are named: a former employee's orphaned SID, now "
                "unresolved, and Proj-Zephyr-RW, whose membership was never collected. Both "
                "affect only the extent of the access, not whether it exists.",
                "TestTheAccessInvestigation::"
                "test_what_cannot_be_confirmed_is_named_and_does_not_reach_the_conclusion",
            ),
            _outcome(
                "system-ambiguous",
                "Over the share, SYSTEM is a computer account the question does not name: the "
                "mapping is ambiguous, the verdict is indeterminate and uncertain, and no entry "
                "is reported as granting it.",
                "TestTheSystemExplanation::"
                "test_over_the_share_it_is_ambiguous_and_contradicts_nothing",
            ),
        ],
        evidence_links=[
            {
                "rel": "hop-evidence",
                "kind": "observation",
                "method": "GET",
                "path": _path(EXPLAIN),
                "query": question,
                "ref": None,
            },
            _run_link(1, "/evidence/0/last_observed_run_id"),
        ],
        limitations=[
            _limit(
                "lower_bound",
                "Rights are a lower bound where a trustee's membership was never collected.",
            ),
            _limit(
                "system_never_resolved",
                "SYSTEM over a share is never resolved to a computer account.",
            ),
        ],
        routes=(EXPLAIN, SCAN_RUN, ACL),
        se_scenario_keys=("gp-access-investigation-apollo",),
        subjects=(person,),
        resources=(seed.resource, SHARED),
    )


def _incomplete_coverage(src: _Sources) -> DemoGuide:
    apollo = src.investigations["apollo"].resource
    names = {record["canonical_id"]: record["name"] for record in vendor.records("hosts.jsonl")}
    scoped = [
        host
        for item in vendor.header()["observations"]
        if item["scenario"] == "gp-adg-scan-history"
        for host in item["scope"]
    ]
    return _guide(
        "adg-guide-incomplete-coverage",
        "Incomplete collection coverage",
        "What the latest scans did not collect, and which answers that could change.",
        objective=(
            "Explain which scopes the scan history left incomplete, why ADG keeps their "
            "earlier evidence, and how to tell whether a given answer depends on them."
        ),
        minutes=6,
        ui_path="/collectors",
        steps=_numbered(
            _step(
                COVERAGE,
                "Read the coverage verdict",
                "Look at the verdict, the counts, and the scopes that are not collected.",
                outcomes=("coverage-incomplete",),
                evidence=("coverage",),
            ),
            _step(
                STATUS,
                "Read the collection status",
                "Look at each collector's latest run and its status.",
            ),
            _step(
                SCAN_RUNS,
                "List the scan runs",
                "Find the runs that failed or were partial.",
                evidence=("scan-runs",),
            ),
            _step(
                COVERAGE,
                "Ask whether one answer could change",
                f"Ask for the coverage relevant to {apollo}.",
                query={"resource": apollo},
                outcomes=("apollo-complete",),
            ),
            _step(
                RISK_SUMMARY,
                "Read the risk totals",
                "Look at how the totals are qualified and which scope they hold back.",
                outcomes=("risk-totals-incomplete",),
            ),
        ),
        outcomes=[
            _outcome(
                "coverage-incomplete",
                "The coverage verdict is incomplete: of 100 expected scopes 98 are collected; "
                "GP-MIG-FS01's NTFS scope is partial and GP-FS-03's is unavailable "
                "(host_unreachable), with stale evidence from the second scan.",
                "TestTheCoverageAndRecoveryDemo::"
                "test_coverage_names_the_two_scopes_the_history_left_incomplete",
            ),
            _outcome(
                "apollo-complete",
                "For the Apollo folder every relevant scope (the directory, and GP-ENG-FS01's "
                "local groups, NTFS and SMB) is complete, so the incomplete coverage could not "
                "change that answer; two scopes are incomplete elsewhere.",
                "TestTheCoverageAndRecoveryDemo::test_the_apollo_answer_reads_only_complete_scopes",
            ),
            _outcome(
                "risk-totals-incomplete",
                "The risk totals read as incomplete, not exhaustive: the 189 open findings on "
                "GP-FS-03 rest on stale evidence from the second scan.",
                "TestTheCoverageAndRecoveryDemo::"
                "test_the_risk_totals_carry_their_coverage_and_snapshot",
            ),
        ],
        evidence_links=[
            {
                "rel": "coverage",
                "kind": "observation",
                "method": "GET",
                "path": _path(COVERAGE),
                "ref": None,
            },
            {
                "rel": "scan-runs",
                "kind": "collection_run",
                "method": "GET",
                "path": _path(SCAN_RUNS),
                "ref": None,
            },
        ],
        limitations=[
            _limit(
                "expected_per_kind",
                "Collectors are expected per kind of collection, not per server.",
            ),
            _limit(
                "stale_keeps_evidence",
                "Stale means the latest scan of a scope delivered nothing; its earlier "
                "evidence is kept, never removed.",
            ),
        ],
        routes=(COVERAGE, STATUS, SCAN_RUNS, RISK_SUMMARY),
        se_scenario_keys=("gp-adg-scan-history",),
        resources=(apollo,),
        hosts=tuple((names[host], host) for host in scoped),
    )


def _permission_change_comparison(src: _Sources) -> DemoGuide:
    drill = src.comparisons["first-to-latest"]
    window = {"from": drill.at_from.isoformat(), "to": drill.at_to.isoformat()}
    removed, added = src.group("All Staff"), src.group("MKT-Demand-Gen")
    return _guide(
        "adg-guide-permission-change-comparison",
        "Permission changes in one share between two scans (point in time)",
        "What changed in one share's folder permissions between the first scan and the "
        "latest. Narrowed (D-B14-2): two instants, never two principals.",
        objective=(
            "Explain what changed in one share's folder permission entries between two "
            "instants, and what one change did to effective access."
        ),
        minutes=5,
        ui_path="/changes/compare",
        steps=_numbered(
            _step(
                COMPARE,
                "Compare the share at two instants",
                f"Compare the folder permission entries of {MARKETING} between the first scan "
                "and the latest; look at the outcome and at the Campaigns folder's entries.",
                query={**window, "share": MARKETING_SHARE, "kind": "ntfs_ace"},
                outcomes=("scoped-complete",),
                evidence=("scan-run",),
            ),
            _step(
                IMPACT,
                "Ask what one change did",
                "Open the first change's impact: effective access either side of it.",
                query={
                    "kind": _bound(1, "/changes/0/kind"),
                    "key": _bound(1, "/changes/0/key"),
                    "at": _bound(1, "/changes/0/at"),
                },
                outcomes=("impact-resolved",),
            ),
        ),
        outcomes=[
            _outcome(
                "scoped-complete",
                f"Scoped to the {MARKETING} share and to folder permission entries, the "
                "comparison is complete with no recovery offered, and it lists the Campaigns "
                f"folder's {removed.name} entry as removed and {added.name}'s as added.",
                "TestThePermissionChangeComparison::"
                "test_one_share_compared_between_two_scans_is_complete",
            ),
            _outcome(
                "impact-resolved",
                "For an entry change ADG resolves the entry's trustee against its folder at the "
                "instant before and the instant after the change, with the same engine the "
                "access pages use, and shows both answers.",
                "TestThePermissionChangeComparison::test_each_entry_change_resolves_its_impact",
            ),
        ],
        evidence_links=[_run_link(1, "/changes/0/after/opened_by_run_id")],
        limitations=[
            _limit(
                "instants_not_principals",
                "Compares two instants, not two principals: ADG has no route comparing one "
                "principal's access with another's (narrowed, D-B14-2).",
            ),
            _limit(
                "uncovered_counted",
                "Objects no scan covered at one instant are counted (unobserved_at_from, "
                "unobserved_at_to), never reported as changes.",
            ),
        ],
        routes=(COMPARE, SCAN_RUN, IMPACT),
        se_scenario_keys=("gp-adg-scan-history",),
        subjects=(removed, added),
        resources=(MARKETING,),
    )


def _comparison_recovery(src: _Sources) -> DemoGuide:
    drill = src.comparisons["first-to-latest"]
    window = {"from": drill.at_from.isoformat(), "to": drill.at_to.isoformat()}
    standard = str(COMPARISON_WINDOW_MS)
    if drill.drill_window_ms is None:
        raise LookupError("the first-to-latest comparison has no drill window")
    return _guide(
        "adg-guide-comparison-recovery",
        "Comparison failure and recovery",
        "An estate-wide comparison that cannot finish, and the narrower ones that can.",
        objective=(
            "Explain why ADG stops a comparison instead of presenting a partial list, and how "
            "its offered recoveries reach a complete answer."
        ),
        minutes=5,
        ui_path="/changes/compare",
        steps=_numbered(
            _step(
                COMPARE,
                "Launch the drill",
                "Compare the first scan with the latest inside the drill's short window; look "
                "at the outcome, the change list and the recoveries offered.",
                query={**window, "time_budget_ms": str(drill.drill_window_ms)},
                outcomes=("drill-timed-out",),
            ),
            _step(
                COMPARE,
                "Retry inside the standard window",
                "Retry the same comparison inside the standard window, naming the first attempt.",
                query={
                    **window,
                    "time_budget_ms": standard,
                    "retry_of": _bound(1, "/comparison_id"),
                },
                outcomes=("standard-window-incomplete",),
            ),
            _step(
                COMPARE,
                "Compare one kind of object",
                "Take the offered recovery for folder permission entries, naming the second "
                "attempt.",
                query={
                    **window,
                    "time_budget_ms": standard,
                    "kind": "ntfs_ace",
                    "retry_of": _bound(2, "/comparison_id"),
                },
                outcomes=("narrowed-recovers",),
                evidence=("scan-run",),
            ),
        ),
        outcomes=[
            _outcome(
                "drill-timed-out",
                "Inside the drill window the comparison times out: no change list is presented, "
                "and two recoveries are offered (retry inside the standard window, or compare "
                "one kind of object).",
                "TestTheCoverageAndRecoveryDemo::"
                "test_the_comparison_drill_times_out_then_recovers_to_complete",
            ),
            _outcome(
                "standard-window-incomplete",
                "Retried inside the standard window it names the attempt it retries but is "
                "still incomplete: estate wide, more objects lie in scope than one comparison "
                "reads per side, so both sides are cut at the same group-membership key.",
                "TestTheCoverageAndRecoveryDemo::"
                "test_the_comparison_drill_times_out_then_recovers_to_complete",
            ),
            _outcome(
                "narrowed-recovers",
                "Narrowed to folder permission entries the comparison is complete and "
                "recovered: it names the attempt it retries, finds 221 differences and offers "
                "no further recovery.",
                "TestTheCoverageAndRecoveryDemo::"
                "test_the_comparison_drill_times_out_then_recovers_to_complete",
            ),
        ],
        evidence_links=[_run_link(3, "/changes/0/after/opened_by_run_id")],
        limitations=[
            _limit(
                "estate_wide_cannot_finish",
                "An estate-wide comparison cannot finish in one request; only a narrower one can.",
            ),
            _limit("cancelled_no_recovery", "A cancelled comparison offers no recovery."),
            _limit(
                "busy_host_window",
                "On a busy host the standard window can also run out: the retry then times out "
                "instead of being cut at the object ceiling.",
            ),
        ],
        routes=(COMPARE, SCAN_RUN),
        se_scenario_keys=("gp-adg-scan-history",),
    )


#: One builder per guide, in GUIDE_IDS order.
BUILDERS: Final[tuple[Callable[[_Sources], DemoGuide], ...]] = (
    _nested_group_access,
    _ambiguous_identity,
    _incomplete_coverage,
    _permission_change_comparison,
    _comparison_recovery,
)


def build_guides(
    canon: Canon,
    scenarios: Sequence[DemoScenario],
    investigations: Sequence[DemoInvestigation],
    comparisons: Sequence[DemoComparison],
) -> tuple[DemoGuide, ...]:
    """Every guide that builds from this dataset; any other is withheld and logged."""
    sources = _Sources(canon, scenarios, investigations, comparisons)
    built: list[DemoGuide] = []
    for key, builder in zip(GUIDE_IDS, BUILDERS, strict=True):
        try:
            built.append(builder(sources))
        except Exception as failure:  # any error withholds this guide only, never half-built
            logger.warning(
                "demo.guide.withheld",
                extra={"guide": key, "error": type(failure).__name__, "why": str(failure)},
            )
    return tuple(built)
