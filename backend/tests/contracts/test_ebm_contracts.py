"""L1 contract tests: ADG's own responses against the vendored ebm-contracts 1.2.0.

contract-test-spec.md §4, hermetic: every response here comes from ADG's ASGI application
in-process with a stub database, or from the pure view functions over records ADG already
holds. What needs a seeded PostgreSQL (walking a real paged route, a real route refusing a
malformed cursor) is in ``tests/db/test_ebm_contracts_db.py`` and runs on K3s.

Applicability (contracts.md): C8 applies to the new routes only (they refuse unknown names); C9
search is COMPATIBLE and already covered by the search tests; C11 is covered by
``tests/test_health_api.py`` and ``tests/test_schema_revision.py``; C13 is the session block
asserted under C2.
"""

from __future__ import annotations

import ast
import base64
import copy
import dataclasses
import hashlib
import inspect
import json
import logging
import re
import uuid
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar, NoReturn, cast
from unittest.mock import MagicMock
from urllib.parse import quote

import pytest
from fastapi import Depends, FastAPI, Query
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, iter_route_contexts
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event
from sqlalchemy.exc import InvalidRequestError, OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.pool import QueuePool

from app import build_info
from app import db as db_module
from app import main as main_module
from app.api import access as access_api
from app.api import ebm, ebm_views
from app.api import graph as graph_api
from app.api import remediation as remediation_api
from app.api import scan_runs as scan_runs_api
from app.api.deps import SESSION_PROVIDERS, Session, get_machine_session, get_session
from app.api.errors import MESSAGES, REQUEST_ID_PATTERN
from app.api.pagination import (
    InvalidCursor,
    OffsetPageInfo,
    PageInfo,
    decode_keyset_cursor,
    encode_keyset_cursor,
    encode_offset_cursor,
    offset_start,
)
from app.api.remediation import _offset_page
from app.api.scan_runs import ScanRunCompletedResponse
from app.auth.roles import ACTIVE_ROLES, Capability, Role, capabilities_for
from app.config import Settings, build_settings
from app.contracts.ebm import LOCK_PATH, VENDOR_DIR, lock
from app.contracts.query import (
    DIRECT_ENGINE,
    QUERIES,
    QueryTableError,
    declare,
    document_query_timeouts,
)
from app.db import (
    MACHINE_STATEMENT_TIMEOUT_MS,
    REQUEST_STATEMENT_TIMEOUT_MS,
    ConnectivityResult,
    Database,
    connect_args,
    is_statement_timeout,
)
from app.demo import estate as estate_module
from app.demo.genesee_press import guides, vendor
from app.demo.genesee_press.canon import build_canon
from app.demo.genesee_press.guides import GUIDE_IDS
from app.demo.genesee_press.scenarios import SE_SCENARIO_KEYS
from app.demo_mode import ingest, lifecycle, marker
from app.demo_mode import reference as reference_estate
from app.demo_mode.datasets import (
    CANONICAL_DATASET,
    cached_dataset,
    dataset_comparisons,
    dataset_guides,
    dataset_investigations,
    dataset_scenarios,
)
from app.demo_mode.policy import MUTATION_POLICY, NON_PERSISTING, effective_policy
from app.demo_mode.release import DemoReleaseError, load_release
from app.domain import ScanStatus
from app.governance.service import DriftReport, GovernanceService
from app.ingestion.service import IngestionService
from app.main import create_app
from app.repositories.provenance import ObservedRecord
from app.services.alerts import evaluate_run_after_commit, failure_code
from tests.conftest import SessionStubDatabase, StubDatabase
from tests.support.auth import auth_headers, token_for_roles
from tests.support.ebm import FORMATS, errors

DEMO_DB = "postgresql+psycopg://adg:pw@localhost:5432/adg_demo"
SOURCE = "1" * 40
UNSAFE = {"POST", "PUT", "PATCH", "DELETE"}
#: Strings that would mean a connection detail or secret reached a public document.
CANARIES = ("adg_demo", "localhost", "5432", "pw@", "psycopg", "://", "dev_auth_secret")


# --- fixtures --------------------------------------------------------------------------------


@pytest.fixture
def release_record(tmp_path: Path) -> Path:
    """A fixture ``demo-release.json`` as the synthetic-enterprise exporter writes it."""
    return _write_record(tmp_path / "demo-release.json")


def _write_record(path: Path, **changes: Any) -> Path:
    record: dict[str, Any] = {
        "schema": "genesee-press-demo-release/1",
        "application": "adg",
        "release_id": "adg-demo-2026.12.02-1",
        "application_upstream_sha": SOURCE,
        "exporter": {"repository": "40ozs/synthetic-enterprise", "tool_sha256": "a" * 64},
    }
    record.update(changes)
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return path


@pytest.fixture(autouse=True)
def built_from_source(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every test runs as an image built from SOURCE (``python -m app.build_info``)."""
    monkeypatch.setattr(build_info, "source_revision", lambda: SOURCE)


#: The hosted demo's public account list (docs/deployment/cloudflare-demo.md §4). A release
#: deployment refuses the default list, which offers 'admin' (B12 T12).
HOSTED_DEV_AUTH_USERS = (
    "viewer:viewer:Demo Viewer,planner:remediation_planner:Demo Remediation Planner"
)


#: The reference estate's fixed instant, as app.demo.estate defines it, serialised the way
#: the runtime-info document carries it.
ESTATE_EPOCH = estate_module.EPOCH.isoformat()
#: The digest of the reference estate as of its 1.0.0 baseline (D-08, 2026-12-18). Recorded
#: here so a change to the estate has to pass through a version decision. Moved once already
#: for D08R-3 (the digest did not cover the probes and metadata a consumer reads) and again here
#: for the independent review of a936915 (it also missed each generation's evaluated_at, served
#: via app/api/demo.py's risk_evaluated_at and already covered for the sibling genesee-press
#: dataset) - the estate itself is unchanged both times, only what the digest covers is.
ESTATE_MANIFEST_SHA256 = "04bee9c67c81fc4b966d8bee025cb71d5740eb9625ff6d93de3a67db4e88f34f"


def _demo_settings(dataset: str, record: Path | None) -> Settings:
    return build_settings(
        environment="test",
        log_format="text",
        runtime_mode="demo",
        database_url=DEMO_DB,
        demo_dataset=dataset,
        demo_release_record="" if record is None else str(record),
        **({} if record is None else {"dev_auth_users": HOSTED_DEV_AUTH_USERS}),
    )


@pytest.fixture
def production() -> Settings:
    return build_settings(environment="development", log_format="text")


@pytest.fixture
def hosted_demo(release_record: Path) -> Settings:
    """A demo deployment of an exported release: ``mode: demo``."""
    return _demo_settings(CANONICAL_DATASET, release_record)


@pytest.fixture
def dev_demo() -> Settings:
    """Synthetic data without a release record: a developer's demo, not ``mode: demo``."""
    return _demo_settings(CANONICAL_DATASET, None)


async def _client(settings: Settings) -> AsyncClient:
    app = create_app(settings)
    app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))
    return AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://testserver",
    )


@pytest.fixture
async def demo_client(hosted_demo: Settings) -> AsyncIterator[AsyncClient]:
    async with await _client(hosted_demo) as client:
        yield client


@pytest.fixture
async def production_client(production: Settings) -> AsyncIterator[AsyncClient]:
    async with await _client(production) as client:
        yield client


def _assert_valid(target: str, instance: Any) -> None:
    problems = errors(target, instance)
    assert not problems, f"{target}: {problems}"


def _served(settings: Settings) -> set[tuple[str, str]]:
    return {
        (method.upper(), path)
        for path, item in create_app(settings).openapi()["paths"].items()
        for method in item
    }


def _routes(settings: Settings) -> list[tuple[str, APIRoute, list[Any]]]:
    """Every APIRoute as (full path, route, include-time dependency callables).

    FastAPI 0.165 keeps included routers lazy, so ``app.routes`` holds the routers, not
    their routes; this walks into them.
    """
    found: list[tuple[str, APIRoute, list[Any]]] = []

    def walk(routes: list[Any], prefix: str, extra: list[Any]) -> None:
        for route in routes:
            if isinstance(route, APIRoute):
                found.append((prefix + route.path, route, extra))
            elif hasattr(route, "original_router"):
                context = route.include_context
                calls = [d.dependency for d in context.dependencies]
                walk(route.original_router.routes, prefix + context.prefix, extra + calls)

    walk(create_app(settings).routes, "", [])
    assert len(found) > 50, "the route table walk found too few routes"
    return found


def _dependencies(dependant: Dependant) -> Iterator[Dependant]:
    for child in dependant.dependencies:
        yield child
        yield from _dependencies(child)


def _required_capabilities(route: APIRoute) -> set[object]:
    found: set[object] = set()
    for dependency in _dependencies(route.dependant):
        closure = getattr(dependency.call, "__closure__", None) or ()
        found |= {cell.cell_contents for cell in closure}
    return found


#: The app's reset entry points (C13): the CLI reset, its wipe, its migration, its marker.
RESET_ENTRY_POINTS: frozenset[object] = frozenset(
    {lifecycle.reset_demo, lifecycle._wipe_demo_owned, lifecycle._migrate, marker.write_marker}
)


def _reachable(start: list[Any]) -> set[object]:
    """Every app function named, transitively, by the code of the functions in ``start``."""
    seen: set[object] = set()
    stack = [inspect.unwrap(f) for f in start if callable(f)]
    while stack:
        function = stack.pop()
        code = getattr(function, "__code__", None)
        if function in seen or code is None or not function.__module__.startswith("app."):
            continue
        seen.add(function)
        namespace = function.__globals__
        modules = [
            m for m in namespace.values() if inspect.ismodule(m) and m.__name__.startswith("app.")
        ]
        codes = [code]
        while codes:
            current = codes.pop()
            codes += [c for c in current.co_consts if inspect.iscode(c)]
            for name in current.co_names:
                candidates = [namespace.get(name), *(getattr(m, name, None) for m in modules)]
                stack += [inspect.unwrap(c) for c in candidates if inspect.isfunction(c)]
    return seen


# --- §2 vendoring ----------------------------------------------------------------------------


class TestVendoredSchemas:
    def test_every_vendored_file_matches_the_lock(self) -> None:
        pinned = lock()
        on_disk = {
            path.relative_to(VENDOR_DIR).as_posix()
            for path in VENDOR_DIR.rglob("*")
            if path.is_file() and path != LOCK_PATH
        }
        assert on_disk == set(pinned["files"]), "a vendored file is missing or not in the lock"
        for name, digest in pinned["files"].items():
            # .gitattributes stores text as LF, so these are the bytes git holds.
            assert hashlib.sha256((VENDOR_DIR / name).read_bytes()).hexdigest() == digest, name

    def test_the_lock_names_the_frozen_set(self) -> None:
        pinned = lock()
        assert (pinned["contract_set"], pinned["version"]) == ("ebm-contracts", "1.2.0")
        assert re.fullmatch(r"enterprise-backend-modernization@[0-9a-f]{40}", pinned["source"])

    def test_a_malformed_date_time_fails(self) -> None:
        assert not FORMATS.conforms("yesterday", "date-time")
        assert not FORMATS.conforms("2026-02-30T00:00:00Z", "date-time")
        assert FORMATS.conforms("2026-10-01T12:00:00.5+02:00", "date-time")

    @pytest.mark.parametrize("expect_valid", [True, False], ids=["valid", "invalid"])
    def test_the_vendored_examples_behave(self, expect_valid: bool) -> None:
        folder = VENDOR_DIR / "examples" / ("valid" if expect_valid else "invalid")
        examples = sorted(folder.glob("*.json"))
        assert examples
        wrong = [
            path.name
            for path in examples
            if (not errors(path.stem.split("--", 1)[0], json.loads(path.read_text("utf-8"))))
            is not expect_valid
        ]
        assert not wrong


# --- C1 / C3 / C4 ----------------------------------------------------------------------------


