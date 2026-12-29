"""The anonymous gate's decision, without a server (D-ADG-10B, DESIGN.md sections 3 to 6).

Everything here calls :meth:`AnonymousGate.admit` on a request built by hand, so each
condition can be flipped alone. The end-to-end behaviour (the same decision through the real
dependency chain, the 401 for everything else) is in ``tests/api/test_anonymous_demo_access.py``.
"""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException, Request

from app.auth.anonymous import (
    ANONYMOUS_ALLOWLIST,
    ANONYMOUS_CAPABILITIES,
    ANONYMOUS_PRINCIPAL,
    MAX_QUERY_BYTES,
    AnonymousGate,
)
from app.auth.dependencies import COLLECTOR_KEY_HEADER
from app.auth.roles import ROLE_CAPABILITIES, Capability, Role, capabilities_for
from app.config import Settings, build_settings
from app.main import create_app
from app.runtime_mode import RuntimeMode


def demo_settings(tmp_path: Path, **overrides: Any) -> Settings:
    record = tmp_path / "demo-release.json"
    record.write_text(json.dumps({}), encoding="utf-8")
    values: dict[str, Any] = {
        "environment": "test",
        "log_format": "text",
        "runtime_mode": "demo",
        "database_url": "postgresql+psycopg://adg:pw@localhost:5432/adg_demo",
        "demo_release_record": str(record),
        "dev_auth_users": "viewer:viewer,planner:remediation_planner",
        "dev_auth_secret": "a-fixed-secret-for-these-tests-only",
        "anonymous_demo_access": True,
    }
    values.update(overrides)
    return build_settings(**values)


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def request_for(
    app: Any,
    *,
    method: str = "GET",
    template: str | None = "/auth/me",
    headers: dict[str, str] | None = None,
    query: str = "",
) -> Request:
    scope: dict[str, Any] = {
        "type": "http",
        "method": method,
        "path": template or "/",
        "query_string": query.encode(),
        "headers": [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()],
        "app": app,
        "state": {},
    }
    if template is not None:
        scope["route"] = type("Route", (), {"path": template})()
    return Request(scope)


@pytest.fixture
def app(tmp_path: Path) -> Any:
    application = create_app(demo_settings(tmp_path))
    application.state.anonymous_demo_verified = True
    return application


@pytest.fixture
def gate(app: Any) -> AnonymousGate:
    gate: AnonymousGate = app.state.anonymous_gate
    return gate


class TestThePrincipal:
    def test_capabilities_are_a_viewer_subset(self) -> None:
        assert capabilities_for(frozenset({Role.VIEWER})) >= ANONYMOUS_CAPABILITIES
        assert capabilities_for(frozenset({Role.VIEWER})) > ANONYMOUS_CAPABILITIES

    def test_no_capability_beyond_the_viewer_role(self) -> None:
        everything = frozenset(Capability)
        beyond_viewer = everything - ROLE_CAPABILITIES[Role.VIEWER]
        assert not (ANONYMOUS_PRINCIPAL.granted & beyond_viewer)
        for name in (
            "GOVERNANCE_READ",
            "GOVERNANCE_REVIEW",
            "GOVERNANCE_MANAGE",
            "SIMULATIONS_READ",
            "SIMULATIONS_RUN",
            "REMEDIATION_READ",
            "REMEDIATION_PLAN",
            "REMEDIATION_APPROVE",
            "REMEDIATION_EXPORT",
            "SETTINGS_READ",
            "SETTINGS_WRITE",
            "ALERTS_MANAGE",
            "COLLECTORS_INGEST",
        ):
            assert not ANONYMOUS_PRINCIPAL.can(Capability[name])

    def test_the_principal_is_fixed_and_immutable(self) -> None:
        assert ANONYMOUS_PRINCIPAL.subject == "anonymous"
        assert ANONYMOUS_PRINCIPAL.source == "anonymous"
        assert ANONYMOUS_PRINCIPAL.roles == frozenset()
        assert ANONYMOUS_PRINCIPAL.email is None
        assert ANONYMOUS_PRINCIPAL.expires_at is None
        assert ANONYMOUS_PRINCIPAL.development is False
        with pytest.raises(dataclasses.FrozenInstanceError):
            ANONYMOUS_PRINCIPAL.granted = frozenset(Capability)  # type: ignore[misc]

    def test_the_allowlist_is_get_only(self) -> None:
        assert ANONYMOUS_ALLOWLIST
        assert {method for method, _ in ANONYMOUS_ALLOWLIST} == {"GET"}

    def test_credential_headers_include_the_collector_key(self, gate: AnonymousGate) -> None:
        from app.auth import anonymous

        assert COLLECTOR_KEY_HEADER.lower() in anonymous._CREDENTIAL_HEADERS


