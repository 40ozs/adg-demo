"""Regression tests for the R-SEC review of D-ADG-10B (findings F1 to F5, remediation round 1).

Each class is the reviewer's reproduction, inverted to assert the correct behaviour. The
database side of F2 (a real marker flipped in PostgreSQL) is in
``tests/db/test_anonymous_demo_access_db.py``.
"""

from __future__ import annotations

import json
import types
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from fastapi.responses import PlainTextResponse, Response
from httpx import ASGITransport, AsyncClient
from starlette.requests import Request

import app.main as main_module
from app.auth import anonymous as anonymous_module
from app.auth.anonymous import (
    ANONYMOUS_ALLOWLIST,
    MARKER_RECHECK_SECONDS,
    AnonymousGate,
)
from app.auth.dependencies import CurrentPrincipal
from app.config import Settings, build_settings
from app.demo_mode.marker import DemoTargetRefused
from app.main import create_app
from tests.api.test_authorization import ExplodingDatabase

EDGE = "e" * 40
WINDOW = {"from": "2025-09-10T00:00:00Z", "to": "2026-10-08T00:00:00Z"}


class Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def demo_settings(tmp_path: Path, **overrides: Any) -> Settings:
    record = tmp_path / "demo-release.json"
    record.write_text(json.dumps({}), encoding="utf-8")
    values: dict[str, Any] = {
        "environment": "test",
        "log_format": "text",
        "runtime_mode": "demo",
        "database_url": "postgresql+psycopg://adg:pw@localhost:5432/adg_demo",
        "demo_release_record": str(record),
        "dev_auth_users": "viewer:viewer",
        "dev_auth_secret": "a-fixed-secret-for-these-tests-only",
        "anonymous_demo_access": True,
    }
    values.update(overrides)
    return build_settings(**values)


@pytest.fixture(autouse=True)
def verified_startup(monkeypatch: pytest.MonkeyPatch) -> None:
    async def verify(settings: Settings, database: Any) -> Any:
        return types.SimpleNamespace(key="genesee-press", company_name="Genesee Press")

    async def no_revocations(database: Any, revocations: Any) -> None:
        return None

    monkeypatch.setattr(main_module, "verify_demo_startup", verify)
    monkeypatch.setattr(main_module, "require_release_build", lambda record: None)
    monkeypatch.setattr(main_module, "load_revocations", no_revocations)


@asynccontextmanager
async def serving(
    settings: Settings, *, clock: Clock | None = None, verify: Any = None
) -> AsyncIterator[AsyncClient]:
    """The real lifespan; the gate is swapped for one on a test clock (and test marker check)."""
    app = create_app(settings)
    async with app.router.lifespan_context(app):
        app.state.database = ExplodingDatabase()
        if clock is not None:
            gate = AnonymousGate(settings, clock=clock, verify=verify)
            gate.mark_verified()
            app.state.anonymous_gate = gate
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            client.app = app  # type: ignore[attr-defined]
            yield client


def edge(ip: str) -> dict[str, str]:
    return {"X-ADG-Edge-Secret": EDGE, "X-ADG-Client-IP": ip}