class TestRuntimeInfo:
    async def test_production_answers_without_demo_release_or_dataset(
        self, production_client: AsyncClient
    ) -> None:
        response = await production_client.get("/api/v1/demo/info")
        body = response.json()

        assert response.status_code == 200
        _assert_valid("runtime-info", body)
        assert body["demo"] is None and body["application"]["release"] is None
        assert body["dataset"] is None
        assert body["deployment"]["data_classification"] == "PRODUCTION"
        # ADG data_source collectors -> live_integrations true (contracts.md C1).
        assert body["deployment"]["live_integrations"] is True

    async def test_it_is_public(self, production_client: AsyncClient) -> None:
        assert (await production_client.get("/api/v1/demo/info")).status_code == 200

    async def test_a_hosted_demo_reports_its_release(
        self, demo_client: AsyncClient, release_record: Path
    ) -> None:
        body = (await demo_client.get("/api/v1/demo/info")).json()
        release = body["application"]["release"]

        _assert_valid("runtime-info", body)
        assert body["deployment"] == {
            "mode": "demo",
            "native_mode": "demo",
            "data_classification": "SYNTHETIC",
            "live_integrations": False,
        }
        assert release["release_id"] == "adg-demo-2026.12.02-1"
        assert release["exporter_tool_sha256"] == "a" * 64
        assert release["canonical_source_revision"] == SOURCE
        assert (
            release["release_record_sha256"]
            == hashlib.sha256(release_record.read_bytes()).hexdigest()
        )
        assert body["application"]["source_revision"] == release["canonical_source_revision"]
        assert "synthetic" in body["demo"]["notice"]

    async def test_the_dataset_is_the_committed_lock(self, demo_client: AsyncClient) -> None:
        dataset = (await demo_client.get("/api/v1/demo/info")).json()["dataset"]
        pinned = vendor.lock()
        clock = vendor.manifest()["clock"]

        assert dataset == {
            "repository": pinned["repository"],
            "commit": pinned["commit"],
            "contract_version": pinned["contract_version"],
            "dataset": pinned["dataset"],
            "projection": pinned["projection"],
            "snapshots": [
                {"name": pinned["snapshot"], "manifest_sha256": pinned["manifest_sha256"]}
            ],
            "clock": {"anchor": clock["anchor"], "as_of": clock["as_of"]},
            "app_dataset_key": CANONICAL_DATASET,
        }

    def test_source_revision_comes_from_the_build_not_the_record(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(build_info, "source_revision", lambda: None)
        assert ebm.info_document(production)["application"]["source_revision"] is None
        monkeypatch.setattr(build_info, "source_revision", lambda: "2" * 40)
        assert ebm.info_document(production)["application"]["source_revision"] == "2" * 40

    @pytest.mark.parametrize("built", ["2" * 40, None], ids=["other-commit", "no-build-info"])
    async def test_a_release_deployment_of_another_build_refuses_to_start(
        self,
        hosted_demo: Settings,
        monkeypatch: pytest.MonkeyPatch,
        built: str | None,
    ) -> None:
        monkeypatch.setattr(build_info, "source_revision", lambda: built)
        app = create_app(hosted_demo)
        with pytest.raises(DemoReleaseError, match="release record names"):
            async with app.router.lifespan_context(app):
                pass  # pragma: no cover - startup refuses first

    async def test_a_matching_release_deployment_passes_the_release_check(
        self, hosted_demo: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        reached: list[bool] = []

        async def verified(*_: object) -> Any:
            reached.append(True)
            raise RuntimeError("stop after the release check")

        monkeypatch.setattr(main_module, "verify_demo_startup", verified)
        app = create_app(hosted_demo)
        with pytest.raises(RuntimeError, match="stop after"):
            async with app.router.lifespan_context(app):
                pass  # pragma: no cover
        assert reached == [True]

    @pytest.mark.parametrize(
        "change",
        [
            {"release_id": "Not A Release"},
            {"application_upstream_sha": "abc123"},
            {"exporter": {"repository": "40ozs/synthetic-enterprise", "tool_sha256": "a" * 10}},
            {"release_id": 7},
        ],
        ids=["release-id", "short-sha", "short-tool-digest", "non-string"],
    )
    def test_a_malformed_release_record_is_refused(
        self, tmp_path: Path, change: dict[str, Any]
    ) -> None:
        record = _write_record(tmp_path / "bad.json", **change)
        with pytest.raises(DemoReleaseError, match="not a valid value"):
            load_release(str(record))

    def test_synthetic_data_without_a_release_is_not_mode_demo(self, dev_demo: Settings) -> None:
        body = ebm.info_document(dev_demo)

        _assert_valid("runtime-info", body)
        assert body["deployment"]["mode"] == "test"
        assert body["deployment"]["data_classification"] == "SYNTHETIC"
        assert body["demo"] is None and body["application"]["release"] is None

    def test_the_reference_estate_has_no_provenance_without_a_build_commit(
        self, monkeypatch: Any
    ) -> None:
        # D-08: a working-tree checkout knows no commit - C4 forbids deriving one from the
        # tree, git or the environment at runtime - and the contract's `commit` admits no
        # null. So here the document still carries a null dataset, and says so by failing
        # validation rather than by naming a revision nobody can vouch for.
        monkeypatch.setattr(build_info, "source_revision", lambda: None)
        body = ebm.info_document(_demo_settings("adg-reference-estate", None))
        assert body["dataset"] is None
        assert errors("runtime-info", body) == ["None is not of type 'object'"]

    def test_the_reference_estate_document_validates(self, monkeypatch: Any) -> None:
        # D-08 closes the gap the strict xfail recorded: the estate now has provenance of its
        # own, from ADG's own source records. The patched value stands in for the commit an
        # image build writes into app/_build_info.py; its digits say nothing about the shape.
        monkeypatch.setattr(build_info, "source_revision", lambda: "1" * 40)
        body = ebm.info_document(_demo_settings("adg-reference-estate", None))

        _assert_valid("runtime-info", body)
        assert body["dataset"] == {
            "repository": "40ozs/adg",
            "commit": "1" * 40,
            "contract_version": lock()["version"],
            "dataset": f"adg-reference-estate@{reference_estate.VERSION}",
            "projection": f"adg@{reference_estate.PROJECTION_VERSION}",
            "snapshots": [
                {
                    "name": reference_estate.snapshot_name(),
                    "manifest_sha256": reference_estate.manifest_sha256(),
                }
            ],
            "clock": {"anchor": ESTATE_EPOCH, "as_of": ESTATE_EPOCH},
            "app_dataset_key": "adg-reference-estate",
        }
        # None of it is the vendored lock's: the estate is not a synthetic-enterprise
        # projection, and reading its provenance from that lock would be the exact misreport
        # D-08 exists to prevent.
        pinned = vendor.lock()
        assert body["dataset"]["commit"] != pinned["commit"]
        assert body["dataset"]["dataset"] != pinned["dataset"]
        assert body["dataset"]["projection"] != pinned["projection"]

    def test_the_estate_version_is_bound_to_the_estate_it_names(self) -> None:
        # The version is truthful only while it still describes this estate. The digest is
        # recomputed from the construction itself, so changing the estate without bumping
        # app.demo_mode.reference.VERSION fails HERE rather than shipping a stale version.
        assert reference_estate.VERSION == "1.0.0"
        assert reference_estate.PROJECTION_VERSION == "1.0.0"
        assert reference_estate.snapshot_name() == "standard-baseline-1.0.0"
        assert reference_estate.manifest_sha256() == ESTATE_MANIFEST_SHA256

    def test_the_estate_digest_changes_when_the_estate_does(self, monkeypatch: Any) -> None:
        """Otherwise the binding above would pass for ever and prove nothing.

        It mutates the ESTATE, not the profile label. Comparing two profiles was the first
        version of this test and it proved only that the label is in the payload - which it is,
        so the test would have passed with the estate's content contributing nothing at all
        (independent review D08R-2).
        """
        baseline = reference_estate.manifest_sha256()
        real = estate_module.build_estate

        def one_principal_short(profile: str = "standard") -> Any:
            built = real(profile)
            return dataclasses.replace(built, principals=built.principals[:-1])

        monkeypatch.setattr(estate_module, "build_estate", one_principal_short)
        assert reference_estate.manifest_sha256() != baseline

    def test_the_estate_digest_covers_what_the_dataset_serves(self, monkeypatch: Any) -> None:
        """Not only the estate: the canonical probes and the metadata a consumer reads.

        Removing every probe used to leave the digest unchanged, so ``VERSION`` could go stale
        against the dataset actually served - the one guarantee ``VERSION`` is sold on
        (independent review D08R-3).
        """
        baseline = reference_estate.manifest_sha256()
        monkeypatch.setattr(reference_estate.ReferenceEstateDataset, "probes", lambda self: ())
        assert reference_estate.manifest_sha256() != baseline

    def test_the_estate_digest_covers_each_generations_evaluated_at(self, monkeypatch: Any) -> None:
        """A generation's ``evaluated_at`` is served (app/api/demo.py's ``risk_evaluated_at``, and
        already covered this way for the sibling genesee-press dataset) but was missing from the
        digest - found by the independent review of a936915, the same D08R-3 failure shape one
        surface further out.
        """
        baseline = reference_estate.manifest_sha256()
        real = reference_estate.ReferenceEstateDataset.generations

        def dated(self: Any) -> Any:
            return tuple(
                dataclasses.replace(g, evaluated_at=datetime(2099, 1, 1, tzinfo=UTC))
                for g in real(self)
            )

        monkeypatch.setattr(reference_estate.ReferenceEstateDataset, "generations", dated)
        assert reference_estate.manifest_sha256() != baseline

    def test_a_release_record_requires_the_canonical_dataset(self, release_record: Path) -> None:
        with pytest.raises(ValueError, match="ADG_DEMO_RELEASE_RECORD"):
            _demo_settings("adg-reference-estate", release_record)

    def test_production_refuses_a_release_record(self, release_record: Path) -> None:
        with pytest.raises(ValueError, match="ADG_DEMO_RELEASE_RECORD"):
            build_settings(environment="test", demo_release_record=str(release_record))

    @pytest.mark.parametrize(
        ("change", "why"),
        [
            ({"deployment": {"data_classification": "PRODUCTION"}}, "demo with PRODUCTION"),
            ({"dataset": None}, "demo with null dataset"),
            ({"deployment": {"live_integrations": True}}, "demo with live integrations"),
            ({"application": {"release": None}}, "demo without release"),
        ],
    )
    def test_the_schema_rejects_an_inconsistent_demo(
        self, hosted_demo: Settings, change: dict[str, Any], why: str
    ) -> None:
        body = ebm.info_document(hosted_demo)
        for key, value in change.items():
            body[key] = {**body[key], **value} if isinstance(value, dict) else value
        assert errors("runtime-info", body), why

    def test_the_schema_rejects_inconsistent_production(self, production: Settings) -> None:
        body = ebm.info_document(production)
        with_dataset = {
            **body,
            "dataset": ebm.info_document(_demo_settings(CANONICAL_DATASET, None))["dataset"],
        }
        synthetic = {
            **body,
            "deployment": {**body["deployment"], "data_classification": "SYNTHETIC"},
        }
        synthetic["deployment"]["mode"] = "production"

        assert errors("runtime-info", with_dataset)
        assert errors("runtime-info", synthetic)

    async def test_no_document_discloses_a_connection_detail(
        self, demo_client: AsyncClient, production_client: AsyncClient
    ) -> None:
        bodies = [
            (await client.get(path)).text
            for client in (demo_client, production_client)
            for path in ("/api/v1/demo/info",)
        ]
        bodies.append((await demo_client.get("/api/v1/demo/personas")).text)
        for text in bodies:
            assert not [canary for canary in CANARIES if canary in text]


class TestLiveReadOnly:
    """B12F (OD-8): a demo release is LIVE_READ_ONLY. It replaces the B08/B11 nonconformance
    record, whose expected failure (OQ-B01-1) this resolves."""

    def test_the_hosted_demo_declares_live_read_only(self, hosted_demo: Settings) -> None:
        info = ebm.info_document(hosted_demo)
        _assert_valid("runtime-info", info)
        assert info["demo"]["runtime_type"] == "LIVE_READ_ONLY"
        assert "nonconformance" not in info["demo"]

    def test_the_hosted_demo_conforms(self, hosted_demo: Settings) -> None:
        assert ebm.info_document(hosted_demo)["demo"]["runtime_type"] != "NON_CONFORMING"

    def test_the_capabilities_store_nothing(self, hosted_demo: Settings) -> None:
        document = ebm.capabilities_document(hosted_demo)
        _assert_valid("capabilities", document)
        assert document["runtime_type"] == "LIVE_READ_ONLY"
        assert "nonconformance" not in document
        assert document["session"]["reset"] is None
        assert document["session"]["terminate"] is not None
        capabilities = document["capabilities"]
        assert {c["persistence"] for c in capabilities} == {"none"}
        available = {
            (c["operations"][0]["method"], c["operations"][0]["path"])
            for c in capabilities
            if c["treatment"] == "available"
        }
        assert available == NON_PERSISTING
        preview = next(c for c in capabilities if c["id"] == "preview-a-simulation")
        assert (preview["treatment"], preview["persistence"]) == ("available", "none")
        disabled = [c for c in capabilities if c["treatment"] == "disabled"]
        assert len(disabled) == len(MUTATION_POLICY) - 3 == 28
        assert all(c["native_class"] == "unavailable" for c in disabled)
        assert all(c["reason"] for c in disabled)

    def test_a_checkout_demo_keeps_the_short_form(self, dev_demo: Settings) -> None:
        assert ebm.info_document(dev_demo)["deployment"]["mode"] == "test"
        assert ebm.capabilities_document(dev_demo) == {
            "contract": "ebm.demo-capabilities/1",
            "demo": None,
        }


# --- C2 / C13 --------------------------------------------------------------------------------


class TestCapabilities:
    async def test_a_non_demo_deployment_answers_the_short_form(
        self, production_client: AsyncClient, production: Settings
    ) -> None:
        response = await production_client.get(
            "/api/v1/demo/capabilities", headers=auth_headers(production, "viewer")
        )

        assert response.status_code == 200
        assert response.json() == {"contract": "ebm.demo-capabilities/1", "demo": None}
        _assert_valid("capabilities", response.json())

    async def test_it_keeps_the_collectors_read_gate(
        self, production_client: AsyncClient, production: Settings
    ) -> None:
        anonymous = await production_client.get("/api/v1/demo/capabilities")
        no_role = await production_client.get(
            "/api/v1/demo/capabilities",
            headers={"Authorization": f"Bearer {token_for_roles(production)}"},
        )
        assert (anonymous.status_code, no_role.status_code) == (401, 403)

    async def test_the_hosted_demo_validates(
        self, demo_client: AsyncClient, hosted_demo: Settings
    ) -> None:
        response = await demo_client.get(
            "/api/v1/demo/capabilities", headers=auth_headers(hosted_demo, "viewer")
        )
        body = response.json()

        assert response.status_code == 200
        _assert_valid("capabilities", body)
        assert body["public_reset_allowed"] is False
        assert body["session"]["reset"] is None  # C13: no route seeds, resets or migrates

    def test_every_unsafe_route_is_in_exactly_one_capability(self, hosted_demo: Settings) -> None:
        unsafe = {(m, p) for m, p in _served(hosted_demo) if m in UNSAFE}
        listed = [
            (operation["method"], operation["path"])
            for capability in ebm.capabilities_document(hosted_demo)["capabilities"]
            for operation in capability["operations"]
        ]
        assert sorted(listed) == sorted(set(listed)), "a route is in two capabilities"
        assert set(listed) == unsafe

    def test_treatments_follow_the_mutation_policy(self, hosted_demo: Settings) -> None:
        by_route = {
            (c["operations"][0]["method"], c["operations"][0]["path"]): c
            for c in ebm.capabilities_document(hosted_demo)["capabilities"]
        }
        mapped = {"supported": "available", "simulated": "simulated", "unavailable": "disabled"}
        for route, entry in effective_policy(hosted_demo).items():
            capability = by_route[route]
            assert capability["native_class"] == entry.treatment.value
            assert capability["treatment"] == mapped[entry.treatment.value]
            if capability["treatment"] == "disabled":
                assert capability["persistence"] == "none"

    def test_the_demo_scan_route_stays_admin_only(self, hosted_demo: Settings) -> None:
        """POST /api/v1/demo/scans applies the dataset's next scan generation (it never resets,
        wipes or migrates). It is a capability gated on collectors:ingest, not a public reset."""
        capabilities = ebm.capabilities_document(hosted_demo)
        assert capabilities["session"]["reset"] is None
        assert ("POST", "/api/v1/demo/scans") in {
            (o["method"], o["path"]) for c in capabilities["capabilities"] for o in c["operations"]
        }
        route = next(r for p, r, _ in _routes(hosted_demo) if p == "/api/v1/demo/scans")
        assert route.methods == {"POST"}
        assert Capability.COLLECTORS_INGEST in _required_capabilities(route)

    def test_no_route_reaches_a_reset_entry_point(self, hosted_demo: Settings) -> None:
        """C13: scan the route table for the reset entry points (reset, wipe, migrate, marker).

        The walk follows every app-module function an endpoint or its dependencies name, as
        far as it goes. It cannot see calls made through objects stored on app.state or built
        at runtime; none of the entry points is reachable that way (they are module functions).
        """
        reached: list[str] = []
        routes = _routes(hosted_demo)
        assert "/api/v1/demo/scans" in {path for path, _, _ in routes}
        for path, route, extra in routes:
            calls = [route.endpoint, *extra, *(d.call for d in _dependencies(route.dependant))]
            hit = _reachable(calls) & RESET_ENTRY_POINTS
            reached += [f"{path} -> {getattr(f, '__qualname__', f)}" for f in hit]
        assert not reached, reached

    def test_the_route_table_scan_finds_what_it_looks_for(self) -> None:
        """The walker is not vacuous: it sees the scan route's generation write, and it sees
        the CLI reset reach every entry point."""
        assert ingest.apply_generation in _reachable([lifecycle.run_synthetic_scan])
        assert not _reachable([lifecycle.run_synthetic_scan]) & RESET_ENTRY_POINTS
        assert RESET_ENTRY_POINTS - {lifecycle.reset_demo} <= _reachable([lifecycle.reset_demo])

    async def test_session_routes_answer_with_the_declared_status(
        self, hosted_demo: Settings
    ) -> None:
        session = ebm.capabilities_document(hosted_demo)["session"]
        app = create_app(hosted_demo)
        app.state.database = SessionStubDatabase()  # sign-out writes its revocation row
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as demo_client:
            login = await demo_client.post(session["create"]["path"], json={"username": "viewer"})
            bearer = {"Authorization": f"Bearer {login.json()['access_token']}"}
            me = await demo_client.get(session["read"]["path"], headers=bearer)
            terminate = await demo_client.request(
                session["terminate"]["method"], session["terminate"]["path"], headers=bearer
            )
            after = await demo_client.get(session["read"]["path"], headers=bearer)
        assert login.status_code == session["create"]["success_status"]
        assert me.status_code == session["read"]["success_status"]
        assert terminate.status_code == session["terminate"]["success_status"]
        assert after.status_code == 401  # B12 E24: a terminated session is refused

    def test_terminate_is_the_registered_route_and_null_without_development_sign_in(
        self, hosted_demo: Settings
    ) -> None:
        """B12 E24: C2 ``session.terminate`` declares the development sign-out route, which
        exists only in development auth; a tenant token cannot be revoked by ADG."""
        terminate = ebm.capabilities_document(hosted_demo)["session"]["terminate"]
        assert terminate == {"method": "POST", "path": "/auth/dev/logout", "success_status": 200}
        assert ("POST", "/auth/dev/logout") in _served(hosted_demo)

        oidc = hosted_demo.model_copy(update={"auth_mode": "oidc"})
        assert ebm.capabilities_document(oidc)["session"]["terminate"] is None


class TestCrossDocument:
    @pytest.mark.parametrize("which", ["production", "dev_demo", "hosted_demo"])
    def test_info_and_capabilities_agree(self, which: str, request: pytest.FixtureRequest) -> None:
        settings: Settings = request.getfixturevalue(which)
        info = ebm.info_document(settings)
        capabilities = ebm.capabilities_document(settings)

        if info["demo"] is None:
            assert capabilities == {"contract": "ebm.demo-capabilities/1", "demo": None}
            return
        assert capabilities["runtime_type"] == info["demo"]["runtime_type"]
        assert capabilities.get("nonconformance") == info["demo"].get("nonconformance")


# --- C5 / C6 ---------------------------------------------------------------------------------

#: ``detail`` exactly as ADG answered before the envelope existed (exception E10).
GOLDEN_401 = (
    "This endpoint requires authentication. Present an access token as "
    "'Authorization: Bearer <token>'."
)
GOLDEN_403 = (
    "This account is authenticated but has no ADG role assigned, so it can see nothing. "
    "Assign the viewer, auditor, or admin role."
)
SENTINEL = "SENTINEL-7f3c-should-never-be-returned"


class TestErrorEnvelope:
    @pytest.fixture
    async def client(self, production: Settings) -> AsyncIterator[AsyncClient]:
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))

        async def explode() -> None:
            raise RuntimeError(SENTINEL)

        async def page(cursor: str | None = Query(default=None)) -> dict[str, str | None]:
            return {"after": decode_keyset_cursor(cursor)}

        app.add_api_route("/__contract/explode", explode)
        app.add_api_route("/__contract/page", page)
        async with AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            yield client

    @staticmethod
    def _envelope(response: Any, code: str) -> dict[str, Any]:
        body = response.json()
        _assert_valid("error-envelope", body)
        assert body["error"]["code"] == code
        assert body["error"]["message"] == MESSAGES[code]
        assert body["error"]["request_id"] == response.headers["X-Request-ID"]
        return dict(body)

    async def test_a_refused_cors_preflight_is_an_envelope(self, client: AsyncClient) -> None:
        response = await client.options(
            "/api/v1/servers",
            headers={
                "Origin": "https://not-allowed.example",
                "Access-Control-Request-Method": "GET",
            },
        )
        body = response.json()
        _assert_valid("error-envelope", body)
        assert response.status_code == 400
        assert body["detail"] == "Disallowed CORS origin"  # Starlette's text, kept
        assert body["error"]["code"] == "http_400"
        assert body["error"]["request_id"] == response.headers["X-Request-ID"]

    async def test_an_allowed_cors_preflight_is_unchanged(self, client: AsyncClient) -> None:
        response = await client.options(
            "/api/v1/servers",
            headers={"Origin": "http://localhost:3000", "Access-Control-Request-Method": "GET"},
        )
        assert (response.status_code, response.text) == (200, "OK")
        assert response.headers["access-control-allow-origin"] == "http://localhost:3000"

    async def test_401(self, client: AsyncClient) -> None:
        response = await client.get("/api/v1/servers")
        assert response.status_code == 401
        assert self._envelope(response, "unauthenticated")["detail"] == GOLDEN_401
        assert response.headers["WWW-Authenticate"].startswith("Bearer")

    async def test_403(self, client: AsyncClient, production: Settings) -> None:
        response = await client.get(
            "/api/v1/servers", headers={"Authorization": f"Bearer {token_for_roles(production)}"}
        )
        assert response.status_code == 403
        assert self._envelope(response, "forbidden")["detail"] == GOLDEN_403

    async def test_404(self, client: AsyncClient) -> None:
        response = await client.get("/api/v1/no-such-route")
        assert response.status_code == 404
        assert self._envelope(response, "not_found")["detail"] == "Not Found"

    async def test_405(self, client: AsyncClient) -> None:
        response = await client.delete("/version")
        assert response.status_code == 405
        assert self._envelope(response, "method_not_allowed")["detail"] == "Method Not Allowed"
        assert response.headers["Allow"] == "GET"

    async def test_422(self, client: AsyncClient) -> None:
        response = await client.post("/auth/dev/login")
        assert response.status_code == 422
        assert self._envelope(response, "validation_failed")["detail"] == [
            {"type": "missing", "loc": ["body"], "msg": "Field required", "input": None}
        ]

    @pytest.mark.parametrize(
        "cursor",
        [
            "!!not base64url!!",
            base64.urlsafe_b64encode(b'{"x":1}').decode().rstrip("="),  # well-encoded, wrong shape
            encode_keyset_cursor("k")[:-2],  # truncated
        ],
        ids=["not-base64url", "wrong-shape", "truncated"],
    )
    async def test_a_malformed_cursor_is_invalid_cursor(
        self, client: AsyncClient, cursor: str
    ) -> None:
        response = await client.get("/__contract/page", params={"cursor": cursor})
        assert response.status_code == 422
        self._envelope(response, "invalid_cursor")

    def test_no_route_converts_invalid_cursor_into_another_error(self) -> None:
        """Every malformed cursor must reach the invalid_cursor handler (C7); the PostgreSQL
        half walks every paged route in tests/db/test_ebm_contracts_db.py."""
        api = Path(__file__).resolve().parents[2] / "app" / "api"
        catching = [
            p.name for p in api.glob("*.py") if "except InvalidCursor" in p.read_text("utf-8")
        ]
        assert not catching

    async def test_a_forced_500_returns_no_exception_text(self, client: AsyncClient) -> None:
        response = await client.get("/__contract/explode")
        assert response.status_code == 500
        assert SENTINEL not in response.text
        assert self._envelope(response, "internal_error")["detail"] == "Internal Server Error"

    async def test_readiness_503_is_not_an_envelope(self, production: Settings) -> None:
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=False, latency_ms=1.0, error="x"))
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            response = await client.get("/health/ready")
        assert response.status_code == 503
        assert "error" not in response.json()

    async def test_a_hostile_request_id_is_not_echoed(self, client: AsyncClient) -> None:
        for inbound in ("<script>", "a" * 65, "id with space", ""):
            response = await client.get("/version", headers={"X-Request-ID": inbound})
            assert response.headers["X-Request-ID"] != inbound
            assert REQUEST_ID_PATTERN.fullmatch(response.headers["X-Request-ID"])

    async def test_a_valid_request_id_is_adopted(self, client: AsyncClient) -> None:
        response = await client.get("/api/v1/servers", headers={"X-Request-ID": "trace_01-AB"})
        assert response.headers["X-Request-ID"] == "trace_01-AB"
        assert response.json()["error"]["request_id"] == "trace_01-AB"

    async def test_every_response_carries_a_valid_request_id(self, client: AsyncClient) -> None:
        for method, path in [
            ("GET", "/health/live"),
            ("GET", "/api/v1/demo/info"),
            ("GET", "/api/v1/servers"),
            ("GET", "/nowhere"),
            ("DELETE", "/version"),
            ("GET", "/__contract/explode"),
        ]:
            response = await client.request(method, path)
            assert REQUEST_ID_PATTERN.fullmatch(response.headers["X-Request-ID"]), path