class TestActiveRequiresEveryCondition:
    def test_all_conditions_true_admits(self, app: Any, gate: AnonymousGate) -> None:
        assert gate.admit(request_for(app)) is ANONYMOUS_PRINCIPAL
        gate.release()

    @pytest.mark.parametrize(
        "break_it",
        [
            lambda app: setattr(app.state, "anonymous_demo_verified", False),
            lambda app: delattr(app.state, "anonymous_demo_verified"),
            lambda app: setattr(app.state, "anonymous_demo_verified", "yes"),
            lambda app: object.__setattr__(app.state.settings, "anonymous_demo_access", False),
            lambda app: object.__setattr__(
                app.state.settings, "runtime_mode", RuntimeMode.PRODUCTION
            ),
            lambda app: object.__setattr__(app.state.settings, "demo_release_record", ""),
        ],
        ids=[
            "not-verified",
            "verification-never-ran",
            "verified-is-not-exactly-true",
            "setting-off",
            "production-mode",
            "no-release-record",
        ],
    )
    def test_any_condition_false_is_not_anonymous(
        self, app: Any, gate: AnonymousGate, break_it: Any
    ) -> None:
        break_it(app)
        assert gate.admit(request_for(app)) is None
        assert gate.inflight == 0


class TestWhatIsAnonymous:
    @pytest.mark.parametrize(
        "headers",
        [
            {"Authorization": "Bearer abc"},
            {"Authorization": "Bearer "},
            {"Authorization": ""},
            {"Authorization": "Basic Zm9vOmJhcg=="},
            {COLLECTOR_KEY_HEADER: "k" * 40},
        ],
        ids=["bearer", "empty-bearer", "empty-header", "basic", "collector-key"],
    )
    def test_a_credential_attempt_is_never_anonymous(
        self, app: Any, gate: AnonymousGate, headers: dict[str, str]
    ) -> None:
        assert gate.admit(request_for(app, headers=headers)) is None

    @pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get"])
    def test_only_the_exact_get_method(self, app: Any, gate: AnonymousGate, method: str) -> None:
        assert gate.admit(request_for(app, method=method)) is None

    @pytest.mark.parametrize(
        "template",
        [
            None,
            "/api/v1/principals",
            "/api/v1/changes/{anything}",
            "/api/v1/changes/",
            "/API/V1/CHANGES",
            "/auth/dev/login",
            "/auth/config",
        ],
    )
    def test_only_a_listed_route_template(
        self, app: Any, gate: AnonymousGate, template: str | None
    ) -> None:
        assert gate.admit(request_for(app, template=template)) is None

    @pytest.mark.parametrize("entry", sorted(ANONYMOUS_ALLOWLIST))
    def test_every_listed_operation_is_admitted(
        self, app: Any, gate: AnonymousGate, entry: tuple[str, str]
    ) -> None:
        method, template = entry
        assert gate.admit(request_for(app, method=method, template=template)) is not None
        gate.release()


