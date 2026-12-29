"""Lists that used to cap silently now page and count (D-ADG-4): alert occurrences, error groups."""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.schema import alert_events, scan_run_errors
from tests.support.sorting_cases import ALERT_KEY, at, seed_alerts, seed_scan_runs

pytestmark = pytest.mark.smoke


async def test_an_alert_with_more_than_a_hundred_occurrences_pages_to_all_of_them(
    session: AsyncSession, client: AsyncClient
) -> None:
    """The route used to return the newest 100 and say nothing about the rest."""
    await seed_alerts(session)
    await session.execute(
        insert(alert_events),
        [
            {
                "event_id": uuid.UUID(int=0xB000 + n),
                "alert_key": ALERT_KEY,
                "transition": "suppressed",
                "trigger": "watched_resource_acl_changed",
                "suppression_reason": "identical_content",
                "summary": f"event {n}",
                "payload": {},
                "payload_digest": f"{n + 1:064x}",
                "folds": 1,
                "notified": False,
                "occurred_at": at(n % 40),
                "recorded_at": at(n % 40),
            }
            for n in range(130)
        ],
    )
    await session.commit()

    first = (await client.get(f"/api/v1/alerts/{ALERT_KEY}")).json()
    assert len(first["events"]) == 100
    assert first["events_page"] == {
        "limit": 100,
        "has_more": True,
        "next_cursor": first["events_page"]["next_cursor"],
        "total": 130,
        "total_kind": "exact",
        "truncation": None,
    }
    second = (
        await client.get(
            f"/api/v1/alerts/{ALERT_KEY}", params={"cursor": first["events_page"]["next_cursor"]}
        )
    ).json()
    assert len(second["events"]) == 30
    assert second["events_page"]["has_more"] is False
    seen = [e["event_id"] for e in first["events"] + second["events"]]
    assert len(set(seen)) == 130


async def test_the_error_summary_pages_all_codes_and_counts_every_error(
    session: AsyncSession, client: AsyncClient
) -> None:
    """The summary used to keep the 20 most common codes and call their sum the total."""
    await seed_scan_runs(session)
    await session.execute(
        insert(scan_run_errors),
        [
            {
                "run_id": uuid.UUID(int=2),
                "code": f"code_{n:02d}",
                "message": "m",
                "target": f"t{n}",
                "occurred_at": at(1),
            }
            for n in range(25)
            for _ in range(1 + n % 3)
        ],
    )
    await session.commit()
    errors_in_all = sum(1 + n % 3 for n in range(25))

    first: dict[str, Any] = (await client.get("/api/v1/collection/operations")).json()

    assert len(first["errors"]) == 20
    assert first["errors_page"]["total"] == 25
    assert first["errors_page"]["total_kind"] == "exact"
    assert first["errors_page"]["has_more"] is True
    assert first["total_errors"] == errors_in_all, "the total spans every code, not the page"
    rest: dict[str, Any] = (
        await client.get(
            "/api/v1/collection/operations",
            params={"cursor": first["errors_page"]["next_cursor"]},
        )
    ).json()
    assert len(rest["errors"]) == 5
    assert rest["errors_page"]["has_more"] is False
    assert rest["total_errors"] == errors_in_all
    codes = [group["code"] for group in first["errors"] + rest["errors"]]
    assert len(codes) == len(set(codes)) == 25