# --- C7 --------------------------------------------------------------------------------------

#: List responses without ``page`` (contracts.md C7: declared by name, m5).
NON_PAGED_LIST_RESPONSES = {"AssignmentListResponse"}

#: Every collection operation that issues no cursor (B17, gap-analysis T5): unpaged
#: (``none``) or limit-only (``bounded``). Named here so that a list cannot lose or gain its
#: paging without this line changing.
NON_PAGED_LISTS = {
    "/api/v1/alerts/watches": "none",
    "/api/v1/changes/timeline": "bounded",
    "/api/v1/governance/campaigns/{campaign_id}/assignments": "none",
    "/api/v1/governance/queue": "none",
    "/api/v1/remediation/{plan_id}/audit": "bounded",
    "/api/v1/remediation/{plan_id}/exports": "none",
    "/api/v1/risks/evaluations": "bounded",
    "/api/v1/risks/rules": "none",
    "/api/v1/search": "bounded",
    "/api/v1/simulations/{simulation_id}/evaluations": "bounded",
    "/api/v1/demo/personas": "none",
    "/api/v1/demo/scenarios": "none",
}


class TestPagination:
    def test_page_info_validates(self) -> None:
        for page in (
            PageInfo(limit=100, has_more=True, next_cursor=encode_keyset_cursor("k"), total=7),
            PageInfo(limit=100, has_more=False, next_cursor=None, total=None),
        ):
            _assert_valid("pagination-meta", page.model_dump(mode="json"))

    def test_only_the_declared_lists_have_no_page(self, production: Settings) -> None:
        schemas = create_app(production).openapi()["components"]["schemas"]
        lists = {
            name
            for name, schema in schemas.items()
            if "items" in schema.get("properties", {}) and not name.startswith("Ebm")
        }
        without_page = {name for name in lists if "page" not in schemas[name]["properties"]}
        assert without_page == NON_PAGED_LIST_RESPONSES

    def test_every_unpaged_list_is_named(self, production: Settings, hosted_demo: Settings) -> None:
        declared = {
            path: operation["get"]["x-ebm-query"]["paging"]["style"]
            for settings in (production, hosted_demo)
            for path, operation in create_app(settings).openapi()["paths"].items()
            if "x-ebm-query" in operation.get("get", {})
        }
        unpaged = {path: style for path, style in declared.items() if style in ("none", "bounded")}
        assert unpaged == NON_PAGED_LISTS
        assert set(declared) == set(QUERIES)

    def test_adapter_pages_never_report_zero_with_items(self, hosted_demo: Settings) -> None:
        personas = ebm.persona_list(hosted_demo)
        assert personas["items"] and personas["page"]["total"] == len(personas["items"])

    # B17 3.4: the remediation lists page by cursor as well as by offset.

    def test_an_offset_page_validates_and_records_its_start(self) -> None:
        more = _offset_page(2, 4, True)
        last = _offset_page(2, 6, False)
        assert isinstance(more, OffsetPageInfo)
        assert (more.offset, more.next_cursor) == (4, encode_offset_cursor(6))
        assert (last.offset, last.next_cursor) == (6, None)
        for page in (more, last):
            _assert_valid("pagination-meta", page.model_dump(mode="json"))

    def test_the_cursor_resumes_where_the_last_page_stopped(self) -> None:
        assert offset_start(0, None) == 0
        assert offset_start(5, None) == 5
        assert offset_start(0, encode_offset_cursor(7)) == 7

    def test_a_cursor_and_an_offset_together_are_refused(self) -> None:
        with pytest.raises(InvalidCursor, match="not both"):
            offset_start(3, encode_offset_cursor(7))

    def test_a_keyset_cursor_is_not_an_offset_cursor(self) -> None:
        with pytest.raises(InvalidCursor):
            offset_start(0, encode_keyset_cursor("k"))

    @pytest.mark.parametrize(
        ("path", "method"),
        [("/api/v1/remediation", "list_plans"), ("/api/v1/remediation/candidates", "candidates")],
    )
    async def test_the_remediation_routes_start_where_the_cursor_says(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch, path: str, method: str
    ) -> None:
        asked: list[int] = []

        class Service:
            async def answer(self, **query: Any) -> tuple[tuple[()], bool]:
                asked.append(query["offset"])
                return (), True

        service = Service()
        monkeypatch.setattr(service, method, service.answer, raising=False)
        monkeypatch.setattr(remediation_api, "_service", lambda session, settings: service)
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))

        async def no_session() -> AsyncIterator[None]:
            yield None

        app.dependency_overrides[get_session] = no_session
        headers = {
            "Authorization": f"Bearer {token_for_roles(production, Role.REMEDIATION_PLANNER)}"
        }
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver", headers=headers
        ) as client:
            resumed = await client.get(path, params={"limit": 3, "cursor": encode_offset_cursor(6)})
            both = await client.get(path, params={"offset": 1, "cursor": encode_offset_cursor(6)})

        assert resumed.status_code == 200, resumed.text
        assert asked == [6]
        assert resumed.json()["page"] == {
            "limit": 3,
            "has_more": True,
            "next_cursor": encode_offset_cursor(9),
            "total": None,
            "total_kind": "none",
            "truncation": None,
            "offset": 6,
        }
        assert both.status_code == 422
        assert both.json()["error"]["code"] == "invalid_cursor"

    @pytest.mark.parametrize(
        ("start", "following"),
        [(0, 2), (2, 4), (4, None), (8, None)],
        ids=["first", "middle", "last", "past-the-end"],
    )
    async def test_the_drift_report_issues_a_cursor_exactly_when_items_follow(
        self,
        production: Settings,
        monkeypatch: pytest.MonkeyPatch,
        start: int,
        following: int | None,
    ) -> None:
        """B17: five items, two per page. The last page and one past the end issue none."""

        async def campaign_drift(
            self: Any, campaign_id: uuid.UUID, *, limit: int, offset: int
        ) -> DriftReport:
            return DriftReport(
                campaign_id=campaign_id,
                compared_at=datetime(2026, 9, 1, tzinfo=UTC),
                total_items=5,
                offset=offset,
                covered=max(0, min(limit, 5 - offset)),
                counts={},
                drifted=(),
            )

        monkeypatch.setattr(GovernanceService, "campaign_drift", campaign_drift)
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))

        async def no_session() -> AsyncIterator[None]:
            yield None

        app.dependency_overrides[get_session] = no_session
        headers = {"Authorization": f"Bearer {token_for_roles(production, Role.AUDITOR)}"}
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver", headers=headers
        ) as client:
            response = await client.get(
                f"/api/v1/governance/campaigns/{uuid.uuid4()}/drift",
                params={"limit": 2, "cursor": encode_offset_cursor(start)},
            )

        assert response.status_code == 200, response.text
        body = response.json()
        assert body["has_more"] is (following is not None)
        assert body["page"] == {
            "limit": 2,
            "has_more": following is not None,
            "next_cursor": None if following is None else encode_offset_cursor(following),
            "total": 5,
            "total_kind": "exact",
            "truncation": None,
        }
        _assert_valid("pagination-meta", body["page"])


# --- C8 --------------------------------------------------------------------------------------


class TestNewRoutesRefuseUnknownParameters:
    @pytest.mark.parametrize(
        "path",
        [
            "/api/v1/demo/info",
            "/api/v1/demo/capabilities",
            "/api/v1/demo/personas",
            "/api/v1/demo/scenarios",
            "/api/v1/demo/scenarios/nope",
        ],
    )
    async def test_an_unknown_name_is_refused(
        self, demo_client: AsyncClient, hosted_demo: Settings, path: str
    ) -> None:
        response = await demo_client.get(
            path, params={"surprise": "1"}, headers=auth_headers(hosted_demo, "viewer")
        )
        body = response.json()

        assert response.status_code == 422
        _assert_valid("error-envelope", body)
        assert body["error"]["code"] == "validation_failed"
        assert body["detail"][0]["loc"] == ["query", "surprise"]

    async def test_authorization_is_checked_first(self, demo_client: AsyncClient) -> None:
        response = await demo_client.get("/api/v1/demo/scenarios", params={"surprise": "1"})
        assert response.status_code == 401


# --- C17 -------------------------------------------------------------------------------------

_SELECTOR = {"name": "host", "values": "pattern", "repeatable": False, "restricted": False}
_TRAVERSAL = [
    {"name": name, "values": "range", "repeatable": False, "restricted": False}
    for name in ("max_depth", "max_nodes", "max_edges", "max_paths")
]
_COLLECTION_STATUS = {"route": "/api/v1/collection/status"}

#: The cursor binding of a sortable list (written out, not read from the application).
_SORTED_BINDING = ["list", "query", "caller", "role_set", "sort"]


def _sort(keys: list[str], default: str) -> dict[str, Any]:
    return {
        "param": "sort",
        "direction": "minus_prefix",
        "keys": keys,
        "default": default,
        "tiebreak": "the record key, in the sort's direction",
        "nulls": "last",
    }


def _substring(*fields: str) -> dict[str, Any]:
    """The per-list ``q`` of D-ADG-9, written out (not read from the application)."""
    return {
        "param": "q",
        "fields": list(fields),
        "match": "substring",
        "normalization": (
            "Case-insensitive; %, _ and \\ in the term match themselves; the term is trimmed."
        ),
        "min_length": 2,
        "max_length": 256,
        "visible_fields_only": True,
        "screening": None,
        "cap": None,
    }


