"""L1 contract assertions that need PostgreSQL (contract-test-spec.md §4 C5, C7, C12).

The hermetic half is ``tests/contracts/test_ebm_contracts.py``. Here a real paged route is
walked to its end, refuses malformed cursors with the envelope, and a stored scan run becomes
a valid evidence reference.
"""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import time
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import AbstractAsyncContextManager, AsyncExitStack
from functools import partial
from typing import Any
from urllib.parse import quote

import pytest
import sqlalchemy as sa
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import create_async_engine

from app import db as db_module
from app.api.deps import Session
from app.api.ebm_views import collection_run_ref
from app.api.pagination import encode_keyset_cursor
from app.auth.roles import ACTIVE_ROLES
from app.config import Settings
from app.db import Database, is_statement_timeout
from app.main import create_app
from tests.db.conftest import TEST_DEADLINE_MS, TEST_MACHINE_CEILING_MS, TableLock
from tests.db.test_collection_status_api import record, transcript
from tests.support.auth import auth_headers
from tests.support.ebm import errors

#: InvalidCursor's text, exactly as ADG answered before the envelope existed.
GOLDEN_NOT_A_CURSOR = (
    "This is not a cursor this API issued. Cursors are opaque: pass back the next_cursor "
    "value from a previous response, unmodified."
)
GOLDEN_OTHER_ENDPOINT = (
    "This cursor was issued by a different endpoint. A cursor is only valid for the query "
    "that produced it; reusing one elsewhere would page through the wrong set."
)


async def test_walking_a_paged_route_visits_each_item_once(client: AsyncClient) -> None:
    created = {
        await record(client, transcript(started_at=f"2026-09-14T08:{index:02d}:00Z"))
        for index in range(5)
    }
    seen: list[str] = []
    cursor: str | None = None
    while True:
        params: dict[str, str | int] = {"limit": 2} | ({"cursor": cursor} if cursor else {})
        body = (await client.get("/api/v1/scan-runs", params=params)).json()
        assert not errors("pagination-meta", body["page"]), body["page"]
        if body["items"]:
            assert body["page"]["total"] != 0
        seen.extend(item["run_id"] for item in body["items"])
        cursor = body["page"]["next_cursor"]
        if cursor is None:
            break

    assert sorted(seen) == sorted(created)


@pytest.mark.parametrize(
    ("cursor", "detail"),
    [
        ("!!not base64url!!", GOLDEN_NOT_A_CURSOR),
        (
            base64.urlsafe_b64encode(b'{"t":"x"}').decode().rstrip("="),
            GOLDEN_OTHER_ENDPOINT,
        ),
    ],
    ids=["not-base64url", "wrong-shape"],
)
async def test_a_malformed_cursor_is_an_invalid_cursor_envelope(
    client: AsyncClient, cursor: str, detail: str
) -> None:
    response = await client.get("/api/v1/scan-runs", params={"cursor": cursor})
    body = response.json()

    assert response.status_code == 422
    assert not errors("error-envelope", body)
    assert body["detail"] == detail
    assert body["error"]["code"] == "invalid_cursor"
    assert body["error"]["request_id"] == response.headers["X-Request-ID"]


GOLDEN_NOT_A_FEED_POSITION = (
    "This cursor does not carry a position in the change feed. Cursors are opaque: pass back "
    "the next_cursor value from a previous response."
)
GOLDEN_NOT_A_SIMULATION_CURSOR = (
    "A simulation listing cursor is the one this endpoint issued; it cannot be constructed by hand."
)
FEED_WINDOW = {"from": "2026-09-01T00:00:00Z", "to": "2026-09-30T00:00:00Z"}


@pytest.mark.parametrize(
    ("cursor", "detail"),
    [
        ("!!not base64url!!", GOLDEN_NOT_A_CURSOR),  # _cursor branch 1: not decodable
        (encode_keyset_cursor("nonsense"), GOLDEN_NOT_A_FEED_POSITION),  # branch 2: no position
    ],
    ids=["undecodable", "no-feed-position"],
)
async def test_the_change_feed_refuses_a_malformed_cursor_as_invalid_cursor(
    client: AsyncClient, cursor: str, detail: str
) -> None:
    response = await client.get("/api/v1/changes", params={**FEED_WINDOW, "cursor": cursor})
    body = response.json()

    assert response.status_code == 422
    assert not errors("error-envelope", body)
    assert (body["detail"], body["error"]["code"]) == (detail, "invalid_cursor")


