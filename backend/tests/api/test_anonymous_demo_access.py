"""D-ADG-10B anonymous read-only demo access, through the real dependency chain.

The database is a stub that raises if a session is opened, so every assertion that a request
was refused is also an assertion that it was refused *before* it cost a connection. The
PostgreSQL-backed proof (the overview actually populated, no row written) is in
``tests/db/test_anonymous_demo_access_db.py``.

The route-table audit is the point of this module: it does not list the routes somebody
thought of, it calls every route the application serves, anonymously, with the feature on and
with it off, and requires the answers to be identical for everything outside the allowlist.
"""

from __future__ import annotations

import datetime as dt
import json
import re
import types
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from fastapi.routing import APIRoute, iter_route_contexts
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

import app.main as main_module
from app.api import DEMO_PUBLIC_PATHS, PUBLIC_PATHS
from app.auth.anonymous import (
    ANONYMOUS_ALLOWLIST,
    ANONYMOUS_CAPABILITIES,
    AnonymousGate,
)
from app.auth.roles import Capability, Role, capabilities_for
from app.auth.tokens import issue_development_token
from app.config import Settings, build_settings
from app.demo_mode.marker import DemoTargetRefused
from app.main import create_app
from app.runtime_mode import RuntimeMode
from tests.api.test_authorization import PATH_PARAMETERS, ExplodingDatabase
from tests.support.auth import development_token

SECRET = "a-fixed-secret-for-these-tests-only"
EDGE_SECRET = "e" * 40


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
        "dev_auth_secret": SECRET,
        "anonymous_demo_access": True,
    }
    values.update(overrides)
    return build_settings(**values)


@pytest.fixture
def verified_startup(monkeypatch: pytest.MonkeyPatch) -> None:
    """Replace the three startup steps that need a database; the lifespan itself is real."""

    async def verify(settings: Settings, database: Any) -> Any:
        return types.SimpleNamespace(key="genesee-press", company_name="Genesee Press")

    async def no_revocations(database: Any, revocations: Any) -> None:
        return None

    monkeypatch.setattr(main_module, "verify_demo_startup", verify)
    monkeypatch.setattr(main_module, "require_release_build", lambda record: None)
    monkeypatch.setattr(main_module, "load_revocations", no_revocations)


@asynccontextmanager
async def serving(settings: Settings, *, start: bool = True) -> AsyncIterator[AsyncClient]:
    """A client on an app whose lifespan has run (``start``) and whose database explodes."""
    app = create_app(settings)
    if start:
        async with app.router.lifespan_context(app):
            app.state.database = ExplodingDatabase()
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                client.app = app  # type: ignore[attr-defined]
                yield client
    else:
        app.state.database = ExplodingDatabase()
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            client.app = app  # type: ignore[attr-defined]
            yield client


@pytest.fixture
async def anon(tmp_path: Path, verified_startup: None) -> AsyncIterator[AsyncClient]:
    async with serving(demo_settings(tmp_path)) as client:
        yield client


def app_of(client: AsyncClient) -> Any:
    return client.app  # type: ignore[attr-defined]