#: Whole declarations, every field pinned (CSW F3): a constant in the generator that drifts
#: (restricted, cursor_binding, sort, unknown_names, a search field) fails here.
PINNED: dict[str, dict[str, Any]] = {
    "/api/v1/search": {
        "contract": "ebm.query/1",
        "paging": {
            "style": "bounded",
            "limit_default": None,
            "limit_max": None,
            "cursor_binding": [],
            "total": "absent",
        },
        "unknown_names": "ignored",
        "filters": [],
        "sort": {
            "param": "sort",
            "direction": "minus_prefix",
            "keys": ["name", "identifier", "detail"],
            "default": "name",
            "tiebreak": "the record key, in the sort's direction",
            "nulls": "last",
        },
        "default_order": (
            "Each category sorted by the chosen key (default name), then cut to the cap; "
            "match_counts states each searched category's total."
        ),
        "search": {
            "param": "q",
            "fields": [
                "sid",
                "display_name",
                "sam_account_name",
                "user_principal_name",
                "last_known_name",
                "server_key",
                "dns_host_name",
                "share_name",
                "path",
            ],
            "match": "substring",
            "normalization": (
                "Case-insensitive. The term is first read by shape (a SID, a UNC path, a "
                "server, or a name) and only the matching categories are searched; the "
                "answer's interpretation says which. A SID-shaped term is matched exactly "
                "against sid, not as part of one (use /api/v1/principals?q= for part of a SID); "
                "a name is matched as a substring; a UNC path is matched from its start, on "
                "the case-folded path."
            ),
            "min_length": 2,
            "max_length": 512,
            "visible_fields_only": False,
            "screening": None,
            "cap": {"per": "category", "limit": 10, "signal": "/truncated"},
        },
        "incomplete_signals": [
            {"pointer": "/truncated"},
            {"pointer": "/not_searched"},
            _COLLECTION_STATUS,
        ],
    },
    "/api/v1/principals": {
        "contract": "ebm.query/1",
        "paging": {
            "style": "keyset",
            "limit_default": 100,
            "limit_max": 500,
            "cursor_binding": _SORTED_BINDING,
            "total": "exact_visible",
        },
        "unknown_names": "ignored",
        "filters": [
            {"name": "kind", "values": "closed", "repeatable": False, "restricted": False},
            {
                "name": "exclude_local",
                "values": "boolean",
                "repeatable": False,
                "restricted": False,
            },
        ],
        "sort": _sort(
            [
                "principal_key",
                "name",
                "sam_account_name",
                "user_principal_name",
                "sid",
                "enabled",
                "direct_group_count",
                "direct_member_count",
                "kind",
                "group_scope",
            ],
            "principal_key",
        ),
        "default_order": "By principal key.",
        "search": _substring(
            "sid",
            "display_name",
            "sam_account_name",
            "user_principal_name",
            "last_known_name",
        ),
        "incomplete_signals": [{"pointer": "/coverage"}, _COLLECTION_STATUS],
    },
    "/api/v1/alerts": {
        "contract": "ebm.query/1",
        "paging": {
            "style": "keyset",
            "limit_default": 100,
            "limit_max": 500,
            "cursor_binding": _SORTED_BINDING,
            "total": "exact_visible",
        },
        "unknown_names": "ignored",
        "filters": [
            {"name": "status", "values": "closed", "repeatable": True, "restricted": False},
            {"name": "trigger", "values": "closed", "repeatable": True, "restricted": False},
            {
                "name": "watch_id",
                "values": "pattern",
                "repeatable": False,
                "restricted": False,
                "no_match": "empty",
            },
            {"name": "since", "values": "range", "repeatable": False, "restricted": False},
        ],
        "sort": _sort(
            [
                "state",
                "summary",
                "watch_label",
                "last_raised_at",
                "first_raised_at",
                "last_notified_at",
                "occurrence_count",
                "suppressed_total",
                "trigger",
            ],
            "-last_raised_at",
        ),
        "default_order": "Most recently raised first, then by alert key (descending).",
        "search": _substring(
            "summary", "watch_label", "trigger", "resource_key", "share_key", "principal_key"
        ),
        "incomplete_signals": [],
    },
    "/api/v1/access/paths": {
        "contract": "ebm.query/1",
        "paging": {
            "style": "offset",
            "limit_default": 100,
            "limit_max": 500,
            "cursor_binding": [],
            "total": "lower_bound",
        },
        "unknown_names": "ignored",
        "filters": [
            {"name": "principal", "values": "pattern", "repeatable": False, "restricted": False},
            {
                "name": "resource",
                "values": "pattern",  # format-checked: a UNC path, never a share key
                "repeatable": False,
                "restricted": False,
                "no_match": "empty",
            },
            _SELECTOR,
            {"name": "access_path", "values": "closed", "repeatable": False, "restricted": False},
            {"name": "assumption", "values": "closed", "repeatable": False, "restricted": False},
            {
                "name": "max_causal_paths",
                "values": "range",
                "repeatable": False,
                "restricted": False,
            },
            {
                "name": "max_removal_targets",
                "values": "range",
                "repeatable": False,
                "restricted": False,
            },
            *_TRAVERSAL,
        ],
        "sort": None,
        "default_order": "The engine's own enumeration order, which /explain shares.",
        "search": None,
        "incomplete_signals": [
            {"pointer": "/complete"},
            {"pointer": "/truncation"},
            _COLLECTION_STATUS,
        ],
    },
    "/api/v1/changes/timeline": {
        "contract": "ebm.query/1",
        "paging": {
            "style": "bounded",
            "limit_default": 500,
            "limit_max": 500,
            "cursor_binding": [],
            "total": "absent",
        },
        "unknown_names": "ignored",
        "filters": [
            {"name": "kind", "values": "closed", "repeatable": False, "restricted": False},
            {
                "name": "key",
                "values": "open",
                "repeatable": False,
                "restricted": False,
                "no_match": "empty",
            },
        ],
        "sort": None,
        "default_order": "Newest transition first.",
        "search": None,
        "incomplete_signals": [{"pointer": "/truncated"}, _COLLECTION_STATUS],
    },
}

PINNED_DEMO: dict[str, dict[str, Any]] = {
    "/api/v1/demo/personas": {
        "contract": "ebm.query/1",
        "paging": {
            "style": "none",
            "limit_default": None,
            "limit_max": None,
            "cursor_binding": [],
            "total": "exact_visible",
        },
        "unknown_names": "refused",
        "filters": [],
        "sort": None,
        "default_order": "The configured accounts' order; a visitor account, where set, is the "
        "first of them.",
        "search": None,
        "incomplete_signals": [],
    }
}

# Review m4/B8/B14: hand-kept, so a dropped or added signal fails even after regeneration.
SIGNALS: dict[str, tuple[str, ...]] = {
    "/api/v1/access/paths": ("/complete", "/truncation", "route:/api/v1/collection/status"),
    "/api/v1/access/principals/{identifier}/resources": (
        "/coverage",
        "route:/api/v1/collection/status",
    ),
    "/api/v1/access/principals/{identifier}/shares": (
        "/coverage",
        "route:/api/v1/collection/status",
    ),
    "/api/v1/access/resources/{resource}/principals": (
        "/enumeration",
        "/findings",
        "route:/api/v1/collection/status",
    ),
    "/api/v1/alerts": (),
    "/api/v1/alerts/watches": (),
    "/api/v1/alerts/{key}": (),
    "/api/v1/changes": ("/scan_exhausted", "route:/api/v1/collection/status"),
    "/api/v1/collection/operations": (),
    "/api/v1/directories": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/changes/timeline": ("/truncated", "route:/api/v1/collection/status"),
    "/api/v1/governance/campaigns": (),
    "/api/v1/governance/campaigns/{campaign_id}/assignments": (),
    "/api/v1/governance/campaigns/{campaign_id}/audit": (),
    "/api/v1/governance/campaigns/{campaign_id}/drift": (
        "/has_more",
        "route:/api/v1/collection/status",
    ),
    "/api/v1/governance/campaigns/{campaign_id}/items": (),
    "/api/v1/governance/owners": (),
    "/api/v1/governance/queue": (),
    "/api/v1/groups/{identifier}/effective-members": (
        "/traversal",
        "route:/api/v1/collection/status",
    ),
    "/api/v1/groups/{identifier}/members": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/groups/{identifier}/resource-impact": (
        "/membership",
        "route:/api/v1/collection/status",
    ),
    "/api/v1/principals": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/principals/{identifier}/groups": ("/traversal", "route:/api/v1/collection/status"),
    "/api/v1/principals/{trustee}/shares": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/remediation": (),
    "/api/v1/remediation/candidates": (),
    "/api/v1/remediation/{plan_id}/audit": (),
    "/api/v1/remediation/{plan_id}/exports": (),
    "/api/v1/resources/{resource}/acl": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/risks/evaluations": (),
    "/api/v1/risks/findings": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/risks/rules": (),
    "/api/v1/scan-runs": (),
    "/api/v1/search": ("/truncated", "/not_searched", "route:/api/v1/collection/status"),
    "/api/v1/servers": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/servers/{server}/shares": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/shares": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/shares/{share}/acl": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/shares/{share}/root-acl": ("/coverage", "route:/api/v1/collection/status"),
    "/api/v1/simulations": (),
    "/api/v1/simulations/{simulation_id}/evaluations": ("/*/complete",),
}

#: A value each declared kind must refuse with 422, as its generated text says.
_BAD = {"closed": "zz-not-a-value", "pattern": "not a uuid !!", "range": "not-a-number"}
#: Valid values for the required parameters of the routes driven below.
_REQUIRED = {
    "principal": "S-1-5-21-1-2-3-500",
    "resource": "\\\\fs01\\finance",
    "kind": "smb_share",
    "key": "fs01|finance",
    "q": "ab",
    "from": "2026-09-01T00:00:00Z",
    "to": "2026-09-02T00:00:00Z",
}


#: Well-formed path values, so that a refusal can only come from the parameter under test.
_PATH_VALUES = {
    "identifier": "S-1-5-21-1-2-3-500",
    "trustee": "S-1-5-21-1-2-3-500",
    "campaign_id": str(uuid.uuid4()),
    "plan_id": str(uuid.uuid4()),
    "simulation_id": str(uuid.uuid4()),
    "resource": quote("\\\\fs01\\finance", safe=""),
}


def _declared(settings: Settings) -> dict[str, tuple[dict[str, Any], dict[str, Any]]]:
    return {
        path: (item["get"], item["get"]["x-ebm-query"])
        for path, item in create_app(settings).openapi()["paths"].items()
        if "x-ebm-query" in item.get("get", {})
    }


def _route_source(endpoint: Any) -> str:
    """The endpoint's source and that of the functions of its module it calls by name."""
    text = inspect.getsource(endpoint)
    module = inspect.getmodule(endpoint)
    for name in sorted(set(re.findall(r"\b([a-z_]\w*)\(", text))):
        helper = getattr(module, name, None)
        if inspect.isfunction(helper) and inspect.getmodule(helper) is module:
            text += inspect.getsource(helper)
    return text


class TestQueryDeclaration:
    @pytest.mark.parametrize("path", sorted(PINNED))
    def test_the_declaration_is_pinned(self, production: Settings, path: str) -> None:
        assert _declared(production)[path][1] == PINNED[path]

    def test_every_declaration_keeps_its_signals(self, production: Settings) -> None:
        declared = {
            path: tuple(s.get("pointer") or "route:" + s["route"] for s in d["incomplete_signals"])
            for path, (_, d) in _declared(production).items()
        }
        assert declared == SIGNALS

    def test_the_demo_declaration_is_pinned(self, hosted_demo: Settings) -> None:
        declared = _declared(hosted_demo)
        for path, expected in PINNED_DEMO.items():
            assert declared[path][1] == expected
            assert declared[path][0]["description"].endswith(
                "Any query parameter is refused with 422 (C8)."
            )

    def test_an_existing_route_says_it_ignores_unknown_names(self, production: Settings) -> None:
        for operation, _ in _declared(production).values():
            assert operation["description"].endswith(
                "Query parameter names this operation does not read are ignored (C8)."
            )

    def test_every_generated_response_documents_the_request_id(self, production: Settings) -> None:
        document = create_app(production).openapi()
        assert document["x-adg-error-codes"] == sorted(MESSAGES)
        assert document["components"]["headers"]["XRequestId"]["schema"]["pattern"] == (
            REQUEST_ID_PATTERN.pattern
        )
        for item in document["paths"].values():
            for operation in item.values():
                for response in operation["responses"].values():
                    assert response["headers"]["X-Request-ID"] == {
                        "$ref": "#/components/headers/XRequestId"
                    }

    def test_every_pointer_names_a_field_of_the_answer(self, production: Settings) -> None:
        """CSW F5's other half: a signal that points at nothing signals nothing."""
        document = create_app(production).openapi()
        schemas = document["components"]["schemas"]
        for path, (operation, declaration) in _declared(production).items():
            body = operation["responses"]["200"]["content"]["application/json"]["schema"]
            variants = [body] if "$ref" in body or "items" in body else body["anyOf"]
            for signal in declaration["incomplete_signals"]:
                if "route" in signal:
                    assert "get" in document["paths"][signal["route"]], path
                    continue
                tokens = signal["pointer"].strip("/").split("/")
                found = False
                for variant in variants:
                    schema = variant["items"] if tokens[0] == "*" else variant
                    name = tokens[1] if tokens[0] == "*" else tokens[0]
                    properties = schemas[schema["$ref"].rsplit("/", 1)[-1]]["properties"]
                    found = found or name in properties
                assert found, f"{path} {signal}"

    async def test_every_refusal_the_text_promises_is_a_422(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """CSW F2: closed, pattern, range and selector filters refuse what their generated
        description says they refuse; every value a closed filter's text lists, and any value
        of an open filter, is not refused (it reaches the stand-in session instead). Review
        m4: so a closed set typed from the wrong enum fails here even when the document is
        regenerated. Hermetic: a stand-in session that nothing may use."""
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))

        async def no_session() -> AsyncIterator[None]:
            yield None

        app.dependency_overrides[get_session] = no_session

        # /access/paths checks its resource's format after the ETag lookup and the principal:
        # stand-ins for those two let a malformed resource reach the check it promises.
        async def no_validator(*_: Any, **__: Any) -> Any:
            return SimpleNamespace(matches=lambda _: False)

        async def any_principal(*_: Any) -> tuple[str, None]:
            return "S-1-5-21-1-2-3-500", None

        monkeypatch.setattr(access_api, "current_validator", no_validator)
        monkeypatch.setattr(access_api, "resolve_principal", any_principal)
        token = token_for_roles(production, *ACTIVE_ROLES)
        wrong: list[str] = []
        driven = opened = accepted = 0
        async with AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
            headers={"Authorization": f"Bearer {token}"},
        ) as client:
            for path, (operation, declaration) in _declared(production).items():
                url = re.sub(r"{(\w+)}", lambda m: _PATH_VALUES.get(m.group(1), "x"), path)
                required = {
                    p["name"]: _REQUIRED[p["name"]]
                    for p in operation.get("parameters", [])
                    if p["in"] == "query" and p.get("required")
                }
                for item in declaration["filters"]:
                    kind = item["values"]
                    if kind == "closed":
                        parameter = next(
                            p for p in operation["parameters"] if p["name"] == item["name"]
                        )
                        listed = re.search(
                            r"One of: (.*?)\. Any other value", parameter["description"]
                        )
                        assert listed, f"{path} {item['name']}"
                        for value in listed.group(1).split(", "):
                            params = {**required, item["name"]: value}
                            response = await client.get(url, params=params)
                            accepted += 1
                            if response.status_code == 422:
                                wrong.append(f"{path} {item['name']}={value}: listed, refused")
                    if kind == "open":
                        params = {**required, item["name"]: "zz-no-such-value"}
                        response = await client.get(url, params=params)
                        opened += 1
                        if response.status_code == 422:
                            wrong.append(f"{path} {item['name']}: open, but refused with 422")
                        continue
                    if kind == "pattern" and "no_match" not in item:
                        bad = "x" * 2000  # a selector: longer than any selector accepts
                    elif kind in _BAD:
                        bad = _BAD[kind]
                    else:
                        continue
                    params = {**required, item["name"]: bad}
                    response = await client.get(url, params=params)
                    driven += 1
                    if response.status_code != 422 or errors("error-envelope", response.json()):
                        wrong.append(f"{path} {item['name']}={bad[:12]}: {response.status_code}")
        assert driven > 60
        assert opened >= 9
        assert accepted > 40
        assert not wrong, wrong

    def test_style_and_total_agree_with_what_each_route_does(
        self, production: Settings, hosted_demo: Settings
    ) -> None:
        """Review m4: style and total are read off the route, so a lie in either survives no
        regenerated document. ``offset`` iff the route decodes an offset cursor (or builds an
        in-memory one); keyset routes decode their own positions; a total other than ``absent``
        iff it sends a non-null ``total``. Read from the endpoint and the helpers it calls."""
        for settings in (production, hosted_demo):
            routes = {
                context.path_format: context.original_route
                for context in iter_route_contexts(list(create_app(settings).routes))
                if isinstance(context.original_route, APIRoute)
                and "GET" in (context.original_route.methods or ())
            }
            for path, (_, declaration) in _declared(settings).items():
                source = _route_source(routes[path].endpoint)
                paging = declaration["paging"]
                offset = bool(
                    re.search(
                        r"\b(decode_offset_cursor|offset_start|MemoryRequest\.build)\(", source
                    )
                )
                assert offset == (paging["style"] == "offset"), path
                totals = re.findall(r"(?:\btotal=|\"total\":\s*)([^,\n)}]+)", source)
                counted = any(found.strip() != "None" for found in totals)
                assert counted == (paging["total"] != "absent"), path

    def test_the_drift_report_states_the_item_list_order(self) -> None:
        """B17: the drift report pages ``list_items`` (``items_for_drift``), so it states the
        same order; a different text would claim an order the query does not use."""
        campaign = "/api/v1/governance/campaigns/{campaign_id}"
        assert QUERIES[f"{campaign}/drift"].order == QUERIES[f"{campaign}/items"].order

    def test_the_generated_text_says_what_each_kind_does(self, production: Settings) -> None:
        def text(path: str, name: str) -> str:
            operation = _declared(production)[path][0]
            found = next(p for p in operation["parameters"] if p["name"] == name)
            return str(found["description"])

        assert text("/api/v1/alerts", "status").endswith(
            "One of: open, resolved. Any other value is refused with 422. Repeat it to match "
            "any of several."
        )
        assert text("/api/v1/alerts", "watch_id") == (
            "A malformed value is refused with 422; a well-formed value that matches nothing "
            "returns an empty list."
        )
        assert text("/api/v1/changes", "server").endswith(
            "A value that matches nothing returns an empty list."
        )
        assert text("/api/v1/groups/{identifier}/members", "host").endswith(
            "A malformed value is refused with 422; one that names nothing answers 404. "
            "It qualifies the path's identifier; a pair that names no principal answers 404."
        )
        assert text("/api/v1/access/paths", "max_depth").endswith(
            "Clamped to the server ceiling; the response reports the limits actually used. "
            "At least 1; anything lower is refused with 422."
        )
        assert text("/api/v1/risks/evaluations", "limit") == "Items per page."
        assert text("/api/v1/remediation", "offset") == (
            "Items to skip. Give it or cursor, not both."
        )
        assert "Enforced length 2 to 512 characters" in text("/api/v1/search", "q")
        assert text("/api/v1/scan-runs", "cursor").startswith("Opaque cursor")


