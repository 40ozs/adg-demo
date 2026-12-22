"""B12F T8 against PostgreSQL: two visitors of a LIVE_READ_ONLY release change nothing.

The hermetic proof (``tests/demo_mode/test_boundary.py``) shows every persisting write is
refused before it opens a database session. This shows the same from the database's side:
after a demo reset, two visitors sign in, one previews and attempts every refused write, and
one signs out; a digest of every table except ``development_token_revocations`` (session
security state, not demo data, D-10) is unchanged, and the other visitor stays signed in.

Its own database, ``<dev database>_lro_demo_test_<run id>``, reset once with the canonical
dataset, as an operator resets a demo. Marked ``smoke`` by this package's conftest.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import pytest
import sqlalchemy as sa
from httpx import ASGITransport, AsyncClient

from app.config import Settings, build_settings
from app.db import Database
from app.demo_mode.lifecycle import reset_demo
from app.demo_mode.policy import MUTATION_POLICY, NON_PERSISTING
from app.main import create_app
from app.models.schema import development_token_revocations, membership_edges, metadata
from tests.db.conftest import BASE_DATABASE_URL, _render
from tests.support.databases import create_database, drop_database, run_database_url

DEMO_URL = _render(run_database_url(BASE_DATABASE_URL, "lro_demo_test"))
PERSISTING = sorted(set(MUTATION_POLICY) - NON_PERSISTING)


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


@pytest.fixture
def release(reset_url: str, tmp_path: Path) -> Settings:
    record = tmp_path / "demo-release.json"
    record.write_text(
        json.dumps(
            {
                "schema": "genesee-press-demo-release/1",
                "application": "adg",
                "release_id": "adg-demo-2026.12.03-1",
                "application_upstream_sha": "1" * 40,
                "exporter": {"repository": "40ozs/synthetic-enterprise", "tool_sha256": "a" * 64},
            }
        ),
        encoding="utf-8",
    )
    return build_settings(
        environment="test",
        log_format="text",
        log_level="WARNING",
        runtime_mode="demo",
        database_url=reset_url,
        demo_release_record=str(record),
        dev_auth_users="viewer:viewer,planner:remediation_planner",
    )


def _digest(url: str) -> str:
    """Every row of every table but the revocations, in primary-key order."""
    hasher = hashlib.sha256()
    engine = sa.create_engine(url)
    try:
        with engine.connect() as connection:
            for table in metadata.sorted_tables:
                if table is development_token_revocations:
                    continue
                hasher.update(table.name.encode())
                columns = sorted(table.c, key=lambda column: column.name)
                order = list(table.primary_key.columns) or columns
                for row in connection.execute(sa.select(*columns).order_by(*order)).all():
                    hasher.update(repr(row).encode())
    finally:
        engine.dispose()
    return hasher.hexdigest()


@pytest.fixture
async def client(release: Settings) -> AsyncIterator[AsyncClient]:
    app = create_app(release)
    database = Database(release)
    app.state.database = database
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as instance:
            yield instance
    finally:
        await database.dispose()


def _one_membership(url: str) -> dict[str, str]:
    """A real directory membership of the reset dataset, as a removal the preview evaluates."""
    engine = sa.create_engine(url)
    try:
        with engine.connect() as connection:
            group_key, member_key = connection.execute(
                sa.select(membership_edges.c.group_key, membership_edges.c.member_key)
                .where(membership_edges.c.edge_kind == "directory_group_member")
                .order_by(membership_edges.c.edge_key)
                .limit(1)
            ).one()
    finally:
        engine.dispose()
    return {
        "kind": "remove_member",
        "group_key": group_key,
        "member_key": member_key,
        "edge_kind": "directory_group_member",
    }


async def _stored_state(client: AsyncClient, visitor: dict[str, str]) -> dict[str, object]:
    """What the visitor can list, by the fields only a write changes.

    Read-time fields are left out on purpose: a stored proposal's ``baseline`` (``stale``,
    ``current_token``, ``captured_at``), a plan's ``has_current_simulation`` and
    ``approval_is_current``, and each page's cursor are computed per request. What stays
    (identifiers, ``overlay_hash``, ``updated_at``, ``status``, ``plan_digest``) moves only
    when a row is written.
    """
    simulations = await client.get("/api/v1/simulations", headers=visitor)
    plans = await client.get("/api/v1/remediation", headers=visitor)
    assert (simulations.status_code, plans.status_code) == (200, 200)
    return {
        "simulations": sorted(
            (item["simulation_id"], item["overlay_hash"], item["updated_at"])
            for item in simulations.json()["simulations"]
        ),
        "plans": sorted(
            (item["plan_id"], item["status"], item["plan_digest"]) for item in plans.json()["plans"]
        ),
    }


async def _sign_in(client: AsyncClient, username: str) -> dict[str, str]:
    login = await client.post("/auth/dev/login", json={"username": username})
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['access_token']}"}


async def test_two_visitors_change_nothing(client: AsyncClient, reset_url: str) -> None:
    before = _digest(reset_url)
    visitor_a = await _sign_in(client, "planner")
    visitor_b = await _sign_in(client, "viewer")
    listed_before = await _stored_state(client, visitor_a)

    preview = await client.post(
        "/api/v1/simulations/preview",
        headers=visitor_a,
        json={"changes": [_one_membership(reset_url)]},
    )
    assert preview.status_code == 200, preview.text  # served: the guard keeps the preview
    assert preview.json()["simulation_id"] is None
    assert preview.json()["applied"] is False
    for visitor in (visitor_a, visitor_b):
        for method, template in PERSISTING:
            path = re.sub(r"\{[a-z_]+\}", "00000000-0000-0000-0000-000000000001", template)
            refused = await client.request(method, path, headers=visitor, json={})
            assert refused.status_code == 403, (method, template, refused.text)
            assert refused.json()["status"] == "demo_only"

    listed_after = await _stored_state(client, visitor_a)
    assert listed_after == listed_before
    assert (await client.post("/auth/dev/logout", headers=visitor_a)).status_code == 200
    assert (await client.get("/auth/me", headers=visitor_a)).status_code == 401
    assert (await client.get("/auth/me", headers=visitor_b)).status_code == 200
    assert _digest(reset_url) == before
