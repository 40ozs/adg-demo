"""``/search`` sorts every category before it cuts to the cap, and counts what it cut.

Seeded so that the first ten by name are not the last ten, and so the counts are known
exactly: 14 identities and 12 servers match ``sx``; 3 shares match ``sx``; one account is
visible only to a caller who may read identities.
"""

from __future__ import annotations

from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.roles import Capability
from app.domain.search import interpret_query
from app.models.schema import principals, servers, smb_shares
from app.services.search import SearchService
from tests.support.sorting_cases import _principal, observed

pytestmark = pytest.mark.smoke

IDENTITIES = 14
SERVERS = 12


@pytest.fixture
async def seeded(session: AsyncSession) -> None:
    await session.execute(
        insert(principals),
        [
            _principal(f"S-1-5-21-9-9-9-{1000 + n}", "user", n, display_name=f"sx{n:02d}")
            for n in range(1, IDENTITIES + 1)
        ],
    )
    await session.execute(
        insert(servers),
        [
            {
                "server_key": f"sx{n:02d}",
                "name": f"SX{n:02d}",
                "dns_host_name": None if n % 4 == 0 else f"sx{n:02d}.corp",
                "netbios_name": None,
                "computer_sid": None,
                "domain_sid": None,
                "is_domain_member": None,
                "operating_system": None,
                **observed(n),
            }
            for n in range(1, SERVERS + 1)
        ],
    )
    await session.execute(
        insert(smb_shares),
        [
            {
                "share_key": f"sx01|sx{n}",
                "server_key": "sx01",
                "name": f"sx{n}",
                "share_type": "disk",
                "local_path": None,
                "description": None,
                "concurrent_user_limit": None,
                "caching_mode": None,
                "is_special": False,
                **observed(n),
            }
            for n in range(1, 4)
        ],
    )
    await session.commit()


async def search(client: AsyncClient, **params: Any) -> dict[str, Any]:
    response = await client.get("/api/v1/search", params={"q": "sx", **params})
    assert response.status_code == 200, response.text
    body: dict[str, Any] = response.json()
    return body


def names(body: dict[str, Any], category: str, field: str) -> list[str]:
    return [item[field] for item in body[category]]


async def test_every_searched_category_states_its_exact_match_count(
    seeded: None, client: AsyncClient
) -> None:
    body = await search(client)

    assert body["match_counts"] == {
        "identities": {"match_count": IDENTITIES, "match_count_kind": "exact"},
        "servers": {"match_count": SERVERS, "match_count_kind": "exact"},
        "shares": {"match_count": 3, "match_count_kind": "exact"},
        "directories": {"match_count": 0, "match_count_kind": "exact"},
    }
    assert sorted(body["truncated"]) == ["identities", "servers"]
    assert len(body["identities"]) == len(body["servers"]) == body["limit_per_category"] == 10


async def test_the_sort_is_applied_before_the_cap(seeded: None, client: AsyncClient) -> None:
    """The ten shown are the first ten of the whole match set in the chosen order."""
    low = await search(client, sort="name")
    high = await search(client, sort="-name")

    assert names(low, "identities", "display_name") == [f"sx{n:02d}" for n in range(1, 11)]
    assert names(high, "identities", "display_name") == [
        f"sx{n:02d}" for n in range(IDENTITIES, 4, -1)
    ]
    assert names(high, "servers", "server_key") == [f"sx{n:02d}" for n in range(SERVERS, 2, -1)]
    # the counts do not depend on the order
    assert low["match_counts"] == high["match_counts"]


async def test_detail_sorts_missing_values_last_in_both_directions(
    seeded: None, client: AsyncClient
) -> None:
    for token in ("detail", "-detail"):
        body = await search(client, sort=token)
        dns = names(body, "servers", "dns_host_name")
        assert dns.count(None) == dns[dns.index(None) :].count(None), token  # type: ignore[arg-type]
    # the three servers without a DNS name sit after every named one
    ascending = names(await search(client, sort="detail"), "servers", "server_key")
    assert ascending[:9] == [f"sx{n:02d}" for n in (1, 2, 3, 5, 6, 7, 9, 10, 11)]


async def test_an_unknown_key_is_refused_with_the_allowed_keys(
    seeded: None, client: AsyncClient
) -> None:
    response = await client.get("/api/v1/search", params={"q": "sx", "sort": "nonsense"})

    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "invalid_sort"
    assert error["details"][0]["allowed_keys"] == ["name", "identifier", "detail"]


async def test_a_category_the_caller_may_not_search_is_neither_sorted_nor_counted(
    seeded: None, session: AsyncSession
) -> None:
    results = await SearchService(session, sort="-name").search(
        interpret_query("sx"), granted=frozenset({Capability.IDENTITIES_READ})
    )

    assert set(results.match_counts) == {"identities"}
    assert results.match_counts["identities"].count == IDENTITIES
    assert {item.category for item in results.skipped} == {"servers", "shares", "directories"}
    assert (len(results.servers), len(results.shares), len(results.directories)) == (0, 0, 0)