#: A valid value for each declared search's other required parameters.
_SEARCH_REQUIRED: dict[str, dict[str, str]] = {
    "/api/v1/alerts": {},
    "/api/v1/changes": {"from": "2026-01-01T00:00:00Z", "to": "2026-01-02T00:00:00Z"},
    "/api/v1/directories": {},
    "/api/v1/shares": {},
    "/api/v1/principals": {"kind": "users"},
    "/api/v1/risks/findings": {},
    "/api/v1/search": {},
    "/api/v1/servers": {},
    "/api/v1/servers/{server}/shares": {},
}


class TestADeclaredSearchRefusesATermShorterThanItsMinimum:
    """B17 probe ``c9.search_declared``: ``/principals`` declared ``min_length`` 1 and answered
    ``q=`` with the unfiltered list. A present term shorter than the declared minimum (empty,
    blank, or one character short) is a 422 in the C5 envelope; an absent one is no filter.
    Hermetic: the directory's repository and coverage are stand-ins."""

    @pytest.fixture
    async def client(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> AsyncIterator[AsyncClient]:
        self.terms: list[str | None] = []
        terms = self.terms

        class Directory:
            def __init__(self, session: Any) -> None:
                pass

            async def list_principals(self, kinds: Any, *, term: str | None, **_: Any) -> Any:
                terms.append(term)
                return SimpleNamespace(items=[], has_more=False, next_key=None)

            async def count_principals(self, kinds: Any, *, term: str | None = None) -> int:
                return 0

        async def no_coverage(*_: Any) -> None:
            return None

        async def no_session() -> AsyncIterator[None]:
            yield None

        monkeypatch.setattr(graph_api, "MembershipRepository", Directory)
        monkeypatch.setattr(graph_api, "list_coverage", no_coverage)
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))
        app.dependency_overrides[get_session] = no_session
        token = token_for_roles(production, *ACTIVE_ROLES)
        async with AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
            headers={"Authorization": f"Bearer {token}"},
        ) as client:
            yield client

    async def test_a_present_term_below_the_minimum_is_a_422_envelope(
        self, client: AsyncClient, production: Settings
    ) -> None:
        searches = {
            path: declaration["search"]
            for path, (_, declaration) in _declared(production).items()
            if declaration["search"]
        }
        assert set(searches) == set(_SEARCH_REQUIRED)
        wrong: list[str] = []
        for path, search in searches.items():
            shortest = search["min_length"]
            short = ["", " " * max(shortest, 1), "x" * (shortest - 1)]
            for term in dict.fromkeys(short):
                params = {**_SEARCH_REQUIRED[path], search["param"]: term}
                response = await client.get(path.replace("{server}", "fs01"), params=params)
                body = response.json()
                if (
                    response.status_code != 422
                    or errors("error-envelope", body)
                    or body["error"]["code"] != "validation_failed"
                ):
                    wrong.append(f"{path} q={term!r}: {response.status_code}")
        assert not wrong, wrong
        assert self.terms == []  # a refused search reads nothing

    async def test_an_absent_term_is_no_filter(self, client: AsyncClient) -> None:
        response = await client.get("/api/v1/principals", params={"kind": "users"})

        assert response.status_code == 200, response.text
        assert response.json()["query"] is None
        assert self.terms == [None]

    async def test_a_term_is_stripped_before_it_is_used(self, client: AsyncClient) -> None:
        response = await client.get("/api/v1/principals", params={"kind": "users", "q": " al "})

        assert response.status_code == 200, response.text
        assert response.json()["query"] == "al"
        assert self.terms == ["al"]


class TestTheQueryTableGuard:
    def test_a_table_entry_naming_a_parameter_the_route_lacks_is_refused(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        broken = dataclasses.replace(QUERIES["/api/v1/servers"], notes={"nope": "x"})
        monkeypatch.setitem(QUERIES, "/api/v1/servers", broken)
        with pytest.raises(QueryTableError, match="the table names"):
            create_app(production).openapi()

    def test_a_parameter_the_route_reads_but_the_document_lacks_is_refused(
        self, production: Settings
    ) -> None:
        app = create_app(production)
        document = copy.deepcopy(app.openapi())
        for item in document["paths"].values():
            for operation in item.values():
                operation.pop("x-ebm-query", None)
        operation = document["paths"]["/api/v1/servers"]["get"]
        operation["parameters"] = [p for p in operation["parameters"] if p["name"] != "cursor"]
        with pytest.raises(QueryTableError, match="the route reads"):
            declare(document, app.routes)


# --- C18 -------------------------------------------------------------------------------------


class _Canceled(Exception):
    """What psycopg raises for a statement ``statement_timeout`` stopped (SQLSTATE 57014)."""

    sqlstate = "57014"


class _LockNotAvailable(Exception):
    sqlstate = "55P03"


class TestRequestDeadline:
    """C18 hermetic half. The PostgreSQL half (a real ``statement_timeout`` cancelling a real
    read and an unsafe command) is ``tests/db/test_ebm_contracts_db.py::TestRequestDeadline``."""

    async def test_the_request_engine_carries_the_8_s_deadline(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def no_revocations(*_: Any) -> None:
            return None

        monkeypatch.setattr(main_module, "load_revocations", no_revocations)
        app = create_app(production)
        async with app.router.lifespan_context(app):
            database = app.state.database
            assert database.statement_timeout_ms == REQUEST_STATEMENT_TIMEOUT_MS == 8_000
            # A SET LOCAL before every statement, not a startup option (OD-18 G-9).
            assert event.contains(
                database.engine.sync_engine, "before_cursor_execute", database._set_deadline
            )
        assert "options" not in connect_args(production)

    def test_the_budget_counts_from_the_start_of_the_request(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """OD-18 G-9: each statement gets what is left of one 8 s budget for the whole
        request; once it is 0 or less the statement is refused (never ``statement_timeout = 0``,
        which would switch the timeout off)."""
        database = Database(production, statement_timeout_ms=8_000)
        now = 1_000.0
        monkeypatch.setattr("app.db.time.monotonic", lambda: now)
        assert database.remaining_ms() == 8_000  # outside a request: the whole budget
        token = db_module.request_started.set(now - 2.5)
        try:
            assert database.remaining_ms() == 5_500
            now += 5.0
            assert database.remaining_ms() == 500
            now += 60.0
            assert database.remaining_ms() <= 0
        finally:
            db_module.request_started.reset(token)

    async def test_the_middleware_starts_the_budget_per_request(self, production: Settings) -> None:
        seen: list[float | None] = []
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))

        async def probe() -> dict[str, bool]:
            seen.append(db_module.request_started.get())
            return {}

        app.add_api_route("/__deadline/probe", probe)
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            await client.get("/__deadline/probe")
            await client.get("/__deadline/probe")
        assert len(seen) == 2 and None not in seen and seen[0] != seen[1]
        assert db_module.request_started.get() is None

    def test_no_other_engine_carries_it(self, production: Settings) -> None:
        """Migrations, the demo reset and status, and the CLIs are exempt (C18): only the
        application factory passes a deadline."""
        exempt = Database(production)
        assert exempt.statement_timeout_ms is None
        assert not event.contains(
            exempt.engine.sync_engine, "before_cursor_execute", exempt._set_deadline
        )
        app_dir = Path(__file__).resolve().parents[2] / "app"
        passing = sorted(
            str(path.relative_to(app_dir))
            for path in app_dir.rglob("*.py")
            for node in ast.walk(ast.parse(path.read_text("utf-8")))
            if isinstance(node, ast.Call)
            and getattr(node.func, "id", None) == "Database"
            and any(keyword.arg == "statement_timeout_ms" for keyword in node.keywords)
        )
        assert passing == ["main.py"]

    @pytest.fixture
    async def client(self, production: Settings) -> AsyncIterator[AsyncClient]:
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))

        async def cancelled() -> None:
            raise OperationalError("SELECT secret_column FROM t", {}, _Canceled(SENTINEL))

        async def locked() -> None:
            raise OperationalError("SELECT 1", {}, _LockNotAvailable(SENTINEL))

        app.add_api_route("/__deadline/cancelled", cancelled)
        app.add_api_route("/__deadline/locked", locked)
        async with AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            yield client

    async def test_a_cancelled_statement_is_a_503_query_timeout(self, client: AsyncClient) -> None:
        response = await client.get("/__deadline/cancelled")
        body = response.json()

        assert response.status_code == 503
        _assert_valid("error-envelope", body)
        assert body["error"]["code"] == "query_timeout"
        assert body["error"]["request_id"] == response.headers["X-Request-ID"]
        # Constant text, never the statement or the driver's message.
        assert body["detail"] == body["error"]["message"] == MESSAGES["query_timeout"]
        assert SENTINEL not in response.text and "secret_column" not in response.text

    def test_the_message_does_not_claim_nothing_was_changed(self) -> None:
        """A command may commit before a later read of the same request times out (B17-ao
        review M1): the text must send the caller to re-read, not promise a rollback."""
        message = MESSAGES["query_timeout"]
        assert "may or may not" in message and "read it again" in message
        assert "nothing" not in message.lower()

    async def test_any_other_database_error_stays_a_500(self, client: AsyncClient) -> None:
        response = await client.get("/__deadline/locked")
        assert response.status_code == 500
        assert response.json()["error"]["code"] == "internal_error"
        assert SENTINEL not in response.text

    @pytest.mark.parametrize(
        ("raised", "status", "code"),
        [
            ("bare", 503, "query_timeout"),
            ("wrapped", 503, "query_timeout"),
            ("context", 503, "query_timeout"),
            ("other", 500, "internal_error"),
        ],
    )
    async def test_a_wrapped_cancel_is_still_a_503_never_a_500(
        self, production: Settings, raised: str, status: int, code: str
    ) -> None:
        """Review n1: the dispatch, not only the predicate. A cancel some code wrapped in its
        own error (``from``, or raised while handling it) is answered as the deadline."""
        cancelled = OperationalError("SELECT 1", {}, _Canceled())

        async def boom() -> None:
            if raised == "bare":
                raise cancelled
            if raised == "wrapped":
                raise RuntimeError("the repository gave up") from cancelled
            if raised == "context":
                try:
                    raise cancelled
                except OperationalError:
                    raise LookupError("cleanup failed")  # noqa: B904 - the implicit context
            raise RuntimeError("an ordinary defect")

        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))
        app.add_api_route("/boom", boom)
        async with AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            response = await client.get("/boom")

        body = response.json()
        assert response.status_code == status
        assert body["error"]["code"] == code
        assert body["error"]["request_id"] == response.headers["X-Request-ID"]
        assert "SELECT" not in response.text and "repository" not in response.text

    def test_a_cancel_is_recognised_through_a_wrapper_and_a_cleanup_failure(self) -> None:
        cancelled = OperationalError("SELECT 1", {}, _Canceled())
        try:
            try:
                raise cancelled
            except OperationalError:
                raise RuntimeError("rollback failed")  # noqa: B904 - the implicit __context__
        except RuntimeError as during_cleanup:
            assert is_statement_timeout(during_cleanup)
        assert is_statement_timeout(cancelled)
        assert not is_statement_timeout(OperationalError("SELECT 1", {}, _LockNotAvailable()))
        assert not is_statement_timeout(ValueError("57014"))


#: The web tier's fetch limit (``DEFAULT_TIMEOUT_MS`` in frontend/lib/api/client.ts).
WEB_TIER_LIMIT_MS = 10_000


def _raise_a_real_pool_timeout() -> None:
    """What a real pool raises at checkout with no connection free in time."""
    pool = QueuePool(MagicMock, pool_size=1, max_overflow=0, timeout=0.01)
    held = pool.connect()
    try:
        pool.connect()
    finally:
        held.close()


class _PoolExhaustedDatabase(StubDatabase):
    @asynccontextmanager
    async def session(self) -> AsyncIterator[None]:
        _raise_a_real_pool_timeout()
        yield None


class TestPoolTimeout:
    """B19 R3b hermetic half: a request that waits past ``pool_timeout`` for a pooled connection
    is the declared 503 ``query_timeout``, never the catch-all 500. The PostgreSQL half (a real
    exhausted pool) is ``tests/db/test_ebm_contracts_db.py::TestPoolTimeout``."""

    def test_the_wait_is_below_the_deadline_and_inside_the_web_tier(
        self, production: Settings
    ) -> None:
        waits_ms = production.database_pool_timeout_seconds * 1000
        assert Database(production).engine.pool.timeout() == 1.5  # type: ignore[attr-defined]
        # Review n1: the request engine (the one with the deadline) has it too.
        request_engine = Database(production, statement_timeout_ms=REQUEST_STATEMENT_TIMEOUT_MS)
        assert request_engine.engine.pool.timeout() == 1.5  # type: ignore[attr-defined]
        assert waits_ms < REQUEST_STATEMENT_TIMEOUT_MS
        # A full wait and then one full deadline still answers before the web tier gives up.
        assert waits_ms + REQUEST_STATEMENT_TIMEOUT_MS < WEB_TIER_LIMIT_MS
        # Review m3: so does the largest value the bound accepts, and 2 s is refused.
        assert build_settings(database_pool_timeout_seconds=1.99).database_pool_timeout_seconds
        assert 2_000 + REQUEST_STATEMENT_TIMEOUT_MS <= WEB_TIER_LIMIT_MS
        with pytest.raises(ValueError, match="database_pool_timeout_seconds"):
            build_settings(database_pool_timeout_seconds=2)

    @pytest.mark.parametrize(
        ("raised", "status", "code"),
        [
            ("pool", 503, "query_timeout"),
            ("builtin timeout", 500, "internal_error"),
            ("other sqlalchemy", 500, "internal_error"),
            ("other", 500, "internal_error"),
        ],
    )
    async def test_only_the_pool_timeout_is_a_503(
        self,
        production: Settings,
        raised: str,
        status: int,
        code: str,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        async def boom() -> None:
            if raised == "pool":
                _raise_a_real_pool_timeout()
            if raised == "builtin timeout":
                raise TimeoutError("SELECT secret_column")
            if raised == "other sqlalchemy":
                raise InvalidRequestError("SELECT secret_column")
            raise RuntimeError("SELECT secret_column")

        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))
        app.add_api_route("/boom", boom)
        async with AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            # create_app replaced the root handlers, caplog's included: listen on adg.api itself.
            main_module.logger.addHandler(caplog.handler)
            try:
                response = await client.get("/boom")
            finally:
                main_module.logger.removeHandler(caplog.handler)

        body = response.json()
        assert response.status_code == status
        # Review n6: the log tells a pool wait from a cancelled statement (api.query_timeout).
        events = [r.getMessage() for r in caplog.records if r.name == main_module.logger.name]
        assert ("api.pool_timeout" in events) == (status == 503)
        _assert_valid("error-envelope", body)
        assert body["error"]["code"] == code
        assert body["error"]["request_id"] == response.headers["X-Request-ID"]
        if status == 503:
            assert body["detail"] == body["error"]["message"] == MESSAGES["query_timeout"]
        assert "secret_column" not in response.text and "QueuePool" not in response.text

    async def test_sign_out_with_an_exhausted_pool_is_the_declared_503(
        self, production: Settings
    ) -> None:
        """Review M1: the revocation write is not swallowed (a sign-out that answers 200 without
        recording the revocation would be a security regression); its 503 is declared."""
        app = create_app(production)
        app.state.database = _PoolExhaustedDatabase(ConnectivityResult(ok=True, latency_ms=1.0))
        async with AsyncClient(
            transport=ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        ) as client:
            response = await client.post("/auth/dev/logout", headers=auth_headers(production))

        assert response.status_code == 503
        assert response.json()["error"]["code"] == "query_timeout"
        declared = app.openapi()["paths"]["/auth/dev/logout"]["post"]["responses"]
        assert "query_timeout" in declared["503"]["description"]

    def test_a_post_run_pool_timeout_is_labelled_query_timeout(self) -> None:
        """Review m1: the post-run passes share the engine's pool_timeout."""
        with pytest.raises(PoolTimeout) as caught:
            _raise_a_real_pool_timeout()
        assert failure_code(caught.value) == "query_timeout"
        assert failure_code(TimeoutError("builtin")) == "error"