async def test_the_simulation_list_refuses_a_malformed_cursor_as_invalid_cursor(
    every_role: AsyncClient,
) -> None:
    response = await every_role.get("/api/v1/simulations", params={"cursor": "not-a-position"})
    body = response.json()

    assert response.status_code == 422
    assert (body["detail"], body["error"]["code"]) == (
        GOLDEN_NOT_A_SIMULATION_CURSOR,
        "invalid_cursor",
    )


#: Values for the path and required query parameters of the paged routes. Against the empty
#: test database a route that looks its subject up first answers 404 before it reads the
#: cursor; that is allowed. What is not allowed is a 422 with any code but invalid_cursor.
FINANCE_UNC = r"\\FS01\Finance"
PATH_VALUES = {
    "identifier": "S-1-5-21-1-2-3-1000",
    "trustee": "S-1-5-21-1-2-3-1000",
    "server": "fs01",
    "share": quote("fs01|finance", safe=""),
    "resource": quote(FINANCE_UNC, safe=""),
    "campaign_id": "00000000-0000-0000-0000-0000000000c1",
}
REQUIRED_QUERY = {
    "/api/v1/access/paths": {"principal": "S-1-5-21-1-2-3-1000", "resource": FINANCE_UNC},
    "/api/v1/changes": FEED_WINDOW,
    "/api/v1/principals": {"kind": "users"},
    "/api/v1/changes/timeline": {"kind": "smb_share", "key": "fs01|finance"},
    "/api/v1/search": {"q": "ab"},
}
SUBJECT_QUERY = {"/api/v1/access/paths"}
MALFORMED = {
    "not-base64url": "!!not base64url!!",
    "wrong-shape": base64.urlsafe_b64encode(b'{"t":"x"}').decode().rstrip("="),
}


@pytest.fixture
async def every_role(
    client_as: Callable[..., AbstractAsyncContextManager[AsyncClient]],
) -> AsyncIterator[AsyncClient]:
    async with client_as(*ACTIVE_ROLES) as active:
        yield active


def _paged_routes(settings: Settings) -> list[str]:
    paths: dict[str, Any] = create_app(settings).openapi()["paths"]
    return sorted(
        path
        for path, item in paths.items()
        if any(p["name"] == "cursor" for p in item.get("get", {}).get("parameters", []))
    )


async def test_every_paged_route_refuses_malformed_cursors_as_invalid_cursor(
    every_role: AsyncClient, db_settings: Settings
) -> None:
    routes = _paged_routes(db_settings)
    assert "/api/v1/changes" in routes and "/api/v1/simulations" in routes
    wrong: list[str] = []
    for template in routes:
        path = template
        for name, value in PATH_VALUES.items():
            path = path.replace("{" + name + "}", value)
        assert "{" not in path, f"{template}: add its path parameter to PATH_VALUES"
        for label, cursor in MALFORMED.items():
            params = {**REQUIRED_QUERY.get(template, {}), "cursor": cursor}
            response = await every_role.get(path, params=params)
            code = response.json().get("error", {}).get("code")
            # A route that names a subject may find it absent before it reads the cursor.
            if response.status_code == 404 and ("{" in template or template in SUBJECT_QUERY):
                continue
            if (response.status_code, code) != (422, "invalid_cursor"):
                wrong.append(f"{template} [{label}]: {response.status_code} {code}")
    assert not wrong, "; ".join(wrong)


# --- C17: what the declaration says about values and names (B17) -----------------------------

#: The list member of each declared answer.
LIST_MEMBERS = ("items", "plans", "candidates", "changes", "entries", "watches", "rules")


def _declared_without_path_parameters(settings: Settings) -> dict[str, dict[str, Any]]:
    paths: dict[str, Any] = create_app(settings).openapi()["paths"]
    return {
        path: item["get"]["x-ebm-query"]
        for path, item in paths.items()
        if "x-ebm-query" in item.get("get", {}) and "{" not in path and path not in SUBJECT_QUERY
    }