async def test_a_truncated_traversal_is_a_lower_bound_and_refuses_other_sorts(
    session: AsyncSession, client: AsyncClient
) -> None:
    """A partial member list must not be presented as the complete ordering of the group."""
    from tests.support.sorting_cases import D, seed_nested_groups

    await seed_nested_groups(session)
    url = f"/api/v1/groups/{D}3000/effective-members"

    whole = (await client.get(url, params={"include": "all"})).json()
    assert whole["page"]["total_kind"] == "exact"
    assert whole["page"]["truncation"] is None
    assert whole["traversal"]["complete"] is True

    cut = await client.get(url, params={"include": "all", "max_nodes": 2})
    body = cut.json()
    assert cut.status_code == 200
    assert body["traversal"]["complete"] is False
    assert body["page"]["total_kind"] == "lower_bound"
    assert body["page"]["truncation"], "the page names what stopped the count"

    refused = await client.get(url, params={"include": "all", "max_nodes": 2, "sort": "principal"})
    assert refused.status_code == 422
    error = refused.json()["error"]
    assert error["code"] == "sort_not_available"
    assert error["details"][0]["issue"] == "truncated"
    assert "scope=direct" in error["details"][0]["narrowing"]

    default = await client.get(url, params={"include": "all", "max_nodes": 2, "sort": "depth"})
    assert default.status_code == 200, "the traversal's own order stays available"


async def test_an_effective_cursor_goes_stale_when_the_membership_changes(
    session: AsyncSession, client: AsyncClient
) -> None:
    from sqlalchemy import delete

    from app.models.schema import membership_edges
    from tests.support.sorting_cases import D, seed_nested_groups

    await seed_nested_groups(session)
    url = f"/api/v1/groups/{D}3000/effective-members"
    params: dict[str, Any] = {"include": "all", "sort": "principal", "limit": 2}
    first = (await client.get(url, params=params)).json()
    cursor = first["page"]["next_cursor"]
    assert cursor

    again = await client.get(url, params={**params, "cursor": cursor})
    assert again.status_code == 200, "unchanged data continues"

    await session.execute(
        delete(membership_edges).where(membership_edges.c.member_key == D + "1600")
    )
    await session.commit()

    moved = await client.get(url, params={**params, "cursor": cursor})
    assert moved.status_code == 422
    assert moved.json()["error"]["details"][0]["issue"] == "stale"


async def test_ace_sort_orders_the_entries_inside_each_share_only(
    session: AsyncSession, client: AsyncClient
) -> None:
    from tests.support.sorting_cases import ALICE, seed_estate

    await seed_estate(session)
    url = f"/api/v1/principals/{ALICE}/shares"

    def entries(body: dict[str, Any]) -> dict[str, list[str]]:
        return {i["share_key"]: [a["ace_key"] for a in i["aces"]] for i in body["items"]}

    plain = (await client.get(url, params={"limit": 100})).json()
    flipped = (await client.get(url, params={"limit": 100, "ace_sort": "-order_index"})).json()

    assert [i["share_key"] for i in flipped["items"]] == [i["share_key"] for i in plain["items"]]
    assert flipped["page"]["total"] == plain["page"]["total"]
    two = [key for key, aces in entries(plain).items() if len(aces) == 2]
    assert two, "the seed has a share with two entries for this trustee"
    for key in two:
        assert entries(flipped)[key] == entries(plain)[key][::-1]

    refused = await client.get(url, params={"ace_sort": "nonsense"})
    assert refused.status_code == 422
    details = refused.json()["error"]["details"][0]
    assert (details["field"], details["issue"]) == ("ace_sort", "unknown_key")

    # ace_sort changes what a cursor means, so a cursor cannot cross it
    first = (await client.get(url, params={"limit": 1, "ace_sort": "-order_index"})).json()
    cursor = first["page"]["next_cursor"]
    moved = await client.get(url, params={"limit": 1, "cursor": cursor})
    assert moved.status_code == 422
    assert moved.json()["error"]["details"][0]["issue"] == "context"


# ------------------------------------------------------------- evaluate-all (cap and budget)


@pytest.fixture
def limited(db_settings: Any, database: Any) -> Any:
    """A client whose app has its own evaluate-all limits: the constants are never edited."""
    from contextlib import asynccontextmanager

    from httpx import ASGITransport

    from app.api.access import evaluate_all_limits
    from app.main import create_app
    from app.services.access import EvaluateAllLimits
    from tests.support.auth import auth_headers

    @asynccontextmanager
    async def build(cap: int, budget: float = 8.0) -> Any:
        app = create_app(db_settings)
        app.state.database = database
        app.dependency_overrides[evaluate_all_limits] = lambda: EvaluateAllLimits(cap, budget)
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
            headers=auth_headers(db_settings),
        ) as active:
            yield active

    return build