class TestTheQueryTimeoutIsDocumented:
    """Why the operations without a 503 (``test_ebm_openapi.NO_DATABASE``) cannot time out:
    no ``Session`` anywhere in their dependencies, and no use of ``app.state.database`` in
    the endpoint, except where the engine's errors are caught there."""

    #: Endpoints that use the engine directly and catch its errors (cited in NO_DATABASE).
    #: Sign-out is not one: its revocation write is logged and re-raised, so it is in DIRECT_ENGINE.
    CATCHES_ENGINE_ERRORS: ClassVar = {("get", "/health/ready")}

    @staticmethod
    def _uses_session(dependant: Dependant) -> bool:
        return dependant.call in SESSION_PROVIDERS or any(
            TestTheQueryTimeoutIsDocumented._uses_session(d) for d in dependant.dependencies
        )

    def _routes(self, settings: Settings) -> Iterator[tuple[tuple[str, str], APIRoute]]:
        for context in iter_route_contexts(list(create_app(settings).routes)):
            route = context.original_route
            path = context.path_format
            if isinstance(route, APIRoute) and route.include_in_schema and path:
                for method in route.methods or ():
                    yield (method.lower(), path), route

    def test_an_operation_without_a_session_never_touches_the_engine(
        self, production: Settings, hosted_demo: Settings
    ) -> None:
        direct = set()
        for settings in (production, hosted_demo):
            for key, route in self._routes(settings):
                if self._uses_session(route.dependant):
                    continue
                if ".database" in inspect.getsource(route.endpoint):
                    direct.add(key)
        assert direct == set(DIRECT_ENGINE) | self.CATCHES_ENGINE_ERRORS

    def test_a_session_reached_through_another_dependency_counts(self) -> None:
        async def needs_a_session(session: Session) -> None:
            return None

        app = FastAPI()

        @app.get("/nested", dependencies=[Depends(needs_a_session)])
        async def nested() -> None:
            return None

        @app.get("/plain")
        async def plain() -> None:
            return None

        document = app.openapi()
        document_query_timeouts(document, app.routes)
        assert "503" in document["paths"]["/nested"]["get"]["responses"]
        assert "503" not in document["paths"]["/plain"]["get"]["responses"]

    def test_the_documented_operations_are_exactly_the_engine_ones(
        self, production: Settings, hosted_demo: Settings
    ) -> None:
        for settings in (production, hosted_demo):
            document = create_app(settings).openapi()
            for (method, path), route in self._routes(settings):
                engine = self._uses_session(route.dependant) or (method, path) in DIRECT_ENGINE
                documented = "query_timeout" in (
                    document["paths"][path][method]["responses"]
                    .get("503", {})
                    .get("description", "")
                )
                assert documented == engine, (method, path)


class TestMachinePathsHaveTheirOwnCeiling:
    """Review M1: collector ingestion and the post-run pass do not inherit the interactive 8 s
    deadline. The PostgreSQL half (the ceiling really replaces the deadline, in every
    transaction) is ``tests/db/test_ebm_contracts_db.py::TestMachineCeiling``."""

    INGESTION: ClassVar = {
        ("post", "/api/v1/scan-runs"),
        ("post", "/api/v1/scan-runs/{run_id}/batches"),
        ("post", "/api/v1/scan-runs/{run_id}/completion"),
    }

    @staticmethod
    def _calls(dependant: Dependant) -> set[Any]:
        found = {dependant.call}
        for child in dependant.dependencies:
            found |= TestMachinePathsHaveTheirOwnCeiling._calls(child)
        return found

    def test_only_the_ingestion_routes_take_a_machine_session(self, production: Settings) -> None:
        machine, interactive = set(), set()
        for context in iter_route_contexts(list(create_app(production).routes)):
            route = context.original_route
            if not isinstance(route, APIRoute):
                continue
            calls = self._calls(route.dependant)
            for method in route.methods or ():
                key = (method.lower(), context.path_format)
                if get_machine_session in calls:
                    machine.add(key)
                if get_session in calls:
                    interactive.add(key)
        assert machine == self.INGESTION
        assert not machine & interactive
        assert ("get", "/api/v1/scan-runs") in interactive  # reads keep the deadline

    async def test_the_dependency_opens_a_machine_session(self) -> None:
        opened: list[str] = []

        class Machine:
            @asynccontextmanager
            async def machine_session(self) -> AsyncIterator[str]:
                opened.append("machine")
                yield "session"

        request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(database=Machine())))
        async for session in get_machine_session(cast(Any, request)):
            assert cast(object, session) == "session"
        assert opened == ["machine"]

    async def test_every_machine_transaction_sets_the_ceiling(self, production: Settings) -> None:
        assert REQUEST_STATEMENT_TIMEOUT_MS < MACHINE_STATEMENT_TIMEOUT_MS <= 120_000
        database = Database(production, statement_timeout_ms=REQUEST_STATEMENT_TIMEOUT_MS)
        ran: list[str] = []
        connection = SimpleNamespace(
            exec_driver_sql=ran.append, info={}, get_transaction=lambda: "transaction"
        )

        async def begin_twice(machine: bool) -> None:
            opened = database.machine_session() if machine else database.session()
            async with opened as session:
                for _ in range(2):  # the first transaction, and one after a commit
                    session.sync_session.dispatch.after_begin(
                        session.sync_session, None, connection
                    )

        await begin_twice(machine=False)
        assert ran == []
        await begin_twice(machine=True)
        assert ran == [f"SET LOCAL statement_timeout = {MACHINE_STATEMENT_TIMEOUT_MS}"] * 2
        # The request budget's listener leaves a transaction so marked alone (OD-18 G-9).
        assert connection.info == {db_module._MACHINE_TRANSACTION: "transaction"}

    @pytest.mark.parametrize("detection", ["succeeds", "cancelled", "fails"])
    async def test_every_post_run_transaction_takes_the_ceiling(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch, detection: str
    ) -> None:
        """Review m-new-2: each of the pass's transactions (risk, watch detection, the findings
        retry, dispatch) opens a machine session, so reverting any one to ``session()`` fails.
        Review m-new-1: a watch detection that failed, followed by a findings retry that
        succeeded, is surfaced with its code, not only logged."""
        opened: list[str] = []

        async def nothing() -> None:
            return None

        class Recording:
            @asynccontextmanager
            async def _open(self, kind: str) -> AsyncIterator[SimpleNamespace]:
                opened.append(kind)
                yield SimpleNamespace(commit=nothing)

            def session(self) -> Any:
                return self._open("plain")

            def machine_session(self) -> Any:
                return self._open("machine")

        evaluation = SimpleNamespace(
            evaluation_id=None,
            findings=[],
            complete=True,
            outcome=SimpleNamespace(opened=(), reopened=(), resolved=()),
        )
        quiet = SimpleNamespace(notified=[], suppressed=[], enqueued=0, truncated=[])

        class Risk:
            def __init__(self, *args: object) -> None:
                pass

            async def evaluate_run(self, run: uuid.UUID, *, now: datetime) -> SimpleNamespace:
                return evaluation

        class Alerts:
            def __init__(self, session: object, policy: object) -> None:
                pass

            async def evaluate_window(self, **kwargs: object) -> SimpleNamespace:
                if detection == "cancelled":
                    raise OperationalError("SELECT ...", {}, _Canceled())
                if detection == "fails":
                    raise ValueError("a watch nothing can scope")
                return quiet

            async def evaluate_findings(self, **kwargs: object) -> SimpleNamespace:
                return quiet

            async def dispatch(self, *, now: datetime) -> SimpleNamespace:
                return SimpleNamespace(delivered=0)

        monkeypatch.setattr("app.services.alerts.RiskService", Risk)
        monkeypatch.setattr("app.services.alerts.RiskFactsRepository", lambda session: None)
        monkeypatch.setattr("app.services.alerts.RiskFindingRepository", lambda session: None)
        monkeypatch.setattr("app.services.alerts.AlertService", Alerts)

        outcome = await evaluate_run_after_commit(
            Recording(),
            production.model_copy(update={"alerts_on_run_completion": True}),
            run_id=uuid.uuid4(),
            window_from=datetime.now(UTC),
        )

        code = {"succeeds": None, "cancelled": "query_timeout", "fails": "error"}[detection]
        assert opened == ["machine"] * (3 if code is None else 4)
        assert outcome.failure_code == code
        assert (outcome.failed is None) == (code is None)
        assert "a watch nothing can scope" not in str(outcome.failure_code)

    @pytest.mark.parametrize("ceiling", [0, -1, 120_001])
    def test_the_constructor_refuses_a_ceiling_outside_the_rule(
        self, production: Settings, ceiling: int
    ) -> None:
        with pytest.raises(ValueError, match="machine ceiling"):
            Database(production, machine_statement_timeout_ms=ceiling)

    async def test_a_cancelled_post_run_pass_is_surfaced_not_dropped(
        self, production: Settings, caplog: pytest.LogCaptureFixture
    ) -> None:
        cancelled = OperationalError("SELECT ...", {}, _Canceled())

        class CancellingDatabase:
            @asynccontextmanager
            async def machine_session(self) -> AsyncIterator[None]:
                raise cancelled
                yield None

        with caplog.at_level(logging.ERROR):
            outcome = await evaluate_run_after_commit(
                CancellingDatabase(),
                production.model_copy(update={"alerts_on_run_completion": True}),
                run_id=uuid.uuid4(),
                window_from=datetime.now(UTC),
            )

        assert outcome.failure_code == "query_timeout"
        assert "FAILED" in outcome.summary
        assert any(r.message == "alerts.post_run.risk_failed" for r in caplog.records)
        assert failure_code(ValueError("x")) == "error"
        field = ScanRunCompletedResponse.model_fields["post_run_failed"]
        assert field.default is None and "query_timeout" in str(field.annotation)

    @pytest.mark.parametrize(
        ("raised", "code"),
        [
            (RuntimeError("wrapped"), "query_timeout"),  # raised from a 57014, below
            (ValueError("broken"), "error"),
        ],
    )
    async def test_the_completion_answer_carries_the_failure_code(
        self, monkeypatch: pytest.MonkeyPatch, raised: Exception, code: str
    ) -> None:
        """The collector sees a post-run pass that did not finish, and why, in the 200 it
        gets for a committed run; the error's own text is never in it."""
        if code == "query_timeout":
            raised.__cause__ = OperationalError("SELECT ...", {}, _Canceled())
        run_id = uuid.uuid4()

        class Ingestion:
            def __init__(self, session: object) -> None:
                pass

            async def complete_run(self, completion: object) -> SimpleNamespace:
                return SimpleNamespace(
                    run_id=run_id,
                    status=SimpleNamespace(value="completed"),
                    already_completed=False,
                    reconciled_scopes=0,
                    downgrade_reason=None,
                    drift=[],
                    checkpoint=None,
                )

            async def get_run(self, run: uuid.UUID) -> None:
                return None

        async def failing(*args: object, **kwargs: object) -> None:
            raise raised

        monkeypatch.setattr(scan_runs_api, "IngestionService", Ingestion)
        monkeypatch.setattr(scan_runs_api, "evaluate_run_after_commit", failing)
        state = SimpleNamespace(database=None, settings=None)
        answer = await scan_runs_api.complete_scan_run(
            run_id,
            cast(Any, SimpleNamespace(run_id=str(run_id), completed_at=datetime.now(UTC))),
            cast(Any, None),
            cast(Any, SimpleNamespace(subject="collector")),
            cast(Any, SimpleNamespace(app=SimpleNamespace(state=state))),
        )
        assert answer.post_run_failed == code
        assert (
            "wrapped" not in answer.model_dump_json() and "broken" not in answer.model_dump_json()
        )


# --- C10 -------------------------------------------------------------------------------------


class TestOperationView:
    @pytest.mark.parametrize("outcome", sorted(ebm_views.COMPARISON_STATES))
    def test_each_comparison_outcome_is_a_valid_operation(self, outcome: str) -> None:
        view = ebm_views.comparison_operation(uuid.uuid4(), outcome, datetime.now(UTC))
        _assert_valid("operation-status", view)
        assert view["native_state"] == outcome

    def test_an_incomplete_success_stays_incomplete(self) -> None:
        view = ebm_views.comparison_operation(uuid.uuid4(), "incomplete", datetime.now(UTC))
        assert (view["state"], view["completeness"]) == ("succeeded", "incomplete")

    def test_every_native_outcome_is_mapped(self) -> None:
        from app.changes.service import ComparisonOutcome

        assert set(ebm_views.COMPARISON_STATES) == {o.value for o in ComparisonOutcome}

    def test_a_terminal_state_without_finished_at_is_rejected(self) -> None:
        view = ebm_views.comparison_operation(uuid.uuid4(), "complete", datetime.now(UTC))
        assert errors("operation-status", {**view, "finished_at": None})


class TestNotSearched:
    """B17 (design §8): ``/not_searched``, a declared incomplete signal of ``/api/v1/search``,
    fires for a principal lacking a category's capability. No active role lacks one today and a
    principal with no role is refused outright, so a synthetic capability set drives the
    service and the route's own response builder (CSW F5: the signal covers real absence)."""

    async def test_a_principal_without_resources_read_is_told_what_was_not_searched(
        self,
    ) -> None:
        from app.api.search import _response
        from app.domain.search import interpret_query
        from app.services.search import SearchService

        async def principals_by_name(text: str) -> tuple[()]:
            return ()

        service = SearchService(None)  # type: ignore[arg-type]
        service._repository = SimpleNamespace(  # type: ignore[assignment]
            limit=10, principals_by_name=principals_by_name
        )
        results = await service.search(
            interpret_query("alice"), granted=frozenset({Capability.IDENTITIES_READ})
        )
        body = _response(results).model_dump(mode="json")

        assert [item["category"] for item in body["not_searched"]] == [
            "directories",
            "servers",
            "shares",
        ]
        assert all("'resources:read'" in item["reason"] for item in body["not_searched"])
        assert body["servers"] == body["shares"] == body["directories"] == []

    def test_no_real_role_lacks_a_search_capability(self) -> None:
        from app.services.search import CATEGORY_CAPABILITY

        needed = set(CATEGORY_CAPABILITY.values())
        assert all(needed <= capabilities_for(frozenset({role})) for role in ACTIVE_ROLES)


class TestScanRunOperation:
    """B17 3.5: ``GET /api/v1/scan-runs/{run_id}/operation`` (design §2.2, §2.3)."""

    STARTED = datetime(2026, 11, 1, 9, 0, tzinfo=UTC)
    COMPLETED = datetime(2026, 11, 1, 9, 5, tzinfo=UTC)

    #: Every field the mapping fixes, pinned (CSW F3).
    EXPECTED: ClassVar[dict[str, tuple[str, str, str | None, str | None]]] = {
        # status: (state, completeness, failure_code, failure_class)
        "pending": ("queued", "unknown", None, None),
        "running": ("running", "unknown", None, None),
        "succeeded": ("succeeded", "complete", None, None),
        "partial": ("succeeded", "incomplete", None, None),
        "failed": ("failed", "incomplete", "failed", "error"),
        "canceled": ("cancelled", "incomplete", "canceled", None),
    }

    def test_every_scan_status_is_mapped(self) -> None:
        assert set(self.EXPECTED) == {status.value for status in ScanStatus}

    @pytest.mark.parametrize("status", sorted(EXPECTED))
    def test_each_status_is_a_valid_operation(self, status: str) -> None:
        run = uuid.uuid4()
        view = ebm_views.scan_run_operation(run, status, self.STARTED, self.COMPLETED)
        _assert_valid("operation-status", view)
        state, completeness, failure_code, failure_class = self.EXPECTED[status]
        live = state in ("queued", "running")
        assert view == {
            "contract": "ebm.operation/1",
            "operation_id": str(run),
            "kind": "adg.scan_run",
            "state": state,
            "native_state": status,
            "completeness": completeness,
            "created_at": self.STARTED.isoformat(),
            "finished_at": None if live else self.COMPLETED.isoformat(),
            "failure_code": failure_code,
            "result": None,
            **({} if failure_class is None else {"failure_class": failure_class}),
        }

    def test_a_finished_run_without_completed_at_reports_its_start(self) -> None:
        view = ebm_views.scan_run_operation(uuid.uuid4(), "failed", self.STARTED, None)
        _assert_valid("operation-status", view)
        assert view["finished_at"] == self.STARTED.isoformat()

    async def test_the_route_serves_the_run_and_404s_like_it(
        self, production: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        run = uuid.uuid4()
        snapshot = SimpleNamespace(
            run_id=run,
            status=ScanStatus.PARTIAL,
            started_at=self.STARTED,
            completed_at=self.COMPLETED,
        )

        async def get_run(self: object, run_id: uuid.UUID) -> object:
            return snapshot if run_id == run else None

        monkeypatch.setattr(IngestionService, "get_run", get_run)
        app = create_app(production)
        app.state.database = StubDatabase(ConnectivityResult(ok=True, latency_ms=1.0))

        async def no_session() -> AsyncIterator[None]:
            yield None

        app.dependency_overrides[get_session] = no_session
        headers = {"Authorization": f"Bearer {token_for_roles(production, Role.VIEWER)}"}
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver", headers=headers
        ) as client:
            found = await client.get(f"/api/v1/scan-runs/{run}/operation")
            missing = await client.get(f"/api/v1/scan-runs/{uuid.uuid4()}/operation")

        assert found.status_code == 200, found.text
        assert found.json() == ebm_views.scan_run_operation(
            run, "partial", self.STARTED, self.COMPLETED
        )
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "not_found"

    def test_the_documents_reference_the_shared_shapes(self, production: Settings) -> None:
        document = create_app(production).openapi()
        operation = "#/components/schemas/EbmOperationStatus"
        route = document["paths"]["/api/v1/scan-runs/{run_id}/operation"]["get"]
        assert route["responses"]["200"]["content"]["application/json"]["schema"] == {
            "$ref": operation
        }
        member = document["components"]["schemas"]["ComparisonResponse"]["properties"]
        assert member["operation"]["allOf"] == [{"$ref": operation}]
        assert "EbmOperationStatus" in document["components"]["schemas"]


