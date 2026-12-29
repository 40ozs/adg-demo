r"""``GET /api/v1/shares`` (A-R4): the current shares of every server as a sortable, paged list.

Every sort key, both directions, a cursor walk and the refusals run in ``test_list_sorting.py``
over the ``ALL_SHARES`` case. This file holds what is specific to the route: ``q`` (the predicate
and interpretation of ``/search``'s shares category, with a count that must equal it), the
``server`` filter, the cursor binding to both, and who may read it.
"""

from __future__ import annotations

from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.resources import ShareSummary
from app.auth.roles import Role
from app.models.schema import smb_shares
from app.repositories.resources import SHARES
from tests.support.sorting_cases import observed, seed_estate

pytestmark = pytest.mark.smoke

URL = "/api/v1/shares"
ALL = [
    "alpha|archive",
    "alpha|backup",
    "alpha|c$",
    "alpha|data",
    "alpha|ipc$",
    "alpha|printers",
    "bravo|docs",
    "bravo|tools$",
    "charlie|admin$",
    "charlie|media",
    "echo|x",
]


@pytest.fixture(autouse=True)
async def seeded(session: AsyncSession) -> None:
    await seed_estate(session)


async def body(client: AsyncClient, **params: Any) -> dict[str, Any]:
    response = await client.get(URL, params={"limit": 500, **params})
    assert response.status_code == 200, response.text
    result: dict[str, Any] = response.json()
    return result


async def keys(client: AsyncClient, **params: Any) -> list[str]:
    return [item["key"] for item in (await body(client, **params))["items"]]


async def test_the_default_is_every_current_share_by_key_with_an_exact_total(
    client: AsyncClient,
) -> None:
    result = await body(client)
    assert [item["key"] for item in result["items"]] == ALL
    assert result["page"]["total"] == len(ALL) and result["page"]["total_kind"] == "exact"
    assert result["query"] is result["interpreted_as"] is result["interpretation"] is None
    assert result["q_note"] is None
    for item in result["items"]:
        assert set(item) == set(ShareSummary.model_fields)


async def test_the_sort_keys_are_the_row_fields(client: AsyncClient) -> None:
    assert set(SHARES.sort_names) == set(ShareSummary.model_fields)
    assert SHARES.default == "key"


async def test_the_server_filter_is_an_exact_match(client: AsyncClient) -> None:
    assert await keys(client, server="BRAVO") == ["bravo|docs", "bravo|tools$"]
    assert await keys(client, server="nowhere") == []
    result = await body(client, server="alpha", limit=2)
    assert result["page"]["total"] == 6 and result["page"]["has_more"] is True
    for bad in ({"server": "a\\b"}, {"server": ""}):
        assert (await client.get(URL, params=bad)).status_code == 422, bad


@pytest.mark.parametrize(
    ("q", "ok"),
    [("a", False), (" a ", False), ("   ", False), ("", False), ("ab", True), ("a" * 257, False)],
)
async def test_q_is_two_to_256_characters(client: AsyncClient, q: str, ok: bool) -> None:
    assert (await client.get(URL, params={"q": q})).status_code == (200 if ok else 422)


async def test_q_reads_a_name_a_server_or_a_share_as_search_does(client: AsyncClient) -> None:
    # a plain name: a case-insensitive substring of the share name
    assert await keys(client, q="ACK") == ["alpha|backup"]
    assert await keys(client, q="c$") == ["alpha|c$", "alpha|ipc$"]
    # a server: everything it publishes
    result = await body(client, q="\\\\bravo")
    assert [i["key"] for i in result["items"]] == ["bravo|docs", "bravo|tools$"]
    assert result["interpreted_as"] == "server"
    # a server and the start of a share name
    assert await keys(client, q="\\\\alpha\\ar") == ["alpha|archive"]
    # wildcards match themselves, and q combines with the server filter
    assert await keys(client, q="d_ta") == []
    assert await keys(client, q="d%") == []
    assert await keys(client, q="da", server="alpha") == ["alpha|data"]