def bearer(settings: Settings, username: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {development_token(settings, username)}"}


def stable(response: Any) -> tuple[int, Any, str | None]:
    """What a client can see of a refusal, minus the per-request id."""
    body = response.json() if response.content else None
    if isinstance(body, dict) and isinstance(body.get("error"), dict):
        body = {**body, "error": {k: v for k, v in body["error"].items() if k != "request_id"}}
    return response.status_code, body, response.headers.get("www-authenticate")


class TestActivation:
    """R1, R6, R10: only the authorized synthetic demo runtime, and fail closed elsewhere."""

    def test_the_setting_defaults_off_and_builds_no_gate(self, tmp_path: Path) -> None:
        settings = demo_settings(tmp_path, anonymous_demo_access=False)
        assert settings.anonymous_demo_access is False
        assert create_app(settings).state.anonymous_gate is None

    def test_production_refuses_to_start_with_it_on(self) -> None:
        with pytest.raises(ValidationError, match="ADG_ANONYMOUS_DEMO_ACCESS"):
            build_settings(environment="test", log_format="text", anonymous_demo_access=True)

    def test_a_checkout_demo_without_a_release_record_refuses_to_start(
        self, tmp_path: Path
    ) -> None:
        with pytest.raises(ValidationError, match="ADG_ANONYMOUS_DEMO_ACCESS"):
            demo_settings(tmp_path, demo_release_record="")

    def test_a_non_boolean_value_is_a_startup_error_not_true(self, tmp_path: Path) -> None:
        with pytest.raises(ValidationError):
            demo_settings(tmp_path, anonymous_demo_access="perhaps")

    async def test_it_is_inactive_until_startup_verification_has_run(self, tmp_path: Path) -> None:
        async with serving(demo_settings(tmp_path), start=False) as client:
            assert (await client.get("/auth/me")).status_code == 401
            assert (await client.get("/api/v1/risks/rules")).status_code == 401

    async def test_a_failed_verification_stops_the_process(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def refuse(settings: Settings, database: Any) -> Any:
            raise DemoTargetRefused("not a demo database")

        monkeypatch.setattr(main_module, "verify_demo_startup", refuse)
        monkeypatch.setattr(main_module, "require_release_build", lambda record: None)
        app = create_app(demo_settings(tmp_path))
        with pytest.raises(DemoTargetRefused):
            async with app.router.lifespan_context(app):
                pytest.fail("the application must not serve")  # pragma: no cover
        assert app.state.anonymous_demo_verified is False

    async def test_it_is_active_after_verification(self, anon: AsyncClient) -> None:
        response = await anon.get("/auth/me")
        assert response.status_code == 200
        assert response.json()["subject"] == "anonymous"

    @pytest.mark.parametrize(
        "mutate",
        [
            lambda settings: object.__setattr__(settings, "runtime_mode", RuntimeMode.PRODUCTION),
            lambda settings: object.__setattr__(settings, "anonymous_demo_access", False),
            lambda settings: object.__setattr__(settings, "demo_release_record", ""),
        ],
        ids=["runtime-no-longer-demo", "setting-turned-off", "release-record-gone"],
    )
    async def test_contradictory_state_at_run_time_answers_as_off(
        self, anon: AsyncClient, mutate: Callable[[Settings], None]
    ) -> None:
        assert (await anon.get("/auth/me")).status_code == 200
        mutate(app_of(anon).state.settings)
        assert (await anon.get("/auth/me")).status_code == 401

    async def test_a_missing_gate_is_the_ordinary_401(self, anon: AsyncClient) -> None:
        app_of(anon).state.anonymous_gate = None
        assert (await anon.get("/auth/me")).status_code == 401

    async def test_production_never_serves_anonymous(self) -> None:
        settings = build_settings(
            environment="development", log_format="text", dev_auth_secret=SECRET
        )
        async with serving(settings, start=False) as client:
            for method, template in sorted(ANONYMOUS_ALLOWLIST):
                response = await client.request(method, template, params={"limit": "5"})
                assert response.status_code == 401, template


class TestAllowlist:
    """R4, R5: an explicit allowlist, and everything else exactly as unauthenticated today."""

    def test_every_allowlisted_operation_is_a_real_route(self, tmp_path: Path) -> None:
        app = create_app(demo_settings(tmp_path))
        served = {(method, path) for route, path in served_routes(app) for method in route.methods}
        assert served >= set(ANONYMOUS_ALLOWLIST)

    def test_allowlisted_routes_need_only_anonymous_capabilities(self, tmp_path: Path) -> None:
        app = create_app(demo_settings(tmp_path))
        checked = 0
        for route, path in served_routes(app):
            if not any((method, path) in ANONYMOUS_ALLOWLIST for method in route.methods):
                continue
            needed = required_capabilities(route)
            assert needed <= ANONYMOUS_CAPABILITIES, (path, needed)
            if path != "/auth/me":
                assert needed, f"{path} declares no capability"
            checked += 1
        assert checked == len(ANONYMOUS_ALLOWLIST)

    async def test_every_other_route_is_refused_like_unauthenticated(
        self, tmp_path: Path, verified_startup: None
    ) -> None:
        """The whole served table, feature on versus off. Identical outside the allowlist."""
        public = PUBLIC_PATHS | DEMO_PUBLIC_PATHS
        async with (
            serving(demo_settings(tmp_path)) as on,
            serving(demo_settings(tmp_path, anonymous_demo_access=False)) as off,
        ):
            compared = 0
            for method, template, concrete in every_operation(app_of(on)):
                if template in public or (method, template) in ANONYMOUS_ALLOWLIST:
                    continue
                with_feature = await on.request(method, concrete, params={"q": "finance"})
                without = await off.request(method, concrete, params={"q": "finance"})
                assert stable(with_feature) == stable(without), f"{method} {template}"
                assert with_feature.status_code in {401, 403, 405}, f"{method} {template}"
                compared += 1
        assert compared > 100

    async def test_privileged_functionality_is_never_anonymous(self, anon: AsyncClient) -> None:
        """Planner, administrator, reviewer and approval routes, selected by what they require."""
        privileged = {
            Capability.GOVERNANCE_REVIEW,
            Capability.GOVERNANCE_MANAGE,
            Capability.REMEDIATION_PLAN,
            Capability.REMEDIATION_APPROVE,
            Capability.REMEDIATION_EXPORT,
            Capability.SIMULATIONS_RUN,
            Capability.ALERTS_MANAGE,
            Capability.COLLECTORS_INGEST,
        }
        seen: set[Capability] = set()
        for route, template in served_routes(app_of(anon)):
            hit = required_capabilities(route) & privileged
            if not hit:
                continue
            seen |= hit
            for method in sorted(route.methods):
                concrete = fill(template)
                response = await anon.request(method, concrete)
                assert response.status_code in {401, 403}, f"{method} {template}"
                assert response.status_code != 200
        assert seen == privileged, "a privileged capability has no route in this audit"

    @pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
    async def test_write_methods_are_refused_on_every_allowlisted_path(
        self, anon: AsyncClient, method: str
    ) -> None:
        for _, template in sorted(ANONYMOUS_ALLOWLIST):
            response = await anon.request(method, template, json={})
            assert response.status_code in {401, 403, 405}, (method, template)
            assert response.headers.get("set-cookie") is None

    async def test_a_listed_path_in_another_spelling_is_not_a_listed_route(
        self, anon: AsyncClient
    ) -> None:
        for path in ("/api/v1/changes/", "/API/V1/CHANGES", "/api/v1/changes/%2e%2e/principals"):
            response = await anon.get(path, params={"limit": "5"})
            assert response.status_code in {307, 401, 404}, path
            assert response.status_code != 200

    async def test_an_unlisted_viewer_read_is_still_401(self, anon: AsyncClient) -> None:
        for path in (
            "/api/v1/principals",
            "/api/v1/servers",
            "/api/v1/search",
            "/api/v1/risks/findings",
            "/api/v1/risks/evaluations",
            "/api/v1/collection/operations",
            "/api/v1/collection/coverage",
            "/api/v1/changes/timeline",
            "/api/v1/changes/compare",
            "/api/v1/scan-runs",
            "/api/v1/demo/capabilities",
        ):
            response = await anon.get(path)
            assert response.status_code == 401, path


class TestPrincipal:
    """R2, R7: the anonymous view is fixed and minimal."""

    async def test_me_view_is_fixed_and_minimal(self, anon: AsyncClient) -> None:
        body = (await anon.get("/auth/me")).json()
        assert body == {
            "subject": "anonymous",
            "display_name": "Anonymous visitor",
            "email": None,
            "source": "anonymous",
            "development": False,
            "roles": [],
            "capabilities": sorted(c.value for c in ANONYMOUS_CAPABILITIES),
            "inactive_roles": [],
            "unrecognized_roles": [],
            "expires_at": None,
        }

    async def test_an_allowlisted_data_route_matches_by_its_full_template(
        self, anon: AsyncClient
    ) -> None:
        # /risks/rules needs no database, so this proves the matched route's template (not
        # the raw URL) is what the allowlist sees on a nested router.
        response = await anon.get("/api/v1/risks/rules")
        assert response.status_code == 200
        assert response.json()["rules"]

    async def test_anonymous_answers_are_not_cacheable_and_a_bearer_answer_is_unchanged(
        self, anon: AsyncClient
    ) -> None:
        anonymous = await anon.get("/auth/me")
        assert anonymous.headers["cache-control"] == "no-store"
        assert "Authorization" in anonymous.headers["vary"]
        settings = app_of(anon).state.settings
        signed_in = await anon.get("/auth/me", headers=bearer(settings, "viewer"))
        assert "cache-control" not in signed_in.headers

    async def test_the_response_carries_no_configuration(self, anon: AsyncClient) -> None:
        response = await anon.get("/auth/me")
        text = response.text + str(dict(response.headers))
        for secret in (SECRET, "adg_demo", "demo-release.json", "adg_session", "pw@"):
            assert secret not in text


class TestCredentials:
    """R3, R8: a bad credential is never anonymous, and anonymous creates no session."""

    async def test_a_valid_token_keeps_its_own_identity(self, anon: AsyncClient) -> None:
        settings = app_of(anon).state.settings
        body = (await anon.get("/auth/me", headers=bearer(settings, "viewer"))).json()
        assert body["subject"] == "dev:viewer"
        assert body["source"] == "development"
        planner = (await anon.get("/auth/me", headers=bearer(settings, "planner"))).json()
        assert "remediation_planner" in planner["roles"]

    async def test_a_forged_token_is_401_not_anonymous(
        self, anon: AsyncClient, tmp_path: Path
    ) -> None:
        other = demo_settings(tmp_path, dev_auth_secret="a-different-secret-entirely-0123456789")
        response = await anon.get("/auth/me", headers=bearer(other, "viewer"))
        assert response.status_code == 401

    async def test_an_expired_token_is_401_not_anonymous(self, anon: AsyncClient) -> None:
        settings = app_of(anon).state.settings
        token, _ = issue_development_token(
            secret=settings.resolved_dev_auth_secret,
            subject="dev:viewer",
            roles=["viewer"],
            display_name="Viewer",
            email=None,
            lifetime=dt.timedelta(seconds=-120),
        )
        response = await anon.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert response.status_code == 401

    @pytest.mark.parametrize(
        "header",
        ["Bearer ", "Bearer", "", "Basic Zm9vOmJhcg==", "Bearer not.a.jwt", "bearer  "],
    )
    async def test_an_empty_or_malformed_credential_is_401_not_anonymous(
        self, anon: AsyncClient, header: str
    ) -> None:
        for path in ("/auth/me", "/api/v1/risks/rules"):
            response = await anon.get(path, headers={"Authorization": header})
            assert response.status_code == 401, (path, header)
            assert response.headers["www-authenticate"] == "Bearer"

    async def test_a_collector_key_does_not_make_a_request_anonymous(
        self, anon: AsyncClient
    ) -> None:
        response = await anon.get("/auth/me", headers={"X-ADG-Collector-Key": "k" * 40})
        assert response.status_code == 401

    async def test_claims_in_the_request_cannot_raise_the_principal(
        self, anon: AsyncClient
    ) -> None:
        hints = {
            "X-ADG-Roles": "admin",
            "X-Roles": "admin",
            "X-Forwarded-User": "dev:admin",
            "X-ADG-Runtime-Mode": "production",
            "Cookie": "adg_session=eyJhY2Nlc3NUb2tlbiI6ImFkbWluIn0",
        }
        baseline = (await anon.get("/auth/me")).json()
        hinted = (await anon.get("/auth/me", headers=hints)).json()
        assert hinted == baseline
        assert hinted["roles"] == []
        # Role claims in the query string are not an anonymous parameter at all (R1 remediation F3).
        claimed = await anon.get("/auth/me", params={"role": "admin", "roles": "admin"})
        assert claimed.status_code == 422

    async def test_no_set_cookie_on_any_anonymous_response(self, anon: AsyncClient) -> None:
        # 200s (no database needed), 401s, 422s (limits) and a 429, all without a cookie.
        calls: list[tuple[str, str, dict[str, str]]] = [
            ("GET", "/auth/me", {}),
            ("GET", "/api/v1/risks/rules", {}),
            ("POST", "/auth/dev/login", {}),
            ("GET", "/api/v1/principals", {}),
        ] + [("GET", path, {"limit": "500"}) for _, path in sorted(ANONYMOUS_ALLOWLIST)]
        statuses: set[int] = set()
        for method, template, params in calls:
            response = await anon.request(method, template, params=params)
            statuses.add(response.status_code)
            assert "set-cookie" not in response.headers, (method, template)
        assert {200, 401, 422} <= statuses

    async def test_anonymous_cannot_obtain_a_token(self, anon: AsyncClient) -> None:
        # The login is a POST with a body; an anonymous GET of it is not even a route.
        assert (await anon.get("/auth/dev/login")).status_code == 405
        bad = await anon.post("/auth/dev/login", json={"username": "admin"})
        assert bad.status_code == 404  # not in the demo account list, as today


class TestRuntime:
    """R6: nothing a request carries changes which world the deployment is connected to."""

    async def test_no_request_input_changes_the_runtime(self, anon: AsyncClient) -> None:
        before = await anon.get("/auth/me")
        after = await anon.get(
            "/auth/me",
            headers={"X-ADG-Runtime-Mode": "production", "X-ADG-Environment": "production"},
        )
        assert stable(after) == stable(before)
        # A runtime hint in the query string is refused as an undeclared parameter (F3).
        refused = await anon.get("/auth/me", params={"runtime_mode": "production", "demo": "false"})
        assert refused.status_code == 422
        settings = app_of(anon).state.settings
        assert settings.runtime_mode is RuntimeMode.DEMO
        assert (await anon.get("/runtime")).json()["synthetic"] is True

    async def test_the_demo_has_no_collector_credentials_to_borrow(self, tmp_path: Path) -> None:
        with pytest.raises(ValidationError, match="ADG_COLLECTOR_API_KEYS"):
            demo_settings(tmp_path, collector_api_keys="k1:" + "s" * 40)


class TestLimits:
    """R9: anonymous callers are bounded, and the bounds run before any database session."""

    async def test_an_over_cap_page_is_refused_before_the_database(self, anon: AsyncClient) -> None:
        response = await anon.get("/api/v1/changes", params={"limit": "51"})
        assert response.status_code == 422
        assert "at most 50" in response.json()["detail"]

    @pytest.mark.parametrize(
        "params",
        [
            [("limit", "1"), ("limit", "2")],
            [("limit", "abc")],
            [("limit", "0")],
            [("q", "x" * 1100)],
        ],
    )
    async def test_a_malformed_page_request_is_refused(
        self, anon: AsyncClient, params: list[tuple[str, str | int | float | bool | None]]
    ) -> None:
        response = await anon.get("/api/v1/changes", params=params)
        assert response.status_code == 422

    async def test_the_global_rate_limit_answers_429_and_refills(
        self, tmp_path: Path, verified_startup: None
    ) -> None:
        settings = demo_settings(tmp_path, anonymous_demo_global_rate_per_minute=3)
        async with serving(settings) as client:
            now = [100.0]
            app_of(client).state.anonymous_gate = AnonymousGate(settings, clock=lambda: now[0])
            statuses = [(await client.get("/api/v1/risks/rules")).status_code for _ in range(4)]
            assert statuses == [200, 200, 200, 429]
            limited = await client.get("/api/v1/risks/rules")
            assert limited.status_code == 429
            assert int(limited.headers["retry-after"]) >= 1
            assert "set-cookie" not in limited.headers
            now[0] += 60
            assert (await client.get("/api/v1/risks/rules")).status_code == 200

    async def test_anonymous_exhaustion_does_not_touch_authenticated_users(
        self, tmp_path: Path, verified_startup: None
    ) -> None:
        settings = demo_settings(tmp_path, anonymous_demo_global_rate_per_minute=1)
        async with serving(settings) as client:
            now = [100.0]
            app_of(client).state.anonymous_gate = AnonymousGate(settings, clock=lambda: now[0])
            assert (await client.get("/api/v1/risks/rules")).status_code == 200
            assert (await client.get("/api/v1/risks/rules")).status_code == 429
            for _ in range(5):
                response = await client.get("/auth/me", headers=bearer(settings, "viewer"))
                assert response.status_code == 200
                assert response.json()["subject"] == "dev:viewer"

    async def test_a_proven_edge_identity_gets_its_own_bucket(
        self, tmp_path: Path, verified_startup: None
    ) -> None:
        settings = demo_settings(
            tmp_path,
            anonymous_demo_client_rate_per_minute=2,
            client_ip_trust=True,
            client_ip_edge_secret=EDGE_SECRET,
        )
        async with serving(settings) as client:
            now = [100.0]
            app_of(client).state.anonymous_gate = AnonymousGate(settings, clock=lambda: now[0])

            def edge(address: str) -> dict[str, str]:
                return {"X-ADG-Edge-Secret": EDGE_SECRET, "X-ADG-Client-IP": address}

            first = [(await client.get("/auth/me", headers=edge("203.0.113.7"))).status_code]
            first += [(await client.get("/auth/me", headers=edge("203.0.113.7"))).status_code]
            first += [(await client.get("/auth/me", headers=edge("203.0.113.7"))).status_code]
            assert first == [200, 200, 429]
            assert (await client.get("/auth/me", headers=edge("198.51.100.9"))).status_code == 200

    async def test_a_claimed_client_identity_without_the_edge_secret_counts_for_nothing(
        self, tmp_path: Path, verified_startup: None
    ) -> None:
        settings = demo_settings(
            tmp_path,
            anonymous_demo_client_rate_per_minute=1,
            client_ip_trust=True,
            client_ip_edge_secret=EDGE_SECRET,
        )
        async with serving(settings) as client:
            # Rotating a self-declared address buys no fresh per-client bucket and no
            # exemption: the requests are simply not identified, so only the global bucket
            # (large here) applies, and it is shared by every such caller.
            for index in range(5):
                response = await client.get(
                    "/auth/me",
                    headers={"X-ADG-Client-IP": f"203.0.113.{index}", "X-Forwarded-For": "1.2.3.4"},
                )
                assert response.status_code == 200
            wrong = await client.get(
                "/auth/me",
                headers={"X-ADG-Edge-Secret": "x" * 40, "X-ADG-Client-IP": "203.0.113.50"},
            )
            assert wrong.status_code == 200


class TestEnterpriseAuthUnchanged:
    """R11, R12: normal authentication and authorization, and the demo accounts, as before."""

    async def test_demo_accounts_keep_exactly_their_access(self, anon: AsyncClient) -> None:
        settings = app_of(anon).state.settings
        viewer = (await anon.get("/auth/me", headers=bearer(settings, "viewer"))).json()
        assert set(viewer["capabilities"]) == {
            c.value for c in capabilities_for(frozenset({Role.VIEWER}))
        }
        planner = (await anon.get("/auth/me", headers=bearer(settings, "planner"))).json()
        assert set(planner["capabilities"]) == {
            c.value for c in capabilities_for(frozenset({Role.REMEDIATION_PLANNER}))
        }
        assert set(capabilities_for(frozenset({Role.VIEWER}))) > ANONYMOUS_CAPABILITIES

    async def test_authorization_by_capability_is_unchanged_for_a_bearer(
        self, anon: AsyncClient
    ) -> None:
        settings = app_of(anon).state.settings
        # A viewer still lacks simulations:read (403, not 401 and not 200).
        refused = await anon.get("/api/v1/simulations", headers=bearer(settings, "viewer"))
        assert refused.status_code == 403
        # And an invalid token on a route anonymous may reach is still a 401.
        assert (
            await anon.get("/api/v1/risks/rules", headers={"Authorization": "Bearer nonsense"})
        ).status_code == 401

    async def test_the_sign_in_path_is_unchanged(self, anon: AsyncClient) -> None:
        login = await anon.post("/auth/dev/login", json={"username": "viewer"})
        assert login.status_code == 200
        token = login.json()["access_token"]
        me = await anon.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert me.json()["subject"] == "dev:viewer"
        assert (await anon.post("/auth/dev/login", json={"username": "admin"})).status_code == 404

    async def test_the_feature_off_app_behaves_as_before(self, tmp_path: Path) -> None:
        async with serving(
            demo_settings(tmp_path, anonymous_demo_access=False), start=False
        ) as client:
            assert (await client.get("/auth/me")).status_code == 401
            assert (await client.get("/api/v1/risks/rules")).status_code == 401


def fill(template: str) -> str:
    """A concrete path: the known parameter values, and a plain value for any other."""
    for name, value in PATH_PARAMETERS.items():
        template = template.replace("{" + name + "}", value)
    return re.sub(r"\{[a-z_]+\}", "x", template)


def every_operation(app: Any) -> Iterator[tuple[str, str, str]]:
    """(method, template, concrete path) for every operation the app serves, demo routes too."""
    for route, template in served_routes(app):
        for method in sorted(route.methods):
            yield method, template, fill(template)


def served_routes(app: Any) -> Iterator[tuple[Any, str]]:
    """Every route the app serves, with its full path. FastAPI 0.165 keeps included routers
    lazy: the context's own ``dependant`` is the one that carries the include-time
    dependencies (the ``requires(...)`` of ``app/api/__init__.py``)."""
    for context in iter_route_contexts(list(app.routes)):
        if isinstance(context.original_route, APIRoute) and context.path_format:
            yield context, context.path_format


def required_capabilities(route: Any) -> set[Capability]:
    """The capabilities a route's dependency chain demands, read from the dependency names."""
    found: set[Capability] = set()
    pending = [route.dependant]
    while pending:
        current = pending.pop()
        call = current.call
        name = getattr(call, "__name__", "")
        if name.startswith("requires_"):
            found.add(Capability[name.removeprefix("requires_").upper()])
        pending.extend(current.dependencies)
    return found


def test_the_capability_reader_finds_capabilities(tmp_path: Path) -> None:
    app = create_app(demo_settings(tmp_path))
    route = next(r for r, path in served_routes(app) if path == "/api/v1/risks/summary")
    assert required_capabilities(route) == {Capability.RISKS_READ}