# --- C12 -------------------------------------------------------------------------------------

RUN = uuid.UUID("00000000-0000-0000-0000-0000000000a1")
AT = datetime(2026, 10, 1, 12, 0, tzinfo=UTC)


def _observed(status: str | None) -> ObservedRecord:
    return ObservedRecord(
        record="ntfs_ace",
        key="fs01|finance|0",
        source_key="fs01",
        first_observed_at=AT,
        first_observed_run_id=RUN,
        last_observed_at=AT,
        last_observed_run_id=RUN,
        collector="ntfs",
        collection_method="get-acl",
        last_run_status=status,
    )


class TestEvidenceRefs:
    @pytest.mark.parametrize("status", sorted(ebm_views.RUN_COVERAGE, key=str))
    def test_an_observation_validates_for_every_run_status(self, status: str | None) -> None:
        view = ebm_views.observation_ref(_observed(status))
        _assert_valid("evidence-ref", view)
        assert view["knowledge"] == {"state": "known", "native_state": None}
        assert view["provenance"]["run_id"] == str(RUN)

    def test_every_scan_status_has_a_coverage(self) -> None:
        from app.domain.observation import ScanStatus

        assert {s.value for s in ScanStatus} | {None} == set(ebm_views.RUN_COVERAGE)
        assert {k for k, v in ebm_views.RUN_COVERAGE.items() if v == "complete"} == {"succeeded"}

    def test_a_collection_run_validates(self) -> None:
        view = ebm_views.collection_run_ref(RUN, "partial", "fs01", AT)
        _assert_valid("evidence-ref", view)
        assert view["coverage"] == "incomplete" and view["path"] == f"/api/v1/scan-runs/{RUN}"

    def test_an_audit_event_copies_its_stored_digest(self) -> None:
        digest = hashlib.sha256(b"stored").hexdigest()
        view = ebm_views.audit_event_ref(RUN, digest, AT, None)
        _assert_valid("evidence-ref", view)
        assert view["sha256"] == digest

    def test_no_mapping_produces_known_absent(self) -> None:
        views = [ebm_views.observation_ref(_observed(s)) for s in ebm_views.RUN_COVERAGE]
        views.append(ebm_views.collection_run_ref(RUN, "running", "fs01", None))
        assert all(view["knowledge"]["state"] != "known_absent" for view in views)

    def test_the_schema_rejects_bad_evidence(self) -> None:
        view = ebm_views.audit_event_ref(RUN, "b" * 64, AT, None)
        assert errors("evidence-ref", {**view, "sha256": "sha256:" + "b" * 64})
        assert errors("evidence-ref", {**view, "kind": "screenshot"})
        assert errors("evidence-ref", {k: v for k, v in view.items() if k != "knowledge"})


# --- C14 / C15 -------------------------------------------------------------------------------


class TestScenarios:
    async def test_list_and_detail_validate(
        self, demo_client: AsyncClient, hosted_demo: Settings
    ) -> None:
        headers = auth_headers(hosted_demo, "viewer")
        listing = await demo_client.get("/api/v1/demo/scenarios", headers=headers)
        body = listing.json()

        assert listing.status_code == 200
        _assert_valid("scenario.list", body)
        assert body["items"] and body["page"]["total"] == len(body["items"])
        for item in body["items"]:
            detail = await demo_client.get(f"/api/v1/demo/scenarios/{item['id']}", headers=headers)
            assert detail.status_code == 200
            _assert_valid("scenario", detail.json())

    async def test_an_unknown_scenario_is_a_404_envelope(
        self, demo_client: AsyncClient, hosted_demo: Settings
    ) -> None:
        response = await demo_client.get(
            "/api/v1/demo/scenarios/nope", headers=auth_headers(hosted_demo, "viewer")
        )
        assert response.status_code == 404
        _assert_valid("error-envelope", response.json())

    async def test_scenarios_need_collectors_read(self, demo_client: AsyncClient) -> None:
        assert (await demo_client.get("/api/v1/demo/scenarios")).status_code == 401

    def test_every_start_path_is_served(self, hosted_demo: Settings) -> None:
        served = _served(hosted_demo)
        for item in ebm.scenario_documents(hosted_demo):
            for start in item["start"]:
                assert (start["method"], start["path"]) in served, (item["id"], start)

    def test_a_scenario_is_the_dataset_definition_not_an_answer(
        self, hosted_demo: Settings
    ) -> None:
        dataset = cached_dataset(CANONICAL_DATASET)
        documents = {item["id"]: item for item in ebm.scenario_documents(hosted_demo)}
        definitions: list[Any] = [
            *dataset_scenarios(dataset),
            *dataset_investigations(dataset),
            *dataset_comparisons(dataset),
        ]
        assert set(documents) == {item.key for item in definitions} | set(GUIDE_IDS)
        for scenario in dataset_scenarios(dataset):
            native = documents[scenario.key]["native"]
            assert native["resource"] == scenario.resource
            assert [s["sid"] for s in native["subjects"]] == [s.sid for s in scenario.subjects]
        answer_words = {"result", "answer", "effective", "rights", "granted", "allowed"}
        for item in documents.values():
            # A guide has no native object; TestGuides holds it to its own rules.
            native = item["native"] if "guide" not in item else {}
            assert not answer_words & set(item) and not answer_words & set(native)

    def test_the_reference_estate_still_validates(self) -> None:
        settings = _demo_settings("adg-reference-estate", None)
        for item in ebm.scenario_documents(settings):
            _assert_valid("scenario", item)


def _projection_ids() -> tuple[dict[str, str], dict[str, str]]:
    """account canonical id -> SID, and group canonical id -> name, from the vendored files."""
    accounts = {e["account_canonical_id"]: e["sid"] for e in vendor.records("employees.jsonl")}
    groups = {g["canonical_id"]: g["name"] for g in vendor.records("groups.jsonl")}
    return accounts, groups


class TestEntityRefs:
    def test_exact_refs_resolve_in_the_vendored_projection(self, hosted_demo: Settings) -> None:
        accounts, groups = _projection_ids()
        exact = 0
        for item in ebm.scenario_documents(hosted_demo):
            if "guide" in item:
                continue  # TestGuides.test_exact_refs_are_the_vendored_records
            subjects = {
                s["sid"]: s
                for s in [*item["native"].get("subjects", []), item["native"].get("principal")]
                if s
            }
            for ref in item["entities"]:
                _assert_valid("entity-reference", ref)
                if ref["resolution"] != "exact":
                    continue
                exact += 1
                subject = subjects[ref["app_local"]["id"]]
                if ref["kind"] == "account":
                    assert accounts[ref["canonical_id"]] == subject["sid"]
                else:
                    assert groups[ref["canonical_id"]] == subject["name"]
        assert exact

    def test_folders_are_unavailable_projection(self, hosted_demo: Settings) -> None:
        for item in ebm.scenario_documents(hosted_demo):
            for ref in item["entities"]:
                if ref["app_local"]["type"] == "ntfs_resource":
                    assert ref["resolution"] == "unavailable_projection"
                    assert "canonical_id" not in ref

    def test_the_resolver_cannot_match_by_name_email_or_sid(self) -> None:
        parameters = set(inspect.signature(ebm_views.entity_ref).parameters)
        assert not parameters & {"name", "display_name", "email", "sid", "upn", "account_name"}

    def test_two_groups_sharing_a_name_are_ambiguous_and_refused(self) -> None:
        """contract-test-spec C15: two entities sharing a name -> ``ambiguous``.

        ADG cannot emit ``resolution: ambiguous``: ``entity_ref`` has no name input. The only
        name lookup behind a ref is the canon's ``group(name)``, which gives scenario groups
        their canonical id; on an ambiguous name it refuses, so the dataset fails to load
        rather than serving a guessed ref. That refusal is what is tested here.
        """
        canon = build_canon()
        assert not canon.ambiguous_group_names  # the vendored projection has none today
        first = canon.groups[0]
        twin = dataclasses.replace(first, sid=first.sid + "-9", canonical_id="grp_TWIN00000000")
        doubled = dataclasses.replace(canon, groups=(*canon.groups, twin))

        with pytest.raises(LookupError, match="ambiguous"):
            doubled.group(first.name)
        assert doubled.group(canon.groups[1].name) == canon.groups[1]

    def test_two_people_sharing_a_display_name_stay_distinct(self) -> None:
        """People are never looked up by name: a scenario person's ref comes from the
        dataset's employee id, so display-name twins keep distinct canonical ids."""
        dataset = ebm_views.dataset_ref(vendor.lock())
        by_name: dict[str, list[dict[str, Any]]] = {}
        for employee in vendor.records("employees.jsonl"):
            by_name.setdefault(employee["display_name"], []).append(employee)
        twins = next(people for people in by_name.values() if len(people) > 1)
        refs = [
            ebm_views.entity_ref(
                dataset,
                app_type="person_sid",
                app_id=person["sid"],
                kind="account",
                canonical_id=person["account_canonical_id"],
            )
            for person in twins
        ]
        assert len({ref["canonical_id"] for ref in refs}) == len(twins)
        unresolved = ebm_views.entity_ref(dataset, app_type="person_sid", app_id=twins[0]["sid"])
        assert unresolved["resolution"] == "unavailable_projection"

    def test_a_dataset_mismatch_is_incompatible(self) -> None:
        dataset = ebm_views.dataset_ref(vendor.lock())
        ref = ebm_views.entity_ref(
            dataset,
            app_type="group_sid",
            app_id="S-1-5-21-1",
            kind="group",
            canonical_id="grp_K4DSD7RQXTY3",
        )
        other = ebm_views.with_consumer_dataset(ref, "genesee-press@9.0.0")

        _assert_valid("entity-reference", other)
        assert other["resolution"] == "incompatible_dataset" and "canonical_id" not in other
        assert ebm_views.with_consumer_dataset(ref, dataset["dataset"]) == ref

    def test_the_schema_rejects_bad_refs(self) -> None:
        dataset = ebm_views.dataset_ref(vendor.lock())
        exact = ebm_views.entity_ref(
            dataset,
            app_type="group_sid",
            app_id="S-1",
            kind="group",
            canonical_id="grp_K4DSD7RQXTY3",
        )
        unavailable = ebm_views.entity_ref(dataset, app_type="ntfs_resource", app_id="x")

        assert errors("entity-reference", {**exact, "kind": "account"})
        assert errors(
            "entity-reference", {k: v for k, v in unavailable.items() if k != "app_local"}
        )
        assert errors("entity-reference", {**unavailable, "canonical_id": "grp_K4DSD7RQXTY3"})


# --- B15: recorded scenario mappings and the null dataset (plan §2 ADG steps 2-3) ----------


class TestB15Scenarios:
    def test_the_nine_recorded_mappings_are_read_from_scenario_refs(
        self, hosted_demo: Settings
    ) -> None:
        """CD-B15-8: the vendored manifest's ``golden:`` tag is the mapping's only source
        (review N6); every other item, every comparison and every guide stays null."""
        refs = vendor.manifest()["scenario_refs"]
        tagged = {
            tag.removeprefix("golden:"): key
            for key, ref in refs.items()
            for tag in ref["tags"]
            if tag.startswith("golden:")
        }
        assert tagged == SE_SCENARIO_KEYS and len(tagged) == 9
        served = {item["id"]: item for item in ebm.scenario_documents(hosted_demo)}
        for item_id, item in served.items():
            _assert_valid("scenario", item)
            expected = refs[tagged[item_id]]["id"] if item_id in tagged else None
            assert item["canonical_scenario_id"] == expected, item_id
        assert set(tagged) <= set(served)
        assert served["apollo"]["canonical_scenario_id"] == "scn_BCNQGTSXTKHJ"

    def test_the_reference_estate_serves_null_dataset_refs_and_no_guide(self) -> None:
        """CD-B15-9: the estate serves no synthetic-enterprise projection, so its C15 dataset
        is null and it serves no guide. It defines no C14 item at all; its refs are C19's
        (``TestB15C19Refs`` covers them).

        Null here whether or not the build commit is known: D-08 gave the estate C3 provenance
        of its own, and that provenance names no synthetic-enterprise projection. What C3 says
        is asserted by ``TestRuntimeInfo``; this is about what the refs claim."""
        settings = _demo_settings("adg-reference-estate", None)
        assert ebm.c15_dataset(settings) is None
        assert ebm.scenario_documents(settings) == []
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(build_info, "source_revision", lambda: "1" * 40)
            assert ebm.info_document(settings)["dataset"] is not None
            assert ebm.c15_dataset(settings) is None

    def test_a_null_dataset_is_never_exact_and_never_compared(self) -> None:
        ref = ebm_views.entity_ref(
            None, app_type="group_sid", app_id="S-1", kind="group", canonical_id="grp_K4DSD7RQXTY3"
        )
        assert ref == {
            "resolution": "unavailable_projection",
            "reason": ebm_views.NULL_DATASET_REASON,
            "app_local": {"application": "adg", "type": "group_sid", "id": "S-1"},
            "dataset": None,
        }
        _assert_valid("entity-reference", ref)
        assert ebm_views.with_consumer_dataset(ref, "genesee-press@9.0.0") == ref
        # 1.2.0 refuses a null dataset beside any other resolution.
        exact = ebm_views.entity_ref(
            ebm_views.dataset_ref(vendor.lock()),
            app_type="group_sid",
            app_id="S-1",
            kind="group",
            canonical_id="grp_K4DSD7RQXTY3",
        )
        assert errors("entity-reference", {**exact, "dataset": None})


# --- C14 guides (1.1.0, B14) -----------------------------------------------------------------

REPOSITORY = Path(__file__).resolve().parents[3]
UUID_TEXT = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
DEPLOYMENTS = ["hosted_demo", "dev_demo"]


def _guides(settings: Settings) -> list[dict[str, Any]]:
    return [item for item in ebm.scenario_documents(settings) if "guide" in item]


def _calls(guide: dict[str, Any]) -> list[dict[str, Any]]:
    """Every request a guide makes: its steps' requests, then its evidence links."""
    calls: list[dict[str, Any]] = [step["request"] for step in guide["investigation_steps"]]
    return calls + list(guide["evidence_links"])


def _template(settings: Settings, method: str, path: str) -> str:
    """The one OpenAPI route template ``path`` is a concrete instance of (``_`` bound)."""
    found: list[str] = [
        template
        for template, item in create_app(settings).openapi()["paths"].items()
        if method.lower() in item
        and re.fullmatch(re.sub(r"\\{\w+\\}", "[^/]+", re.escape(template)), path)
    ]
    assert len(found) == 1, (method, path, found)
    return found[0]


def _route_capabilities(settings: Settings) -> dict[tuple[str, str], set[object]]:
    """(method, template) -> the capabilities its dependencies require, include-time ones too."""
    found: dict[tuple[str, str], set[object]] = {}
    for path, route, extra in _routes(settings):
        closures = [getattr(f, "__closure__", None) or () for f in extra]
        caps = _required_capabilities(route) | {c.cell_contents for cl in closures for c in cl}
        for method in route.methods or ():
            found[(method, re.sub(r":path\}", "}", path))] = {
                c for c in caps if isinstance(c, Capability)
            }
    return found


def _defines(path: Path, names: list[str]) -> bool:
    """Whether the module at ``path`` defines the class/function chain ``names``."""
    scope: list[Any] = ast.parse(path.read_text("utf-8")).body
    for name in names:
        found = [
            node
            for node in scope
            if isinstance(node, ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef)
            and node.name == name
        ]
        if not found:
            return False
        scope = found[0].body
    return True