class TestF1RefusalsSpendNoSharedToken:
    """R9: a refusal for one caller's own limit or for concurrency spends no global token."""

    async def test_an_over_limit_client_does_not_reduce_another_clients_service(
        self, tmp_path: Path
    ) -> None:
        # The reviewer's frozen-clock scenario (R-SEC F1), inverted: B was refused (429) there.
        settings = demo_settings(
            tmp_path,
            client_ip_trust=True,
            client_ip_edge_secret=EDGE,
            anonymous_demo_global_rate_per_minute=100,
            anonymous_demo_client_rate_per_minute=10,
        )
        async with serving(settings, clock=Clock()) as client:
            served_a = sum(
                [
                    (
                        await client.get("/api/v1/risks/rules", headers=edge("198.51.100.7"))
                    ).status_code
                    == 200
                    for _ in range(100)
                ]
            )
            for_b = await client.get("/api/v1/risks/rules", headers=edge("203.0.113.9"))
        assert served_a == 10
        assert for_b.status_code == 200

    async def test_a_flood_from_one_client_leaves_the_shared_bucket_for_others(
        self, tmp_path: Path
    ) -> None:
        settings = demo_settings(
            tmp_path,
            client_ip_trust=True,
            client_ip_edge_secret=EDGE,
            anonymous_demo_global_rate_per_minute=100,
            anonymous_demo_client_rate_per_minute=10,
        )
        async with serving(settings, clock=Clock()) as client:
            for _ in range(100):
                await client.get("/api/v1/risks/rules", headers=edge("198.51.100.7"))
            codes = []
            for n in range(1, 91):
                response = await client.get("/api/v1/risks/rules", headers=edge(f"203.0.113.{n}"))
                codes.append(response.status_code)
        assert codes == [200] * 90  # 100 - the 10 A was served; nothing else was spent

    def test_a_concurrency_refusal_spends_no_token(self, tmp_path: Path) -> None:
        settings = demo_settings(
            tmp_path, anonymous_demo_global_rate_per_minute=10, anonymous_demo_max_concurrency=1
        )
        gate = AnonymousGate(settings, clock=Clock())
        app = create_app(settings)
        app.state.anonymous_demo_verified = True

        def request() -> Request:
            scope = {
                "type": "http",
                "method": "GET",
                "path": "/api/v1/risks/rules",
                "headers": [],
                "query_string": b"",
                "app": app,
                "route": types.SimpleNamespace(path="/api/v1/risks/rules"),
            }
            return Request(scope)

        assert gate.admit(request()) is not None  # holds the only slot, spends one token
        for _ in range(20):
            with pytest.raises(Exception, match="Too many"):
                gate.admit(request())
        gate.release()
        admitted = 0
        for _ in range(9):  # 10 tokens - 1 spent by the admitted request
            assert gate.admit(request()) is not None
            gate.release()
            admitted += 1
        assert admitted == 9
        with pytest.raises(Exception, match="Too many"):
            gate.admit(request())  # the bucket is now genuinely empty


class TestF2MarkerIsRechecked:
    """R1, R6: the demo database marker is re-verified at most every 30 s, and fails closed."""

    async def test_a_marker_that_stops_saying_demo_ends_anonymous_service(
        self, tmp_path: Path
    ) -> None:
        clock = Clock()
        calls: list[float] = []
        marker = {"demo": True}

        async def verify(database: Any) -> None:
            calls.append(clock.now)
            if not marker["demo"]:
                raise DemoTargetRefused("not a demo database")

        async with serving(demo_settings(tmp_path), clock=clock, verify=verify) as client:
            assert (await client.get("/auth/me")).status_code == 200
            marker["demo"] = False
            clock.now += MARKER_RECHECK_SECONDS - 1
            # Inside the interval the earlier answer stands, and nothing is re-read.
            assert (await client.get("/auth/me")).status_code == 200
            assert calls == []
            clock.now += 2
            response = await client.get("/auth/me")
            assert response.status_code == 401
            assert (await client.get("/api/v1/risks/rules")).status_code == 401
            assert len(calls) == 1  # the failed answer is cached for the interval too
            # A later passing check restores service: it is a check, not a latch.
            marker["demo"] = True
            clock.now += MARKER_RECHECK_SECONDS + 1
            assert (await client.get("/auth/me")).status_code == 200
            assert len(calls) == 2

    async def test_a_database_that_cannot_be_read_fails_closed(self, tmp_path: Path) -> None:
        clock = Clock()

        async def verify(database: Any) -> None:
            raise ConnectionError("the database is down")

        async with serving(demo_settings(tmp_path), clock=clock, verify=verify) as client:
            assert (await client.get("/auth/me")).status_code == 200
            clock.now += MARKER_RECHECK_SECONDS + 1
            assert (await client.get("/auth/me")).status_code == 401

    async def test_bearer_requests_never_depend_on_the_marker_check(self, tmp_path: Path) -> None:
        clock = Clock()

        async def verify(database: Any) -> None:
            raise DemoTargetRefused("no")

        from tests.support.auth import development_token

        settings = demo_settings(tmp_path)
        token = development_token(settings, "viewer")
        async with serving(settings, clock=clock, verify=verify) as client:
            clock.now += MARKER_RECHECK_SECONDS + 1
            response = await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
            assert response.status_code == 200
            assert response.json()["subject"] != "anonymous"

    async def test_the_lifespan_stamps_the_first_check(self, tmp_path: Path) -> None:
        async with serving(demo_settings(tmp_path)) as client:
            gate = client.app.state.anonymous_gate  # type: ignore[attr-defined]
            assert gate._verified_at is not None  # startup verification starts the interval