async def test_a_sid_names_no_share_and_says_so(client: AsyncClient) -> None:
    result = await body(client, q="S-1-5-21-1-2-3-1104")
    assert result["items"] == [] and result["page"]["total"] == 0
    assert result["interpreted_as"] == "sid" and "matches none" in result["q_note"]


async def test_the_total_equals_the_search_count_for_the_same_term(client: AsyncClient) -> None:
    terms = [
        "ata",
        "ack",
        "s$",
        "docs",
        "\\\\alpha",
        "\\\\alpha\\d",
        "\\\\bravo\\docs",
        "\\\\nowhere",
        "nothing-like-this",
        "S-1-5-21-1-2-3-1104",
        "d_ta",
    ]
    for term in terms:
        searched = (await client.get("/api/v1/search", params={"q": term})).json()
        listed = await body(client, q=term)
        count = searched["match_counts"]["shares"]
        assert count["match_count_kind"] == "exact", term
        assert listed["page"]["total"] == count["match_count"], term
        assert listed["interpreted_as"] == searched["interpreted_as"], term
        assert listed["interpretation"] == searched["interpretation"], term
        assert {i["key"] for i in listed["items"]} == {h["share_key"] for h in searched["shares"]}


async def test_a_cursor_is_refused_when_q_or_the_server_changes(client: AsyncClient) -> None:
    cursor = (await body(client, q="in", limit=1))["page"]["next_cursor"]
    assert cursor
    assert (
        await client.get(URL, params={"q": "in", "limit": 1, "cursor": cursor})
    ).status_code == 200
    for changed in ({"q": "ad"}, {}, {"q": "in", "server": "alpha"}):
        response = await client.get(URL, params={"limit": 1, "cursor": cursor, **changed})
        assert response.status_code == 422, changed
        error = response.json()["error"]
        assert error["code"] == "invalid_cursor" and error["details"][0]["issue"] == "context"


async def test_an_unknown_sort_is_invalid_sort_with_every_allowed_key(client: AsyncClient) -> None:
    response = await client.get(URL, params={"sort": "severity"})
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "invalid_sort"
    assert error["details"][0]["allowed_keys"] == list(SHARES.sort_names)


async def test_who_may_read_it(
    client: AsyncClient, client_as: Any, anonymous_client: AsyncClient
) -> None:
    async with client_as(Role.VIEWER) as viewer:
        assert (await viewer.get(URL)).status_code == 200
    async with client_as() as nobody:
        refused = await nobody.get(URL)
        assert refused.status_code == 403 and "items" not in refused.text
    unauthenticated = await anonymous_client.get(URL)
    assert unauthenticated.status_code == 401 and "items" not in unauthenticated.text


async def test_a_server_share_term_is_a_name_prefix_and_a_plain_name_is_anywhere(
    client: AsyncClient, session: AsyncSession
) -> None:
    # No seeded share contains the term without starting with it, so a fork of q to "anywhere" for
    # every shape would pass the other tests; these two make the prefix and the substring differ.
    await session.execute(
        insert(smb_shares),
        [
            {
                "share_key": key,
                "server_key": "alpha",
                "name": key.partition("|")[2],
                "local_path": None,
                "share_type": "disk",
                "description": None,
                "concurrent_user_limit": None,
                "caching_mode": None,
                "is_special": False,
                **observed(n),
            }
            for n, key in enumerate(("alpha|zzfinzz", "alpha|finrep"))
        ],
    )
    await session.commit()
    assert await keys(client, q="\\\\alpha\\fin") == ["alpha|finrep"]
    assert {"alpha|finrep", "alpha|zzfinzz"} <= set(await keys(client, q="fin"))
    for term in ("\\\\alpha\\fin", "fin", "\\\\alpha"):
        searched = (await client.get("/api/v1/search", params={"q": term})).json()
        count = searched["match_counts"]["shares"]
        assert count["match_count_kind"] == "exact", term
        assert (await body(client, q=term))["page"]["total"] == count["match_count"], term