#: A well-formed value that names nothing, for each format-checked filter whose format is not
#: a uuid (the /api/v1/changes scopes, checked by app.changes.scope).
WELL_FORMED = {
    ("/api/v1/changes", "share"): "fs99|no-such-share",
    ("/api/v1/changes", "directory"): r"\\fs99\no-such-share\nowhere",
    ("/api/v1/changes", "principal"): "S-1-5-21-9-9-9-9999",
    ("/api/v1/changes", "group"): "S-1-5-21-9-9-9-9998",
}


def _list_of(body: dict[str, Any]) -> list[Any]:
    member = next(name for name in LIST_MEMBERS if name in body)
    found: list[Any] = body[member]
    return found


async def test_an_open_filter_answers_an_unknown_value_with_an_empty_list(
    every_role: AsyncClient, db_settings: Settings
) -> None:
    """CSW F2: ``no_match: empty`` is behaviour, not a label -- an unknown value is never a
    refusal. (Against the empty test database the list is empty either way; what this pins is
    that no declared open or format-checked filter answers an unknown value with an error.)"""
    wrong: list[str] = []
    driven = 0
    for path, declaration in _declared_without_path_parameters(db_settings).items():
        for item in declaration["filters"]:
            if item.get("no_match") != "empty":
                continue
            value = WELL_FORMED.get((path, item["name"])) or (
                str(uuid.uuid4()) if item["values"] == "pattern" else "zz-no-such-value"
            )
            params = {**REQUIRED_QUERY.get(path, {}), item["name"]: value}
            response = await every_role.get(path, params=params)
            driven += 1
            if response.status_code != 200 or _list_of(response.json()) != []:
                wrong.append(f"{path} {item['name']}: {response.status_code}")
    assert driven >= 10
    assert not wrong, wrong


async def test_an_unknown_name_is_ignored_where_the_declaration_says_so(
    every_role: AsyncClient, db_settings: Settings
) -> None:
    """D-23: existing routes keep ignoring unknown names, and the declaration says
    ``ignored``. The same request with and without one gets the same answer."""
    wrong: list[str] = []
    for path, declaration in _declared_without_path_parameters(db_settings).items():
        assert declaration["unknown_names"] == "ignored", path
        params = REQUIRED_QUERY.get(path, {})
        plain = await every_role.get(path, params=params)
        surprised = await every_role.get(path, params={**params, "zz_surprise": "1"})
        if (plain.status_code, surprised.status_code) != (200, 200):
            wrong.append(f"{path}: {plain.status_code} then {surprised.status_code}")
    assert not wrong, wrong


async def test_a_selector_that_names_nothing_answers_404(every_role: AsyncClient) -> None:
    """The ``selector`` convention: declared ``values: pattern`` without ``no_match``."""
    paths = await every_role.get(
        "/api/v1/access/paths", params=REQUIRED_QUERY["/api/v1/access/paths"]
    )
    members = await every_role.get(
        "/api/v1/groups/S-1-5-32-544/members", params={"host": "no-such-host"}
    )
    assert (paths.status_code, members.status_code) == (404, 404)


async def test_a_stored_scan_run_is_a_valid_evidence_reference(client: AsyncClient) -> None:
    run_id = await record(
        client, transcript(started_at="2026-09-14T08:00:00Z", status="partial", errors=1)
    )
    run = (await client.get(f"/api/v1/scan-runs/{run_id}")).json()

    completed = run.get("completed_at")
    view = collection_run_ref(
        uuid.UUID(run["run_id"]),
        run["status"],
        run["collector_host"],
        None if completed is None else dt.datetime.fromisoformat(completed),
    )

    assert not errors("evidence-ref", view)
    assert view["coverage"] == "incomplete"