#: Query parameters a route accepts that an anonymous caller does NOT get. Deliberate: a
#: parameter that is in neither this table nor the allowlist fails the test below, so adding
#: one to a route forces a decision about whether it is anonymous.
NOT_ANONYMOUS: dict[tuple[str, str], set[str]] = {
    ("GET", "/api/v1/changes"): {
        "server",
        "share",
        "directory",
        "principal",
        "group",
        "kind",
        "action",
        "significance",
        "min_severity",
        "cursor",
        "q",
        "sort",
    },
    ("GET", "/api/v1/changes/summary"): {
        "server",
        "share",
        "directory",
        "principal",
        "group",
        "kind",
        "action",
        "significance",
        "min_severity",
    },
    # A-4: the directory inventory is not on the allowlist at all; every parameter is decided.
    ("GET", "/api/v1/directories"): {
        "q",
        "server",
        "share",
        "acl_boundary",
        "resource_kind",
        "sort",
        "limit",
        "cursor",
    },
    # A-R4: the cross-server share list, likewise not anonymous.
    ("GET", "/api/v1/shares"): {"q", "server", "sort", "limit", "cursor"},
}


class TestF3QueryParametersAreDeclared:
    """R2, R5: each allowlisted operation declares the query parameters anonymous callers get."""

    def test_every_route_parameter_is_decided_one_way_or_the_other(self, tmp_path: Path) -> None:
        # The published contract lists every query parameter of every operation, aliases included.
        paths = create_app(demo_settings(tmp_path)).openapi()["paths"]
        seen: dict[tuple[str, str], set[str]] = {
            (method.upper(), path): {
                p["name"] for p in op.get("parameters", []) if p["in"] == "query"
            }
            for path, item in paths.items()
            for method, op in item.items()
            if isinstance(op, dict)
        }
        assert set(ANONYMOUS_ALLOWLIST) <= set(seen)
        for key, declared in ANONYMOUS_ALLOWLIST.items():
            decided = declared | NOT_ANONYMOUS.get(key, set())
            assert seen[key] == decided, (
                f"{key}: route has {sorted(seen[key])}; declared anonymous or deliberately not "
                f"anonymous: {sorted(decided)}. Decide for the new parameter."
            )
            assert declared <= seen[key], f"{key} declares a parameter the route does not have"
            assert not declared & NOT_ANONYMOUS.get(key, set())

    def test_a_route_that_is_never_anonymous_decides_every_parameter_too(
        self, tmp_path: Path
    ) -> None:
        paths = create_app(demo_settings(tmp_path)).openapi()["paths"]
        for (method, path), decided in NOT_ANONYMOUS.items():
            if (method, path) in ANONYMOUS_ALLOWLIST:
                continue
            operation = paths[path][method.lower()]
            seen = {p["name"] for p in operation.get("parameters", []) if p["in"] == "query"}
            assert seen == decided, f"{method} {path}: {sorted(seen)} != {sorted(decided)}"

    async def test_the_directory_inventory_is_refused_to_an_anonymous_visitor(
        self, tmp_path: Path
    ) -> None:
        async with serving(demo_settings(tmp_path)) as client:
            for route in ("/api/v1/directories", "/api/v1/shares"):
                assert ("GET", route) not in ANONYMOUS_ALLOWLIST
                for params in ({}, {"q": "\\\\fs01"}, {"sort": "-path", "limit": "5"}):
                    response = await client.get(route, params=params)
                    assert response.status_code == 401, (route, params)
                    assert "items" not in response.text

    def test_the_declaration_is_what_the_overview_sends(self) -> None:
        assert ANONYMOUS_ALLOWLIST[("GET", "/api/v1/changes")] == {"from", "to", "limit"}
        assert ANONYMOUS_ALLOWLIST[("GET", "/api/v1/changes/summary")] == {"from", "to"}
        for key in (
            ("GET", "/auth/me"),
            ("GET", "/api/v1/collection/status"),
            ("GET", "/api/v1/risks/summary"),
            ("GET", "/api/v1/risks/rules"),
        ):
            assert ANONYMOUS_ALLOWLIST[key] == frozenset()

    @pytest.mark.parametrize(
        ("path", "query"),
        [
            ("/api/v1/changes", {**WINDOW, "cursor": "abc"}),
            ("/api/v1/changes", {**WINDOW, "principal": "S-1-5-21-1-2-3-1000"}),
            ("/api/v1/changes", {**WINDOW, "group": "g"}),
            ("/api/v1/changes", {**WINDOW, "server": "s"}),
            ("/api/v1/changes", {**WINDOW, "min_severity": "info"}),
            ("/api/v1/changes", {**WINDOW, "unheard_of": "1"}),
            ("/api/v1/changes", {**WINDOW, "q": "x"}),
            ("/api/v1/changes", {**WINDOW, "sort": "-at"}),
            ("/api/v1/changes/summary", {**WINDOW, "limit": "5"}),
            ("/api/v1/changes/summary", {**WINDOW, "share": "x"}),
            ("/auth/me", {"limit": "5"}),
            ("/auth/me", {"x": "1"}),
            ("/api/v1/risks/summary", {"x": "1"}),
            ("/api/v1/risks/rules", {"x": "1"}),
            ("/api/v1/collection/status", {"x": "1"}),
        ],
    )
    async def test_an_undeclared_parameter_is_refused_for_anonymous_callers(
        self, tmp_path: Path, path: str, query: dict[str, str]
    ) -> None:
        async with serving(demo_settings(tmp_path)) as client:
            response = await client.get(path, params=query)
        assert response.status_code == 422
        assert "not available anonymously" in json.dumps(response.json())

    async def test_the_declared_parameters_still_pass_the_gate(self, tmp_path: Path) -> None:
        # The gate lets these through to the route; the route then needs a database, which this
        # harness refuses by raising: reaching it is the proof the gate admitted the request.
        async with serving(demo_settings(tmp_path)) as client:
            for path, query in (
                ("/api/v1/changes", {**WINDOW, "limit": "6"}),
                ("/api/v1/changes/summary", WINDOW),
            ):
                with pytest.raises(AssertionError):  # ExplodingDatabase: a session was opened
                    await client.get(path, params=query)

    async def test_an_authenticated_caller_keeps_every_parameter(self, tmp_path: Path) -> None:
        from tests.support.auth import development_token

        settings = demo_settings(tmp_path)
        token = development_token(settings, "viewer")
        async with serving(settings) as client:
            with pytest.raises(AssertionError):  # past the gate, into the route's session
                await client.get(
                    "/api/v1/changes",
                    params={**WINDOW, "cursor": "abc", "principal": "p"},
                    headers={"Authorization": f"Bearer {token}"},
                )