class TestBounds:
    def admit(self, app: Any, gate: AnonymousGate, query: str) -> Any:
        return gate.admit(request_for(app, template="/api/v1/changes", query=query))

    def test_the_page_cap_is_inclusive(self, app: Any, gate: AnonymousGate) -> None:
        assert self.admit(app, gate, "limit=50") is not None
        gate.release()
        with pytest.raises(HTTPException) as refused:
            self.admit(app, gate, "limit=51")
        assert refused.value.status_code == 422

    @pytest.mark.parametrize(
        "query",
        [
            "limit=0",
            "limit=-1",
            "limit=1.5",
            "limit=",
            "limit=abc",
            "limit=%D9%A3",
            "limit=1&limit=2",
        ],
    )
    def test_a_malformed_or_repeated_limit_is_refused(
        self, app: Any, gate: AnonymousGate, query: str
    ) -> None:
        with pytest.raises(HTTPException) as refused:
            self.admit(app, gate, query)
        assert refused.value.status_code == 422
        assert gate.inflight == 0

    def test_a_long_query_is_refused(self, app: Any, gate: AnonymousGate) -> None:
        with pytest.raises(HTTPException) as refused:
            self.admit(app, gate, "q=" + "a" * MAX_QUERY_BYTES)
        assert refused.value.status_code == 422


class TestRateAndConcurrency:
    def test_the_concurrency_cap_holds_and_releases(self, tmp_path: Path) -> None:
        app = create_app(demo_settings(tmp_path, anonymous_demo_max_concurrency=2))
        app.state.anonymous_demo_verified = True
        gate: AnonymousGate = app.state.anonymous_gate
        assert gate.admit(request_for(app)) is not None
        assert gate.admit(request_for(app)) is not None
        with pytest.raises(HTTPException) as busy:
            gate.admit(request_for(app))
        assert busy.value.status_code == 429
        assert busy.value.headers is not None and int(busy.value.headers["Retry-After"]) >= 1
        assert gate.inflight == 2
        gate.release()
        assert gate.admit(request_for(app)) is not None
        gate.release()
        gate.release()
        assert gate.inflight == 0
        gate.release()  # never negative
        assert gate.inflight == 0

    def test_the_global_bucket_refuses_then_refills(self, tmp_path: Path) -> None:
        app = create_app(demo_settings(tmp_path, anonymous_demo_global_rate_per_minute=3))
        app.state.anonymous_demo_verified = True
        clock = Clock()
        gate = AnonymousGate(app.state.settings, clock=clock)
        for _ in range(3):
            assert gate.admit(request_for(app, template="/api/v1/risks/rules")) is not None
            gate.release()
        with pytest.raises(HTTPException) as limited:
            gate.admit(request_for(app, template="/api/v1/risks/rules"))
        assert limited.value.status_code == 429
        assert limited.value.headers is not None
        assert 1 <= int(limited.value.headers["Retry-After"]) <= 60
        clock.now += 20  # 3 per minute is one token per 20 s
        assert gate.admit(request_for(app, template="/api/v1/risks/rules")) is not None
        gate.release()

    def test_a_refused_request_holds_no_slot(self, tmp_path: Path) -> None:
        app = create_app(demo_settings(tmp_path, anonymous_demo_global_rate_per_minute=1))
        app.state.anonymous_demo_verified = True
        gate: AnonymousGate = app.state.anonymous_gate
        assert gate.admit(request_for(app, template="/api/v1/risks/rules")) is not None
        gate.release()
        with pytest.raises(HTTPException):
            gate.admit(request_for(app, template="/api/v1/risks/rules"))
        assert gate.inflight == 0

    def test_the_bucket_table_is_bounded(self, tmp_path: Path) -> None:
        from app.auth import anonymous

        buckets = anonymous._TokenBuckets(60, Clock())
        for index in range(anonymous._MAX_BUCKET_KEYS + 500):
            buckets.take(f"client-{index}")
        assert len(buckets._state) == anonymous._MAX_BUCKET_KEYS


def test_the_settings_defaults_leave_it_off() -> None:
    assert build_settings(environment="test").anonymous_demo_access is False