@pytest.mark.parametrize("deployment", DEPLOYMENTS)
class TestGuides:
    """C14 1.1.0 rules 1-9 over the guides each deployment serves; 10-13 are the schema's."""

    def test_all_five_are_served_and_validate(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        guides = _guides(request.getfixturevalue(deployment))
        assert [item["id"] for item in guides] == list(GUIDE_IDS)
        for item in guides:
            _assert_valid("scenario", item)
            assert item["canonical_scenario_id"] is None
            assert all(step["mutates"] is False for step in item["guide"]["investigation_steps"])

    def test_rule_1_steps_are_numbered_and_bindings_look_back(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        for item in _guides(request.getfixturevalue(deployment)):
            guide = item["guide"]
            steps = guide["investigation_steps"]
            assert [step["n"] for step in steps] == list(range(1, len(steps) + 1))
            first_listing = {
                rel: min(s["n"] for s in steps if rel in s["evidence"])
                for rel in {rel for s in steps for rel in s["evidence"]}
            }
            calls = [(step["n"], step["request"]) for step in steps] + [
                (first_listing[link["rel"]] + 1, link) for link in guide["evidence_links"]
            ]
            for before, call in calls:
                bindings = [v for v in call.get("query", {}).values() if isinstance(v, dict)]
                bindings += call.get("path_bindings", [])
                assert all(b["from_step"] < before for b in bindings), (item["id"], call)
                segments = call["path"].split("/")
                bound = [b["segment"] for b in call.get("path_bindings", [])]
                assert len(bound) == len(set(bound)), call
                assert sorted(bound) == [i for i, s in enumerate(segments) if s == "_"], call

    def test_rule_2_personas_are_this_deployments_and_may_call_every_route(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        settings = request.getfixturevalue(deployment)
        c16 = {p["id"]: p for p in ebm.persona_list(settings)["items"]}
        needs = _route_capabilities(settings)
        for item in _guides(settings):
            guide = item["guide"]
            personas = guide["personas"]
            assert set(personas) <= set(c16)
            assert guide["starting_context"]["persona"] == personas[0]
            assert {s["persona"] for s in guide["investigation_steps"]} - {None} <= set(personas)
            required = set().union(
                *(needs[(r["method"], r["path"])] for r in guide["required_capabilities"])
            )
            for persona in personas:
                roles = frozenset(Role(role) for role in c16[persona]["roles"])
                assert required <= capabilities_for(roles), (item["id"], persona)
            # Lists every persona that may: none is left out.
            assert personas == [
                p
                for p in c16
                if required <= capabilities_for(frozenset(Role(r) for r in c16[p]["roles"]))
            ]
        if deployment == "hosted_demo":  # the release's visitor comes first
            assert all(i["guide"]["personas"] == ["viewer", "planner"] for i in _guides(settings))

    def test_rule_3_outcomes_and_evidence_resolve(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        for item in _guides(request.getfixturevalue(deployment)):
            guide = item["guide"]
            outcomes = [o["id"] for o in guide["expected_outcomes"]]
            rels = [link["rel"] for link in guide["evidence_links"]]
            assert len(outcomes) == len(set(outcomes)) and len(rels) == len(set(rels))
            steps = guide["investigation_steps"]
            assert {o for s in steps for o in s["outcomes"]} == set(outcomes), item["id"]
            assert {r for s in steps for r in s["evidence"]} == set(rels), item["id"]

    def test_rule_4_every_call_is_a_documented_route_and_listed(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        settings = request.getfixturevalue(deployment)
        document = create_app(settings).openapi()["paths"]
        for item in _guides(settings):
            guide = item["guide"]
            used = []
            for call in _calls(guide):
                template = _template(settings, call["method"], call["path"])
                used.append((call["method"], template))
                operation = document[template][call["method"].lower()]
                names = {p["name"] for p in operation.get("parameters", []) if p["in"] == "query"}
                assert set(call.get("query", {})) <= names, (item["id"], call)
            listed = [(r["method"], r["path"]) for r in guide["required_capabilities"]]
            assert len(listed) == len(set(listed)) and set(listed) == set(used), item["id"]
            first = guide["investigation_steps"][0]["request"]
            assert item["start"] == [
                {
                    "rel": "first_step",
                    "method": first["method"],
                    "path": _template(settings, first["method"], first["path"]),
                }
            ]

    def test_rule_5_c2_capability_is_the_covering_entry_or_null(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        settings = request.getfixturevalue(deployment)
        c2 = ebm.capabilities_document(settings)
        covering = {
            (op["method"], op["path"]): capability["id"]
            for capability in c2.get("capabilities", [])
            for op in capability["operations"]
        }
        assert ("runtime_type" in c2) is (deployment == "hosted_demo")  # checkout: short form
        for item in _guides(settings):
            for entry in item["guide"]["required_capabilities"]:
                assert entry["c2_capability"] == covering.get((entry["method"], entry["path"]))
                # Every guide route is a read: the full C2 lists only unsafe routes.
                assert entry["method"] == "GET" and entry["c2_capability"] is None

    def test_rule_6_dataset_requirements_are_c3(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        settings = request.getfixturevalue(deployment)
        c3 = ebm.info_document(settings)["dataset"]
        scenarios = set(vendor.header()["scenarios"])
        for item in _guides(settings):
            required = item["guide"]["dataset_requirements"]
            assert {k: required[k] for k in ("dataset", "contract_version", "projection")} == {
                k: c3[k] for k in ("dataset", "contract_version", "projection")
            }
            assert required["snapshots"] == [s["name"] for s in c3["snapshots"]]
            assert required["se_scenario_keys"] and set(required["se_scenario_keys"]) <= scenarios

    def test_rule_7_every_asserting_test_exists(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        for item in _guides(request.getfixturevalue(deployment)):
            for outcome in item["guide"]["expected_outcomes"]:
                for node in outcome["asserted_by"]:
                    file, *names = node.split("::")
                    path = REPOSITORY / file
                    assert path.is_file() and file.startswith("backend/tests/"), node
                    assert names[-1].startswith("test_") and _defines(path, names), node

    def test_rule_8_presentation_is_live(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        for item in _guides(request.getfixturevalue(deployment)):
            assert item["guide"]["presentation"] == {
                "source": "live",
                "capture_source_revision": None,
            }

    def test_rule_9_no_engine_id_is_written_into_a_request(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        """Engine results here are UUIDs (runs, comparisons); none is ever a literal."""
        for item in _guides(request.getfixturevalue(deployment)):
            for call in _calls(item["guide"]):
                literals = [
                    call["path"],
                    *(v for v in call.get("query", {}).values() if isinstance(v, str)),
                ]
                assert not any(UUID_TEXT.search(value) for value in literals), call

    def test_exact_refs_are_the_vendored_records(
        self, deployment: str, request: pytest.FixtureRequest
    ) -> None:
        records = {
            "account": {
                e["account_canonical_id"]: e["sid"] for e in vendor.records("employees.jsonl")
            },
            "group": {g["canonical_id"]: g["name"] for g in vendor.records("groups.jsonl")},
            "host": {h["canonical_id"]: h["name"] for h in vendor.records("hosts.jsonl")},
            "organization": {
                o["canonical_id"]: o["name"] for o in vendor.records("organization.jsonl")
            },
        }
        groups = {g["name"]: g["sid"] for g in vendor.records("groups.jsonl")}
        for item in _guides(request.getfixturevalue(deployment)):
            exact = [ref for ref in item["entities"] if ref["resolution"] == "exact"]
            assert [ref["kind"] for ref in exact].count("organization") == 1, item["id"]
            for ref in item["entities"]:
                _assert_valid("entity-reference", ref)
            for ref in exact:
                expected = records[ref["kind"]][ref["canonical_id"]]
                local = ref["app_local"]["id"]
                if ref["kind"] == "group":  # the app id is the SID, the record names the group
                    assert groups[expected] == local, ref
                else:
                    assert expected == local, ref


class TestGuideServing:
    def test_dataset_values_reach_the_steps(self) -> None:
        dataset = cached_dataset(CANONICAL_DATASET)
        [g] = [s for s in dataset_scenarios(dataset) if s.key == "G"]
        [nested] = [d for d in dataset_guides(dataset) if d.key == GUIDE_IDS[0]]
        person = next(s for s in g.subjects if s.kind == "person")
        assert nested.steps[1]["request"]["path"] == (
            f"/api/v1/access/paths/principals/{person.sid}/resources/" + quote(g.resource, safe="")
        )

    def test_a_mutating_guide_is_withheld_where_nothing_may_write(
        self, hosted_demo: Settings, dev_demo: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        [first, *rest] = dataset_guides(cached_dataset(CANONICAL_DATASET))
        write = {**first.steps[-1], "request": {**first.steps[-1]["request"], "method": "POST"}}
        writing = dataclasses.replace(first, steps=(*first.steps[:-1], {**write, "mutates": True}))
        monkeypatch.setattr(ebm, "dataset_guides", lambda _: (writing, *rest))

        assert [i["id"] for i in _guides(dev_demo)] == list(GUIDE_IDS)
        assert [i["id"] for i in _guides(hosted_demo)] == list(GUIDE_IDS[1:])

    @pytest.mark.parametrize(
        "failure",
        [
            LookupError("0 employees carry the tag 'golden:deep-chain'; expected one."),
            TypeError("'NoneType' object is not subscriptable"),  # a bug, not missing data
        ],
        ids=lambda failure: type(failure).__name__,
    )
    def test_a_guide_that_fails_to_build_is_withheld_alone(
        self,
        failure: Exception,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        dataset = cached_dataset(CANONICAL_DATASET)

        def broken(_: object) -> NoReturn:
            raise failure

        monkeypatch.setattr(
            guides, "BUILDERS", (*guides.BUILDERS[:1], broken, *guides.BUILDERS[2:])
        )
        with caplog.at_level(logging.WARNING, logger=guides.logger.name):
            built = guides.build_guides(
                build_canon(),
                dataset_scenarios(dataset),
                dataset_investigations(dataset),
                dataset_comparisons(dataset),
            )
        assert [item.key for item in built] == [GUIDE_IDS[0], *GUIDE_IDS[2:]]
        [record] = [r for r in caplog.records if r.getMessage() == "demo.guide.withheld"]
        assert record.__dict__["guide"] == GUIDE_IDS[1]
        assert record.__dict__["error"] == type(failure).__name__

    async def test_a_guide_that_fails_to_shape_withholds_only_itself(
        self,
        demo_client: AsyncClient,
        hosted_demo: Settings,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        """B14 review m1: an error shaping one guide at request time (any type) must not fail
        the catalogue or any other item, the ten 1.0.0 items included."""
        broken_id = GUIDE_IDS[2]
        expected = [i["id"] for i in ebm.scenario_documents(hosted_demo) if i["id"] != broken_id]
        shape = ebm._guide

        def failing(settings: Settings, ref: Any, item: Any, c2: Any) -> Any:
            if item.key == broken_id:
                raise RuntimeError("a second organization.jsonl row")
            return shape(settings, ref, item, c2)

        monkeypatch.setattr(ebm, "_guide", failing)
        headers = auth_headers(hosted_demo, "viewer")
        with caplog.at_level(logging.WARNING, logger=ebm.logger.name):
            listing = await demo_client.get("/api/v1/demo/scenarios", headers=headers)
        assert listing.status_code == 200
        _assert_valid("scenario.list", listing.json())
        assert [i["id"] for i in listing.json()["items"]] == expected
        assert len([i for i in expected if i not in GUIDE_IDS]) == 10
        for item_id in (expected[0], GUIDE_IDS[0], GUIDE_IDS[3]):
            detail = await demo_client.get(f"/api/v1/demo/scenarios/{item_id}", headers=headers)
            assert detail.status_code == 200, item_id
        gone = await demo_client.get(f"/api/v1/demo/scenarios/{broken_id}", headers=headers)
        assert gone.status_code == 404
        withheld = [r for r in caplog.records if r.getMessage() == "demo.guide.withheld"]
        assert withheld and {r.__dict__["guide"] for r in withheld} == {broken_id}
        assert {r.__dict__["error"] for r in withheld} == {"RuntimeError"}

    def test_an_unreadable_c2_withholds_the_guides_not_the_catalogue(
        self,
        hosted_demo: Settings,
        monkeypatch: pytest.MonkeyPatch,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        def failing(_: Settings) -> NoReturn:
            raise OSError("the release record cannot be read")

        monkeypatch.setattr(ebm, "capabilities_document", failing)
        with caplog.at_level(logging.WARNING, logger=ebm.logger.name):
            items = ebm.scenario_documents(hosted_demo)
        assert len(items) == 10
        assert not {i["id"] for i in items} & set(GUIDE_IDS)
        withheld = [r for r in caplog.records if r.getMessage() == "demo.guide.withheld"]
        assert [r.__dict__["guide"] for r in withheld] == list(GUIDE_IDS)
        assert {r.__dict__["error"] for r in withheld} == {"OSError"}

    def test_only_personas_holding_every_needed_capability_are_listed(
        self, dev_demo: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        [first, *rest] = dataset_guides(cached_dataset(CANONICAL_DATASET))
        stricter = dataclasses.replace(first, capabilities=first.capabilities | {"settings:read"})
        monkeypatch.setattr(ebm, "dataset_guides", lambda _: (stricter, *rest))

        [item, *_] = _guides(dev_demo)
        assert item["guide"]["personas"] == ["auditor", "admin"]
        assert item["guide"]["starting_context"]["persona"] == "auditor"

    def test_without_a_persona_that_may_read_a_guide_is_withheld(self) -> None:
        settings = _demo_settings(CANONICAL_DATASET, None).model_copy(update={"auth_mode": "oidc"})
        assert _guides(settings) == []

    def test_a_guide_needs_exactly_the_capabilities_of_its_routes(self, dev_demo: Settings) -> None:
        needs = _route_capabilities(dev_demo)
        for item in dataset_guides(cached_dataset(CANONICAL_DATASET)):
            required = set().union(*(needs[route] for route in item.routes))
            assert {Capability(c) for c in item.capabilities} == required, item.key

    def test_the_narrowed_comparison_says_so(self, dev_demo: Settings) -> None:
        [item] = [i for i in _guides(dev_demo) if i["id"] == GUIDE_IDS[3]]
        assert "point in time" in item["title"]
        assert "instants_not_principals" in {
            limit["code"] for limit in item["guide"]["limitations"]
        }


# --- C16 -------------------------------------------------------------------------------------


class TestPersonas:
    async def test_the_list_validates_and_names_the_configured_users(
        self, demo_client: AsyncClient, hosted_demo: Settings
    ) -> None:
        response = await demo_client.get("/api/v1/demo/personas")
        body = response.json()

        assert response.status_code == 200
        _assert_valid("persona.list", body)
        assert [p["id"] for p in body["items"]] == [
            u.username for u in hosted_demo.development_users
        ]
        assert all(p["presentation_only"] is True for p in body["items"])

    async def test_listing_creates_no_session(self, demo_client: AsyncClient) -> None:
        response = await demo_client.get("/api/v1/demo/personas")
        assert "set-cookie" not in response.headers
        assert "access_token" not in response.text

    def test_without_development_sign_in_there_are_none(self, hosted_demo: Settings) -> None:
        settings = hosted_demo.model_copy(update={"auth_mode": "oidc"})
        if settings.is_development_auth:  # pragma: no cover - depends on the settings model
            pytest.skip("auth mode is derived, not a field")
        assert ebm.persona_list(settings)["items"] == []

    def test_personas_are_absent_outside_a_demo(self, production: Settings) -> None:
        assert ("GET", "/api/v1/demo/personas") not in _served(production)

    def test_a_release_lists_the_visitor_first_with_descriptions(
        self, hosted_demo: Settings
    ) -> None:
        """B12F T1/C16: the visitor first, the rest optional read-only personas."""
        document = ebm.persona_list(hosted_demo)
        _assert_valid("persona.list", document)
        items = document["items"]
        assert [p["id"] for p in items] == ["viewer", "planner"]
        assert "Explore the demo" in items[0]["description"]
        assert "read-only" in items[1]["description"]
        assert {p["sign_in"] for p in items} == {"passwordless_demo"}

    def test_a_checkout_demo_keeps_null_descriptions(self, dev_demo: Settings) -> None:
        assert {p["description"] for p in ebm.persona_list(dev_demo)["items"]} == {None}

    def test_roles_are_the_configured_roles(self, hosted_demo: Settings) -> None:
        roles = {p["id"]: p["roles"] for p in ebm.persona_list(hosted_demo)["items"]}
        for user in hosted_demo.development_users:
            assert roles[user.username] == sorted(r.value for r in user.roles)
        assert Role.VIEWER.value in roles["viewer"]