class TestF4EveryAnonymousResponseIsUncacheable:
    """R8: no-store and Vary on the 200, the gate's own 422 and 429, and a raw Response."""

    @staticmethod
    def assert_uncacheable(response: Any) -> None:
        assert response.headers["cache-control"] == "no-store"
        assert "authorization" in response.headers["vary"].lower()

    async def test_the_gates_own_422_is_uncacheable(self, tmp_path: Path) -> None:
        async with serving(demo_settings(tmp_path)) as client:
            for path, query in (
                ("/api/v1/changes", {**WINDOW, "limit": "51"}),
                ("/api/v1/changes", {**WINDOW, "cursor": "x"}),
                ("/auth/me", {"x": "1"}),
            ):
                response = await client.get(path, params=query)
                assert response.status_code == 422
                self.assert_uncacheable(response)

    async def test_the_gates_own_429_is_uncacheable(self, tmp_path: Path) -> None:
        settings = demo_settings(tmp_path, anonymous_demo_global_rate_per_minute=2)
        async with serving(settings, clock=Clock()) as client:
            for _ in range(2):
                self.assert_uncacheable(await client.get("/api/v1/risks/rules"))
            response = await client.get("/api/v1/risks/rules")
        assert response.status_code == 429
        self.assert_uncacheable(response)

    async def test_a_handler_that_returns_a_response_is_still_uncacheable(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        patched = dict(ANONYMOUS_ALLOWLIST)
        patched[("GET", "/zz-raw")] = frozenset()
        monkeypatch.setattr(anonymous_module, "ANONYMOUS_ALLOWLIST", patched)
        app = create_app(demo_settings(tmp_path))

        @app.get("/zz-raw", response_class=PlainTextResponse)
        async def raw(principal: CurrentPrincipal) -> Response:
            return PlainTextResponse("raw", headers={"Vary": "Accept-Encoding"})

        async with app.router.lifespan_context(app):
            app.state.database = ExplodingDatabase()
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                response = await client.get("/zz-raw")
        assert response.status_code == 200 and response.text == "raw"
        self.assert_uncacheable(response)
        assert "accept-encoding" in response.headers["vary"].lower()  # merged, not replaced

    async def test_a_bearer_response_and_a_plain_401_are_unchanged(self, tmp_path: Path) -> None:
        from tests.support.auth import development_token

        settings = demo_settings(tmp_path)
        token = development_token(settings, "viewer")
        async with serving(settings) as client:
            ok = await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
            refused = await client.get("/api/v1/remediation/candidates")
        assert ok.status_code == 200 and "cache-control" not in ok.headers
        assert refused.status_code == 401 and "cache-control" not in refused.headers


class TestF5TheProbeHasItsOwnBudget:
    """R9: page views of /login (the signed-out /auth/me probe) cannot drain data reads."""

    async def test_probe_traffic_leaves_the_data_budget_untouched(self, tmp_path: Path) -> None:
        settings = demo_settings(
            tmp_path,
            anonymous_demo_global_rate_per_minute=5,
            anonymous_demo_probe_rate_per_minute=3,
        )
        async with serving(settings, clock=Clock()) as client:
            probes = [(await client.get("/auth/me")).status_code for _ in range(10)]
            reads = [(await client.get("/api/v1/risks/rules")).status_code for _ in range(5)]
            more = await client.get("/api/v1/risks/rules")
        assert probes == [200] * 3 + [429] * 7
        assert reads == [200] * 5
        assert more.status_code == 429

    async def test_data_traffic_leaves_the_probe_budget_untouched(self, tmp_path: Path) -> None:
        settings = demo_settings(
            tmp_path,
            anonymous_demo_global_rate_per_minute=5,
            anonymous_demo_probe_rate_per_minute=3,
        )
        async with serving(settings, clock=Clock()) as client:
            for _ in range(8):
                await client.get("/api/v1/risks/rules")
            probes = [(await client.get("/auth/me")).status_code for _ in range(4)]
        assert probes == [200] * 3 + [429]

    def test_the_probe_budget_is_small_by_default(self, tmp_path: Path) -> None:
        settings = demo_settings(tmp_path)
        assert settings.anonymous_demo_probe_rate_per_minute <= 120
        assert (
            settings.anonymous_demo_probe_rate_per_minute
            < settings.anonymous_demo_global_rate_per_minute
        )