_ROUTES = (
    ("shares", "/api/v1/access/principals/{alice}/shares"),
    ("resources", "/api/v1/access/principals/{alice}/resources"),
    ("principals", "/api/v1/access/resources/%5C%5Calpha%5Cdata/principals"),
)


@pytest.mark.parametrize(("name", "template"), _ROUTES)
async def test_evaluate_all_at_cap_minus_one_cap_and_cap_plus_one(
    name: str, template: str, session: AsyncSession, limited: Any
) -> None:
    from tests.support.sorting_cases import ALICE, seed_access

    await seed_access(session)
    url = template.format(alice=ALICE)
    params = {"sort": "access", "members": "all"} if name == "principals" else {"sort": "access"}
    async with limited(10_000) as wide:
        everything = await wide.get(url, params={**params, "limit": 500})
    assert everything.status_code == 200, everything.text
    candidates = everything.json()["page"]["total"]
    assert candidates > 2

    for cap, allowed in ((candidates + 1, True), (candidates, True), (candidates - 1, False)):
        async with limited(cap) as client:
            response = await client.get(url, params={**params, "limit": 500})
        if allowed:
            assert response.status_code == 200, (cap, response.text)
            assert response.json()["page"]["total"] == candidates
            assert response.json()["page"]["total_kind"] in {"exact", "lower_bound"}
            continue
        assert response.status_code == 422, (cap, response.text)
        error = response.json()["error"]
        assert error["code"] == "sort_not_available"
        detail = error["details"][0]
        assert (detail["issue"], detail["limit"]) == ("candidate_limit", "cap")
        assert detail["cap"] == cap and detail["candidates"] == candidates
        assert detail["narrowing"], "the refusal suggests how to narrow the question"

    # a name key never needs the engine run first, so the cap does not touch it
    name_key = {"shares": "share", "resources": "resource", "principals": "identity"}[name]
    async with limited(1) as tight:
        ordered = await tight.get(url, params={**params, "sort": name_key, "limit": 500})
    assert ordered.status_code == 200, ordered.text
    assert ordered.json()["page"]["total"] == candidates


@pytest.mark.parametrize(("name", "template"), _ROUTES)
async def test_the_time_budget_refuses_instead_of_returning_a_partial_order(
    name: str, template: str, session: AsyncSession, limited: Any
) -> None:
    from tests.support.sorting_cases import ALICE, seed_access

    await seed_access(session)
    async with limited(10_000, budget=0.0) as client:
        response = await client.get(
            template.format(alice=ALICE), params={"sort": "rights", "members": "all"}
        )
    assert response.status_code == 422, response.text
    detail = response.json()["error"]["details"][0]
    assert (detail["issue"], detail["limit"]) == ("candidate_limit", "time_budget")
    assert detail["budget_seconds"] == 0.0


async def test_an_evaluated_cursor_goes_stale_when_a_candidate_goes_away(
    session: AsyncSession, client: AsyncClient
) -> None:
    from sqlalchemy import delete

    from app.models.schema import smb_share_aces
    from tests.support.sorting_cases import ALICE, seed_access

    await seed_access(session)
    url = f"/api/v1/access/principals/{ALICE}/shares"
    first = (await client.get(url, params={"sort": "rights", "limit": 2})).json()
    cursor = first["page"]["next_cursor"]
    assert cursor
    again = await client.get(url, params={"sort": "rights", "limit": 2, "cursor": cursor})
    assert again.status_code == 200

    await session.execute(
        delete(smb_share_aces).where(
            smb_share_aces.c.share_key == "alpha|archive", smb_share_aces.c.trustee_key == ALICE
        )
    )
    await session.commit()

    moved = await client.get(url, params={"sort": "rights", "limit": 2, "cursor": cursor})
    assert moved.status_code == 422
    assert moved.json()["error"]["details"][0]["issue"] == "stale"
