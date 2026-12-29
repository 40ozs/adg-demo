"""``/changes`` sorts within the window, counts it, and searches it.

Time streams the window and pages by position; every other key classifies the whole window
first (within the scan budget) and pages by offset over that complete order. Seeded through the
ingestion API, the same way the feed's other tests are.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Callable
from typing import Any

import pytest
from httpx import AsyncClient

from app.listing import SORT_ORDERS
from tests.db.test_changes_api import WINDOW, estate  # noqa: F401  (the fixture)

pytestmark = [pytest.mark.smoke, pytest.mark.usefixtures("estate")]

URL = "/api/v1/changes"
MEMORY_KEYS = ("object", "kind", "action", "significance", "severity", "direction", "rule")


def rank(order: str, value: str, *, skip_last: bool = False) -> int | None:
    names = SORT_ORDERS[order]
    index = names.index(value)
    return None if skip_last and index == len(names) - 1 else index


def value_of(key: str, change: dict[str, Any]) -> Any:
    readers: dict[str, Callable[[], Any]] = {
        "object": lambda: change["key"].casefold(),
        "kind": lambda: change["kind"],
        "action": lambda: rank("change_action", change["action"]),
        "significance": lambda: rank("change_significance", change["significance"], skip_last=True),
        "severity": lambda: rank("change_severity", change["severity"]),
        "direction": lambda: rank("change_direction", change["direction"], skip_last=True),
        "rule": lambda: min(change["rule_ids"]).casefold() if change["rule_ids"] else None,
        "at": lambda: change["at"],
    }
    return readers[key]()


async def everything(client: AsyncClient, **params: Any) -> list[dict[str, Any]]:
    response = await client.get(URL, params={**WINDOW, "limit": 500, **params})
    assert response.status_code == 200, response.text
    body = response.json()
    assert not body["page"]["has_more"]
    changes: list[dict[str, Any]] = body["changes"]
    return changes


async def walk(client: AsyncClient, **params: Any) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []
    cursor = None
    for _ in range(100):
        response = await client.get(
            URL, params={**WINDOW, "limit": 2, **params, **({"cursor": cursor} if cursor else {})}
        )
        assert response.status_code == 200, response.text
        body = response.json()
        seen.extend(body["changes"])
        cursor = body["page"]["next_cursor"]
        if not cursor:
            return seen
    raise AssertionError("the walk did not end")


def in_order(rows: list[dict[str, Any]], key: str, descending: bool) -> bool:
    values = [value_of(key, row) for row in rows]
    present = [v for v in values if v is not None]
    flags = [v is None for v in values]
    if flags != sorted(flags):  # a missing value is not last
        return False
    return present == sorted(present, reverse=descending)


@pytest.mark.parametrize("key", [*MEMORY_KEYS, "at"])
async def test_every_key_orders_the_window_in_both_directions(
    key: str,
    client: AsyncClient,
    estate: None,  # noqa: F811
) -> None:
    whole = {c["key"] + c["at"] for c in await everything(client, significance="security")}
    assert len(whole) >= 3, "the seed must give the sort something to order"
    for token in (key, f"-{key}"):
        params = {"sort": token, "significance": ["security", "metadata", "noise", "undetermined"]}
        rows = await everything(client, **params)
        assert in_order(rows, key, token.startswith("-")), (token, [value_of(key, r) for r in rows])
        walked = await walk(client, **params)
        assert [(r["key"], r["at"], r["action"]) for r in walked] == [
            (r["key"], r["at"], r["action"]) for r in rows
        ], f"{token}: paging is not stable"


async def test_a_total_is_stated_and_matches_the_window(
    client: AsyncClient,
    estate: None,  # noqa: F811
) -> None:
    for token in ("-at", "at", "object", "-severity"):
        body = (await client.get(URL, params={**WINDOW, "sort": token, "limit": 1})).json()
        rows = await everything(client, sort=token)
        assert body["page"]["total"] == len(rows), token
        assert body["page"]["total_kind"] == "exact", token


async def test_q_filters_the_window_and_is_part_of_the_cursor(
    client: AsyncClient,
    estate: None,  # noqa: F811
) -> None:
    every = await everything(client, sort="object")
    term = every[0]["key"][2:6]
    for token in ("-at", "object"):
        rows = await everything(client, sort=token, q=term)
        assert rows and len(rows) <= len(every)
        for row in rows:
            haystack = " ".join(
                [
                    row["key"],
                    row["subject"].get("container_key") or "",
                    row["subject"].get("related_key") or "",
                    *row["rule_ids"],
                    *row["reasons"],
                ]
            ).casefold()
            assert term.casefold() in haystack
        first = (
            await client.get(URL, params={**WINDOW, "sort": token, "q": term, "limit": 1})
        ).json()
        cursor = first["page"]["next_cursor"]
        if cursor:
            other = await client.get(
                URL, params={**WINDOW, "sort": token, "q": term + "x", "limit": 1, "cursor": cursor}
            )
            assert other.status_code == 422
            assert other.json()["error"]["details"][0]["issue"] == "context"
    short = await client.get(URL, params={**WINDOW, "q": "a"})
    assert short.status_code == 422


async def test_a_window_too_large_to_classify_refuses_a_value_sort_and_still_streams(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("app.changes.service.SCAN_BUDGET", 1)
    refused = await client.get(URL, params={**WINDOW, "sort": "severity"})
    assert refused.status_code == 422
    detail = refused.json()["error"]["details"][0]
    assert refused.json()["error"]["code"] == "sort_not_available"
    assert detail["issue"] == "window_too_large"
    assert detail["scan_budget"] == 1
    assert "sort=-at" in detail["narrowing"]
    for token in ("at", "-at"):
        assert (await client.get(URL, params={**WINDOW, "sort": token})).status_code == 200


async def test_the_cursor_is_v2_and_an_old_one_is_refused(
    client: AsyncClient,
    estate: None,  # noqa: F811
) -> None:
    for token, expected in (("-at", {"v", "s", "c", "k"}), ("severity", {"v", "s", "c", "o", "b"})):
        first = (await client.get(URL, params={**WINDOW, "sort": token, "limit": 1})).json()
        cursor = first["page"]["next_cursor"]
        assert cursor, token
        payload = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        assert set(payload) == expected and payload["s"] == token
        old = base64.urlsafe_b64encode(json.dumps({"t": "k", "k": "x"}).encode()).decode()
        response = await client.get(
            URL, params={**WINDOW, "sort": token, "limit": 1, "cursor": old}
        )
        assert response.status_code == 422
        assert response.json()["error"]["details"][0]["issue"] == "format"
    unknown = await client.get(URL, params={**WINDOW, "sort": "nonsense"})
    assert unknown.status_code == 422
    assert unknown.json()["error"]["details"][0]["allowed_keys"] == ["at", *MEMORY_KEYS]