@pytest.mark.parametrize(
    ("status", "state", "completeness"),
    [
        ("succeeded", "succeeded", "complete"),
        ("partial", "succeeded", "incomplete"),
        ("failed", "failed", "incomplete"),
    ],
)
async def test_a_stored_scan_run_is_a_valid_operation(
    client: AsyncClient, status: str, state: str, completeness: str
) -> None:
    """C10 (B17 3.5): ``/operation`` over a run stored through the real ingestion path."""
    failures = 0 if status == "succeeded" else 1
    run_id = await record(
        client, transcript(started_at="2026-09-14T08:00:00Z", status=status, errors=failures)
    )
    run = (await client.get(f"/api/v1/scan-runs/{run_id}")).json()
    response = await client.get(f"/api/v1/scan-runs/{run_id}/operation")
    view = response.json()

    assert response.status_code == 200, response.text
    assert not errors("operation-status", view), view
    assert (view["operation_id"], view["native_state"]) == (run_id, run["status"])
    assert (view["state"], view["completeness"]) == (state, completeness)
    assert dt.datetime.fromisoformat(view["finished_at"]) == dt.datetime.fromisoformat(
        run["completed_at"]
    )
    assert (await client.get(f"/api/v1/scan-runs/{uuid.uuid4()}/operation")).status_code == 404


# --- C18: the request deadline ---------------------------------------------------------------

#: A lost deadline must fail the test, not hang the K3s job (B17-ao review m3).
NO_HANG_SECONDS = 10


class TestRequestDeadline:
    async def test_a_read_past_the_deadline_is_a_503_query_timeout_never_a_list(
        self, deadline_client: AsyncClient, lock_table: TableLock
    ) -> None:
        with lock_table("scan_runs"):
            response = await asyncio.wait_for(
                deadline_client.get("/api/v1/scan-runs"), NO_HANG_SECONDS
            )
        body = response.json()

        assert response.status_code == 503
        assert not errors("error-envelope", body)
        assert body["error"]["code"] == "query_timeout"
        assert body["error"]["request_id"] == response.headers["X-Request-ID"]
        assert "items" not in body

    async def test_an_unsafe_request_past_the_deadline_leaves_nothing_behind(
        self, deadline_client: AsyncClient, lock_table: TableLock, migrated_database: str
    ) -> None:
        """Starting a run upserts its collector source, then reads ``scan_runs``. With that
        table locked, the first write happens and the second statement is cancelled: the
        sequence proves the write ran, and the empty table proves it was rolled back. (A
        collector route: cancelled by the machine ceiling, not the request deadline, M1.)"""
        start = transcript(started_at="2026-09-14T08:00:00Z")["start"]
        with lock_table("scan_runs"):
            response = await asyncio.wait_for(
                deadline_client.post("/api/v1/scan-runs", json=start), NO_HANG_SECONDS
            )
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "query_timeout"

        engine = sa.create_engine(migrated_database)
        try:
            with engine.connect() as connection:
                sources = connection.execute(
                    sa.text("SELECT count(*) FROM collector_sources")
                ).scalar_one()
                sequence = connection.execute(
                    sa.text("SELECT pg_get_serial_sequence('collector_sources', 'id')")
                ).scalar_one()
                called = connection.execute(
                    sa.text(f"SELECT is_called FROM {sequence}")
                ).scalar_one()
        finally:
            engine.dispose()
        assert sources == 0
        assert called is True


#: A pool wait short enough that the test reaches it fast. The shipped value (1.5 s) is pinned
#: hermetically in tests/contracts/test_ebm_contracts.py::TestPoolTimeout.
TEST_POOL_TIMEOUT_S = 0.3


