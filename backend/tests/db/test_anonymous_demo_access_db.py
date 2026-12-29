"""D-ADG-10B against PostgreSQL: anonymous visitors of a reset, marked demo release.

The hermetic proof (``tests/api/test_anonymous_demo_access.py``) shows the decision through the
real dependency chain with a database that explodes if touched. This shows what that cannot:
the Overview's reads actually answer, populated, from the synthetic dataset; they answer
exactly what a signed-in viewer is answered; anonymous traffic (including every refusal)
changes no row in any table, the revocation table included; and a database whose marker no
longer says demo stops the process before the first request.

Its own database, ``<dev database>_anon_demo_test_<run id>``, reset once with the canonical
dataset as an operator resets a demo. Marked ``smoke`` by this package's conftest. The
application's lifespan runs for real: ``require_release_build`` is the only step replaced
(it compares the build's commit with the release record, which a test checkout cannot match).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
import sqlalchemy as sa
from httpx import ASGITransport, AsyncClient

import app.main as main_module
from app.auth.anonymous import ANONYMOUS_ALLOWLIST, MARKER_RECHECK_SECONDS, AnonymousGate
from app.config import Settings, build_settings
from app.demo_mode.datasets import CANONICAL_DATASET
from app.demo_mode.lifecycle import reset_demo, verify_demo_startup
from app.demo_mode.marker import DemoTargetRefused
from app.main import create_app
from app.models.schema import deployment_marker, metadata
from tests.db.conftest import BASE_DATABASE_URL, _render
from tests.support.auth import development_token
from tests.support.databases import create_database, drop_database, run_database_url

DEMO_URL = _render(run_database_url(BASE_DATABASE_URL, "anon_demo_test"))
SECRET = "a-fixed-secret-for-the-anonymous-db-tests"
# The demo's clock is 2026-10-01; an estate-wide window is limited to 400 days by the API itself.
WINDOW = {"from": "2026-09-01T00:00:00Z", "to": "2026-10-08T00:00:00Z"}

#: What the Overview asks for, as the frontend asks for it.
OVERVIEW_READS: list[tuple[str, dict[str, str]]] = [
    ("/auth/me", {}),
    ("/api/v1/collection/status", {}),
    ("/api/v1/risks/summary", {}),
    ("/api/v1/risks/rules", {}),
    ("/api/v1/changes/summary", dict(WINDOW)),
    ("/api/v1/changes", {**WINDOW, "limit": "6"}),
]


@pytest.fixture(scope="module")
def reset_url() -> Iterator[str]:
    create_database(sa.engine.make_url(DEMO_URL), replace=True)
    try:
        settings = build_settings(
            environment="test",
            log_format="text",
            log_level="WARNING",
            runtime_mode="demo",
            database_url=DEMO_URL,
        )
        asyncio.run(reset_demo(settings, migrate=True))
        yield DEMO_URL
    finally:
        drop_database(sa.engine.make_url(DEMO_URL))


def release_settings(reset_url: str, tmp_path: Path, **overrides: Any) -> Settings:
    record = tmp_path / "demo-release.json"
    record.write_text(json.dumps({"release_id": "adg-demo-test"}), encoding="utf-8")
    values: dict[str, Any] = {
        "environment": "test",
        "log_format": "text",
        "log_level": "WARNING",
        "runtime_mode": "demo",
        "database_url": reset_url,
        "demo_release_record": str(record),
        "dev_auth_users": "viewer:viewer,planner:remediation_planner",
        "dev_auth_secret": SECRET,
        "anonymous_demo_access": True,
    }
    values.update(overrides)
    return build_settings(**values)


@pytest.fixture(autouse=True)
def release_build_matches(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(main_module, "require_release_build", lambda record: None)


@asynccontextmanager
async def serving(settings: Settings) -> AsyncIterator[AsyncClient]:
    """The real application with its real lifespan (demo verification included)."""
    app = create_app(settings)
    async with (
        app.router.lifespan_context(app),
        AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client,
    ):
        client.app = app  # type: ignore[attr-defined]
        yield client


@pytest.fixture
async def anon(reset_url: str, tmp_path: Path) -> AsyncIterator[AsyncClient]:
    async with serving(release_settings(reset_url, tmp_path)) as client:
        yield client


def token(settings: Settings, username: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {development_token(settings, username)}"}


def digest(url: str) -> str:
    """Every row of every table, the revocations included, in primary-key order."""
    hasher = hashlib.sha256()
    engine = sa.create_engine(url)
    try:
        with engine.connect() as connection:
            for table in metadata.sorted_tables:
                hasher.update(table.name.encode())
                columns = sorted(table.c, key=lambda column: column.name)
                order = list(table.primary_key.columns) or columns
                for row in connection.execute(sa.select(*columns).order_by(*order)).all():
                    hasher.update(repr(row).encode())
    finally:
        engine.dispose()
    return hasher.hexdigest()


def normalized(body: Any) -> Any:
    """A body without per-request or per-moment fields."""
    text = json.dumps(body, sort_keys=True)
    return json.loads(re.sub(r'"(request_id|generated_at|as_of)": "[^"]*"', '"\\1": ""', text))


class TestPopulatedOverview:
    async def test_overview_reads_work_anonymously(self, anon: AsyncClient) -> None:
        bodies: dict[str, Any] = {}
        for path, params in OVERVIEW_READS:
            response = await anon.get(path, params=params)
            assert response.status_code == 200, (path, response.text)
            assert "set-cookie" not in response.headers
            bodies[path] = response.json()
        assert bodies["/auth/me"]["subject"] == "anonymous"
        assert bodies["/api/v1/collection/status"]["health"]
        assert bodies["/api/v1/risks/summary"]["total"] > 0, "the demo is populated"
        assert bodies["/api/v1/risks/rules"]["rules"]
        assert bodies["/api/v1/changes/summary"]
        assert len(bodies["/api/v1/changes"]["changes"]) <= 6

    async def test_every_allowlisted_operation_was_exercised(self) -> None:
        assert {("GET", path) for path, _ in OVERVIEW_READS} == set(ANONYMOUS_ALLOWLIST)

    async def test_anonymous_answers_are_the_viewers_answers(
        self, anon: AsyncClient, reset_url: str, tmp_path: Path
    ) -> None:
        settings = release_settings(reset_url, tmp_path)
        for path, params in OVERVIEW_READS[1:]:
            as_anonymous = await anon.get(path, params=params)
            as_viewer = await anon.get(path, params=params, headers=token(settings, "viewer"))
            assert as_viewer.status_code == 200, path
            anonymous_body, viewer_body = as_anonymous.json(), as_viewer.json()
            if path == "/api/v1/changes":
                # The v2 cursor's context digest binds the caller's subject and capability set
                # (PLAN section 1), so its value differs by caller. Everything else is compared;
                # for the cursor, presence must match.
                page_a, page_v = anonymous_body["page"], viewer_body["page"]
                assert (page_a["next_cursor"] is None) == (page_v["next_cursor"] is None), path
                page_a["next_cursor"] = page_v["next_cursor"] = None
            assert normalized(anonymous_body) == normalized(viewer_body), path

    async def test_the_anonymous_cursor_cannot_page(self, anon: AsyncClient) -> None:
        first = await anon.get("/api/v1/changes", params={**WINDOW, "limit": "6"})
        cursor = first.json()["page"]["next_cursor"]
        assert cursor is not None
        replay = await anon.get(
            "/api/v1/changes", params={**WINDOW, "limit": "6", "cursor": cursor}
        )
        assert replay.status_code == 422
        assert "not available anonymously" in json.dumps(replay.json())

    async def test_page_size_cap_with_data(self, anon: AsyncClient) -> None:
        ok = await anon.get("/api/v1/changes", params={**WINDOW, "limit": "50"})
        assert ok.status_code == 200
        refused = await anon.get("/api/v1/changes", params={**WINDOW, "limit": "51"})
        assert refused.status_code == 422

    async def test_only_the_synthetic_dataset_is_served(
        self, anon: AsyncClient, reset_url: str
    ) -> None:
        runtime = (await anon.get("/runtime")).json()
        assert runtime["synthetic"] is True
        assert runtime["data_source"] == "synthetic"
        engine = sa.create_engine(reset_url)
        try:
            with engine.connect() as connection:
                marker = connection.execute(sa.select(deployment_marker)).mappings().one()
        finally:
            engine.dispose()
        assert marker["runtime_mode"] == "demo"
        assert marker["dataset_key"] == CANONICAL_DATASET


class TestNothingIsWritten:
    async def test_anonymous_traffic_changes_no_database_row(
        self, anon: AsyncClient, reset_url: str
    ) -> None:
        before = digest(reset_url)
        for path, params in OVERVIEW_READS:
            assert (await anon.get(path, params=params)).status_code == 200
        # And every kind of refusal: unlisted reads, writes, bad credentials, limits.
        await anon.get("/api/v1/principals")
        await anon.post("/auth/dev/logout")
        await anon.post("/api/v1/governance/campaigns", json={})
        await anon.post("/api/v1/simulations", json={})
        await anon.get("/auth/me", headers={"Authorization": "Bearer forged"})
        await anon.get("/api/v1/changes", params={**WINDOW, "limit": "999"})
        assert digest(reset_url) == before

    async def test_a_burst_of_anonymous_requests_leaves_no_slot_held(
        self, reset_url: str, tmp_path: Path
    ) -> None:
        settings = release_settings(reset_url, tmp_path, anonymous_demo_max_concurrency=3)
        async with serving(settings) as client:
            gate: AnonymousGate = client.app.state.anonymous_gate  # type: ignore[attr-defined]
            results = await asyncio.gather(
                *(client.get("/api/v1/risks/summary") for _ in range(24))
            )
            statuses = {response.status_code for response in results}
            assert statuses <= {200, 429}
            assert 200 in statuses
            assert gate.inflight == 0
            assert (await client.get("/api/v1/risks/summary")).status_code == 200


class TestFailClosed:
    async def test_a_marker_that_no_longer_says_demo_stops_startup(
        self, reset_url: str, tmp_path: Path
    ) -> None:
        engine = sa.create_engine(reset_url, isolation_level="AUTOCOMMIT")
        try:
            with engine.connect() as connection:
                connection.execute(
                    sa.text("UPDATE deployment_marker SET runtime_mode='production'")
                )
            app = create_app(release_settings(reset_url, tmp_path))
            with pytest.raises(DemoTargetRefused):
                async with app.router.lifespan_context(app):
                    pytest.fail("the application must not serve")  # pragma: no cover
            assert app.state.anonymous_demo_verified is False
        finally:
            with engine.connect() as connection:
                connection.execute(sa.text("UPDATE deployment_marker SET runtime_mode='demo'"))
            engine.dispose()

    async def test_a_marker_flipped_after_start_ends_anonymous_service(
        self, reset_url: str, tmp_path: Path
    ) -> None:
        """R-SEC F2: the marker is re-read (at most every 30 s), and a change fails closed."""
        settings = release_settings(reset_url, tmp_path)
        clock = [1000.0]
        engine = sa.create_engine(reset_url, isolation_level="AUTOCOMMIT")
        try:
            async with serving(settings) as client:
                app = client.app  # type: ignore[attr-defined]
                gate = AnonymousGate(
                    settings,
                    clock=lambda: clock[0],
                    verify=lambda database: verify_demo_startup(settings, database),
                )
                gate.mark_verified()
                app.state.anonymous_gate = gate
                assert (await client.get("/api/v1/risks/summary")).status_code == 200
                with engine.connect() as connection:
                    connection.execute(
                        sa.text("UPDATE deployment_marker SET runtime_mode='production'")
                    )
                clock[0] += MARKER_RECHECK_SECONDS - 1  # inside the interval: not re-read yet
                assert (await client.get("/api/v1/risks/summary")).status_code == 200
                clock[0] += 2
                assert (await client.get("/api/v1/risks/summary")).status_code == 401
                assert (await client.get("/auth/me")).status_code == 401
                with engine.connect() as connection:
                    connection.execute(sa.text("UPDATE deployment_marker SET runtime_mode='demo'"))
                clock[0] += MARKER_RECHECK_SECONDS + 1  # a later check passes: service returns
                assert (await client.get("/api/v1/risks/summary")).status_code == 200
        finally:
            with engine.connect() as connection:
                connection.execute(sa.text("UPDATE deployment_marker SET runtime_mode='demo'"))
            engine.dispose()

    async def test_the_setting_off_serves_nobody_anonymous(
        self, reset_url: str, tmp_path: Path
    ) -> None:
        settings = release_settings(reset_url, tmp_path, anonymous_demo_access=False)
        async with serving(settings) as client:
            for path, params in OVERVIEW_READS:
                assert (await client.get(path, params=params)).status_code == 401, path


class TestPrivilegeBoundaries:
    async def test_privileged_routes_refused_on_populated_database(self, anon: AsyncClient) -> None:
        refused: list[tuple[str, str, dict[str, Any] | None]] = [
            ("GET", "/api/v1/principals", None),
            ("GET", "/api/v1/servers", None),
            ("GET", "/api/v1/risks/findings", None),
            ("GET", "/api/v1/governance/campaigns", None),
            ("GET", "/api/v1/governance/queue", None),
            ("GET", "/api/v1/simulations", None),
            ("GET", "/api/v1/remediation/plans", None),
            ("GET", "/api/v1/alerts", None),
            ("POST", "/api/v1/governance/campaigns", {}),
            ("POST", "/api/v1/simulations", {}),
            ("POST", "/api/v1/remediation/plans", {}),
            ("POST", "/api/v1/scan-runs", {}),
            ("DELETE", "/api/v1/alerts/watches/00000000-0000-0000-0000-0000000000b1", None),
        ]
        for method, path, body in refused:
            response = await anon.request(method, path, json=body)
            assert response.status_code in {401, 403, 404, 405}, (method, path)
            assert response.status_code not in {200, 201, 204}, (method, path)

    async def test_viewer_and_planner_tokens_unchanged(
        self, anon: AsyncClient, reset_url: str, tmp_path: Path
    ) -> None:
        settings = release_settings(reset_url, tmp_path)
        viewer = token(settings, "viewer")
        planner = token(settings, "planner")
        as_viewer = await anon.get("/api/v1/principals", params={"kind": "users"}, headers=viewer)
        assert as_viewer.status_code == 200
        assert (await anon.get("/api/v1/risks/findings", headers=viewer)).status_code == 200
        assert (await anon.get("/api/v1/simulations", headers=viewer)).status_code == 403
        assert (await anon.get("/api/v1/simulations", headers=planner)).status_code == 200
        assert (await anon.get("/api/v1/principals", params={"kind": "users"})).status_code == 401
        # Persisting writes stay refused for every caller on a release (LIVE_READ_ONLY).
        refused = await anon.post("/api/v1/governance/campaigns", json={}, headers=planner)
        assert refused.status_code in {403, 422}

    async def test_responses_carry_no_secrets_or_account_details(
        self, anon: AsyncClient, reset_url: str
    ) -> None:
        password = sa.engine.make_url(reset_url).password or "no-password-set"
        seen = ""
        for path, params in OVERVIEW_READS:
            response = await anon.get(path, params=params)
            seen += response.text + json.dumps(dict(response.headers))
        for forbidden in (SECRET, password, "adg_session", "demo-release.json", "dev:", "planner"):
            assert forbidden not in seen, forbidden