class TestPoolTimeout:
    """B19 R3b: with every pooled connection held, a request waits ``pool_timeout`` and answers
    the declared 503 ``query_timeout``, never the catch-all 500; once one is free it reads."""

    async def test_an_exhausted_pool_is_a_503_query_timeout_within_the_bound(
        self, db_settings: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The engine ADG builds, with no overflow, so one held connection exhausts the pool.
        monkeypatch.setattr(
            db_module, "create_async_engine", partial(create_async_engine, max_overflow=0)
        )
        settings = db_settings.model_copy(
            update={"database_pool_size": 1, "database_pool_timeout_seconds": TEST_POOL_TIMEOUT_S}
        )
        database = Database(settings, statement_timeout_ms=TEST_DEADLINE_MS)
        app = create_app(settings)
        app.state.database = database
        try:
            async with AsyncClient(
                transport=ASGITransport(app=app),
                base_url="http://testserver",
                headers=auth_headers(settings),
            ) as client:
                async with database.engine.connect() as held:
                    await held.execute(sa.text("SELECT 1"))
                    started = time.perf_counter()
                    response = await asyncio.wait_for(
                        client.get("/api/v1/scan-runs"), NO_HANG_SECONDS
                    )
                    waited = time.perf_counter() - started
                recovered = await asyncio.wait_for(client.get("/api/v1/scan-runs"), NO_HANG_SECONDS)
        finally:
            await database.dispose()
        body = response.json()

        assert response.status_code == 503
        assert not errors("error-envelope", body)
        assert body["error"]["code"] == "query_timeout"
        assert body["error"]["request_id"] == response.headers["X-Request-ID"]
        assert "items" not in body
        # It waited the pool timeout, and no longer than the timeout plus the request's own work.
        assert TEST_POOL_TIMEOUT_S <= waited < TEST_POOL_TIMEOUT_S + 2.0
        assert recovered.status_code == 200


class TestMachineCeiling:
    """Review M1: a machine session replaces the request deadline with its own ceiling in every
    transaction, and gives the pooled connection back with the deadline."""

    async def test_the_ceiling_replaces_the_deadline_and_still_bounds(
        self, db_settings: Settings
    ) -> None:
        database = Database(
            db_settings,
            statement_timeout_ms=TEST_DEADLINE_MS,
            machine_statement_timeout_ms=TEST_MACHINE_CEILING_MS,
        )
        longer_than_the_deadline = sa.text("SELECT pg_sleep(0.5)")
        show = sa.text("SHOW statement_timeout")
        try:
            async with database.session() as session:
                with pytest.raises(sa.exc.DBAPIError) as interactive:
                    await session.execute(longer_than_the_deadline)
            assert is_statement_timeout(interactive.value)

            async with database.machine_session() as session:
                assert (await session.execute(show)).scalar_one() == "1s"
                await session.execute(longer_than_the_deadline)
                await session.commit()
                # The transaction after a commit carries the ceiling too.
                await session.execute(longer_than_the_deadline)
                with pytest.raises(sa.exc.DBAPIError) as machine:
                    await session.execute(sa.text("SELECT pg_sleep(1.5)"))
            assert is_statement_timeout(machine.value)

            async with database.session() as session:
                assert (await session.execute(show)).scalar_one() == "300ms"
        finally:
            await database.dispose()


class TestTransactionLocalBudget:
    """OD-18 G-9 (2026-12-21): the Supabase session pooler does not apply a libpq startup
    ``statement_timeout``. The request deadline is a ``SET LOCAL`` before every statement on
    the request engine, sized to what is left of the request's budget."""

    @staticmethod
    def started(seconds_ago: float) -> Any:
        """Enter a request that reached the API ``seconds_ago``."""
        return db_module.request_started.set(time.monotonic() - seconds_ago)

    @staticmethod
    async def warmed(database: Database, connections: int = 1) -> None:
        """Open the pooled connections before any budget starts: connecting is outside the
        budget (C18), and on a loaded runner a connect alone took 0.22 s (gha
        ebm-adg-20261221233134-6565b37), which a 300 ms test budget cannot absorb."""
        async with AsyncExitStack() as held:
            for _ in range(connections):
                connection = await held.enter_async_context(database.engine.connect())
                await connection.execute(sa.text("SELECT 1"))

    @staticmethod
    async def outside_sqlalchemy(connection: Any, statement: str) -> Any:
        """Run on the driver connection, past SQLAlchemy's events (no budget SET LOCAL)."""
        raw = await connection.get_raw_connection()
        cursor = await raw.driver_connection.execute(statement)
        return (await cursor.fetchone())[0]

    async def test_nothing_outlives_the_transaction_and_no_server_wide_timeout(
        self, db_settings: Settings
    ) -> None:
        database = Database(db_settings, statement_timeout_ms=TEST_DEADLINE_MS)
        try:
            async with database.engine.connect() as connection:
                show = sa.text("SHOW statement_timeout")
                assert (await connection.execute(show)).scalar_one() == f"{TEST_DEADLINE_MS}ms"
                await connection.commit()
                # The same pooled connection, between transactions: the server default, which
                # is no timeout -- no startup option and no database-wide setting.
                assert await self.outside_sqlalchemy(connection, "SHOW statement_timeout") == "0"
                reset = "SELECT reset_val FROM pg_settings WHERE name = 'statement_timeout'"
                assert await self.outside_sqlalchemy(connection, reset) == "0"
        finally:
            await database.dispose()

    async def test_the_budget_is_cumulative_across_statements(self, db_settings: Settings) -> None:
        database = Database(db_settings, statement_timeout_ms=TEST_DEADLINE_MS)
        await self.warmed(database)
        token = self.started(0)
        try:
            started = time.perf_counter()
            async with database.session() as session:
                await session.execute(sa.text("SELECT pg_sleep(0.2)"))  # under 300 ms alone
                with pytest.raises(sa.exc.DBAPIError) as second:
                    await session.execute(sa.text("SELECT pg_sleep(0.2)"))  # and this one too
            waited = time.perf_counter() - started
        finally:
            db_module.request_started.reset(token)
            await database.dispose()
        assert is_statement_timeout(second.value)
        assert waited < TEST_DEADLINE_MS / 1000 + 0.15

    async def test_a_request_of_several_statements_answers_503_within_the_budget(
        self, db_settings: Settings
    ) -> None:
        """Three statements each under the budget, together over it: the API answers 503
        ``query_timeout`` once the budget is spent (the per-statement bound let all three run)."""
        database = Database(db_settings, statement_timeout_ms=TEST_DEADLINE_MS)
        app = create_app(db_settings)
        app.state.database = database

        async def three(session: Session) -> dict[str, int]:
            for _ in range(3):
                await session.execute(sa.text("SELECT pg_sleep(0.15)"))
            return {"ran": 3}

        app.add_api_route("/__budget/three", three)
        try:
            await self.warmed(database)
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                started = time.perf_counter()
                response = await asyncio.wait_for(client.get("/__budget/three"), NO_HANG_SECONDS)
                waited = time.perf_counter() - started
                started = time.perf_counter()
                again = await asyncio.wait_for(client.get("/__budget/three"), NO_HANG_SECONDS)
                waited_again = time.perf_counter() - started
        finally:
            await database.dispose()
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "query_timeout"
        # The 503 itself shows the cumulative cancel: under a per-statement bound all three run and
        # answer 200 (B17 D16). Wall clock adds the Python and ASGI work the budget does not bound
        # (C18); a starved runner measured up to 1.1 s here, so this bound only catches a hang.
        assert waited < TEST_DEADLINE_MS / 1000 + 1.5
        assert again.status_code == 503  # each request has its own budget, and the same bound
        assert waited_again < TEST_DEADLINE_MS / 1000 + 1.5

    async def test_a_reused_connection_carries_nothing_from_the_last_request(
        self, db_settings: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            db_module, "create_async_engine", partial(create_async_engine, max_overflow=0)
        )
        settings = db_settings.model_copy(update={"database_pool_size": 1})
        database = Database(settings, statement_timeout_ms=TEST_DEADLINE_MS)
        show = sa.text("SHOW statement_timeout")
        try:
            await self.warmed(database)
            token = self.started(TEST_DEADLINE_MS / 1000 - 0.05)  # 50 ms left
            try:
                async with database.session() as session:
                    with pytest.raises(sa.exc.DBAPIError) as cancelled:
                        await session.execute(sa.text("SELECT pg_sleep(0.2)"))
            finally:
                db_module.request_started.reset(token)
            assert is_statement_timeout(cancelled.value)
            token = self.started(0)  # the next request, on the one pooled connection
            try:
                async with database.session() as session:
                    left = int((await session.execute(show)).scalar_one().removesuffix("ms"))
                    await session.execute(sa.text("SELECT pg_sleep(0.1)"))
            finally:
                db_module.request_started.reset(token)
            # a fresh budget (a spent one would be refused): margin for checkout and pre-ping
            assert TEST_DEADLINE_MS - 150 <= left <= TEST_DEADLINE_MS
        finally:
            await database.dispose()

    async def test_a_spent_budget_refuses_the_statement_as_a_cancel(
        self, db_settings: Settings
    ) -> None:
        """Review finding 2: once the budget is spent nothing more is sent, not even a statement
        that would finish inside 1 ms; the refusal is the 57014 the 503 handler answers."""
        database = Database(db_settings, statement_timeout_ms=TEST_DEADLINE_MS)
        token = self.started(60)
        try:
            async with database.session() as session:
                with pytest.raises(sa.exc.DBAPIError) as refused:
                    await session.execute(sa.text("SELECT 1"))
        finally:
            db_module.request_started.reset(token)
            await database.dispose()
        assert is_statement_timeout(refused.value)
        assert isinstance(refused.value.orig, db_module.RequestBudgetSpent)

    async def test_a_savepoint_rolls_back_after_an_error(self, db_settings: Settings) -> None:
        """Review finding 3: in an aborted transaction only ROLLBACK [TO SAVEPOINT] can run;
        the budget is not set there, so the savepoint recovers and the request goes on."""
        database = Database(db_settings, statement_timeout_ms=TEST_DEADLINE_MS)
        await self.warmed(database)
        token = self.started(0)
        try:
            async with database.session() as session:
                with pytest.raises(sa.exc.DBAPIError):
                    async with session.begin_nested():
                        await session.execute(sa.text("SELECT 1 / 0"))
                shown = (await session.execute(sa.text("SHOW statement_timeout"))).scalar_one()
        finally:
            db_module.request_started.reset(token)
            await database.dispose()
        assert int(shown.removesuffix("ms")) <= TEST_DEADLINE_MS

    async def test_concurrent_requests_each_have_their_own_budget(
        self, db_settings: Settings
    ) -> None:
        database = Database(db_settings, statement_timeout_ms=TEST_DEADLINE_MS)

        async def request(seconds_ago: float) -> str:
            token = self.started(seconds_ago)
            try:
                async with database.session() as session:
                    await session.execute(sa.text("SELECT pg_sleep(0.15)"))
                return "ok"
            except sa.exc.DBAPIError as error:
                return "cancelled" if is_statement_timeout(error) else "other"
            finally:
                db_module.request_started.reset(token)

        try:
            await self.warmed(database, connections=2)
            # gather runs each in its own task, with its own copy of the context
            late, fresh = await asyncio.gather(request(0.25), request(0))
        finally:
            await database.dispose()
        assert (late, fresh) == ("cancelled", "ok")

    async def test_a_cancelled_request_leaves_the_pool_usable(
        self, db_settings: Settings, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            db_module, "create_async_engine", partial(create_async_engine, max_overflow=0)
        )
        settings = db_settings.model_copy(update={"database_pool_size": 1})
        database = Database(settings, statement_timeout_ms=5_000)

        async def slow() -> None:
            async with database.session() as session:
                await session.execute(sa.text("SELECT pg_sleep(4)"))

        try:
            task = asyncio.create_task(slow())
            await asyncio.sleep(0.2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            async with database.session() as session:
                result = await asyncio.wait_for(
                    session.execute(sa.text("SELECT 1")), NO_HANG_SECONDS
                )
                assert result.scalar_one() == 1
        finally:
            await database.dispose()

    async def test_machine_sessions_and_other_engines_keep_their_bounds(
        self, db_settings: Settings
    ) -> None:
        database = Database(
            db_settings,
            statement_timeout_ms=TEST_DEADLINE_MS,
            machine_statement_timeout_ms=TEST_MACHINE_CEILING_MS,
        )
        exempt = Database(db_settings)  # migrations, the demo reset and status, the CLIs
        show = sa.text("SHOW statement_timeout")
        token = self.started(60)  # inside a request whose budget is spent
        try:
            async with database.machine_session() as session:
                assert (await session.execute(show)).scalar_one() == "1s"
                await session.execute(sa.text("SELECT pg_sleep(0.5)"))
                await session.commit()
                await session.execute(sa.text("SELECT pg_sleep(0.5)"))  # and after a commit
            async with database.engine.connect() as connection:  # GET /api/v1/demo's path
                with pytest.raises(sa.exc.DBAPIError) as direct:
                    await connection.execute(sa.text("SELECT pg_sleep(0.05)"))
            assert is_statement_timeout(direct.value)
            async with exempt.session() as session:
                assert (await session.execute(show)).scalar_one() == "0"
        finally:
            db_module.request_started.reset(token)
            await database.dispose()
            await exempt.dispose()
