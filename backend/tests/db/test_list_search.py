"""Per-list search ``q`` (D-ADG-9): a case-insensitive substring over documented fields.

The oracle is independent of the SQL: the test reads every row of the unfiltered list and
filters it in Python over the documented fields, then compares the server's answer, in every
sort, walking by cursor. The documented fields are in ``i-adg/B/SEARCH-FIELDS.md``.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from tests.support.sorting_cases import seed_alerts, seed_estate, seed_findings

pytestmark = pytest.mark.smoke


@dataclass(frozen=True)
class SearchCase:
    id: str
    url: str
    seed: Callable[[AsyncSession], Any]
    rows: Callable[[dict[str, Any]], list[dict[str, Any]]]
    ident: Callable[[dict[str, Any]], str]
    #: The text of every documented field of a row (``None`` is absent).
    fields: Callable[[dict[str, Any]], list[str | None]]
    sort: str
    terms: tuple[str, ...]
    params: dict[str, Any]


def _finding_fields(row: dict[str, Any]) -> list[str | None]:
    subject = row["subject"]
    return [
        row["title"],
        row["rule_id"],
        subject["resource_key"],
        subject["share_key"],
        subject["principal_key"],
    ]


CASES = (
    SearchCase(
        id="findings",
        url="/api/v1/risks/findings",
        seed=seed_findings,
        rows=lambda body: body["items"],
        ident=lambda row: row["key"],
        fields=_finding_fields,
        sort="-first_detected_at",
        terms=("FS0", "S-1-5-21-1-2-3-11", "ACE", "|bravo", "broad"),
        params={"status": ["open", "resolved"]},
    ),
    SearchCase(
        id="alerts",
        url="/api/v1/alerts",
        seed=seed_alerts,
        rows=lambda body: body["items"],
        ident=lambda row: row["alert_key"],
        fields=lambda r: [
            r["summary"],
            r["watch_label"],
            r["trigger"],
            r["resource_key"],
            r["share_key"],
            r["principal_key"],
        ],
        sort="summary",
        terms=("finance", "SHARE1", "group_membership", "ADMINS", "summary"),
        params={},
    ),
    SearchCase(
        id="servers",
        url="/api/v1/servers",
        seed=seed_estate,
        rows=lambda body: body["items"],
        ident=lambda row: row["key"],
        fields=lambda r: [
            r["key"],
            r["name"],
            r["dns_host_name"],
            r["netbios_name"],
            r["operating_system"],
        ],
        sort="-name",
        terms=("WINDOWS SERVER 20", ".corp", "ravo", "ECHO"),
        params={},
    ),
    SearchCase(
        id="shares",
        url="/api/v1/servers/alpha/shares",
        seed=seed_estate,
        rows=lambda body: body["items"],
        ident=lambda row: row["key"],
        fields=lambda r: [r["name"], r["unc_path"], r["description"], r["local_path"]],
        sort="name",
        terms=("c$", "DATA", "alpha\\b", "files", "e:\\", "ar"),
        params={},
    ),
)


def _matches(case: SearchCase, row: dict[str, Any], term: str) -> bool:
    return any(term.casefold() in text.casefold() for text in case.fields(row) if text)


async def _walk(client: AsyncClient, case: SearchCase, params: dict[str, Any]) -> list[str]:
    seen: list[str] = []
    cursor = None
    for _ in range(100):
        query = {**case.params, **params, "limit": 2}
        if cursor:
            query["cursor"] = cursor
        response = await client.get(case.url, params=query)
        assert response.status_code == 200, response.text
        body = response.json()
        seen += [case.ident(row) for row in case.rows(body)]
        cursor = body["page"]["next_cursor"]
        if cursor is None:
            return seen
    raise AssertionError("a walk did not end")


@pytest.fixture(params=CASES, ids=lambda case: case.id)
async def search_case(request: pytest.FixtureRequest, session: AsyncSession) -> SearchCase:
    chosen: SearchCase = request.param
    await chosen.seed(session)
    return chosen


async def test_q_matches_exactly_the_documented_fields_in_every_sort(
    search_case: SearchCase, client: AsyncClient
) -> None:
    everything = await client.get(search_case.url, params={**search_case.params, "limit": 200})
    rows = search_case.rows(everything.json())
    assert len(rows) >= 4
    covered = 0
    for term in search_case.terms:
        want = {search_case.ident(r) for r in rows if _matches(search_case, r, term)}
        covered += bool(want)
        for sort in (search_case.sort, f"-{search_case.sort}".replace("--", "")):
            walked = await _walk(client, search_case, {"q": term, "sort": sort})
            assert set(walked) == want, (term, sort)
            assert len(walked) == len(set(walked)), "a walk repeated a row"
        body = (
            await client.get(
                search_case.url, params={**search_case.params, "q": term, "limit": 200}
            )
        ).json()
        assert body["page"]["total"] == len(want), term
        assert body["page"]["total_kind"] == "exact"
    assert covered >= 2, "the terms must match something, or the test proves nothing"


async def test_q_ignores_wildcards_and_case(search_case: SearchCase, client: AsyncClient) -> None:
    for term in ("%%", "__", "a%", "\\\\", "%_"):
        rows = (
            await client.get(
                search_case.url, params={**search_case.params, "q": term, "limit": 200}
            )
        ).json()
        everything = search_case.rows(
            (await client.get(search_case.url, params={**search_case.params, "limit": 200})).json()
        )
        want = {search_case.ident(r) for r in everything if _matches(search_case, r, term)}
        assert {search_case.ident(r) for r in search_case.rows(rows)} == want, term
    upper = await client.get(search_case.url, params={**search_case.params, "q": "ALPHA"})
    lower = await client.get(search_case.url, params={**search_case.params, "q": "alpha"})
    assert upper.status_code == lower.status_code == 200
    assert upper.json()["page"]["total"] == lower.json()["page"]["total"]


async def test_q_is_bounded_and_trimmed(search_case: SearchCase, client: AsyncClient) -> None:
    for term in ("a", "", "   ", " a ", "x" * 257):
        response = await client.get(search_case.url, params={**search_case.params, "q": term})
        assert response.status_code == 422, repr(term)
    padded = await client.get(search_case.url, params={**search_case.params, "q": "  ALPHA  "})
    exact = await client.get(search_case.url, params={**search_case.params, "q": "ALPHA"})
    assert padded.status_code == 200
    assert padded.json()["page"]["total"] == exact.json()["page"]["total"]
    longest = await client.get(search_case.url, params={**search_case.params, "q": "x" * 256})
    assert longest.status_code == 200


async def test_q_is_part_of_the_cursor_context(
    search_case: SearchCase, client: AsyncClient
) -> None:
    params = {**search_case.params, "limit": 1, "sort": search_case.sort}
    for term in (*search_case.terms, "s", "e"):
        first = (await client.get(search_case.url, params={**params, "q": term})).json()
        if first["page"]["next_cursor"]:
            break
    else:
        raise AssertionError("no term leaves a second page for this list")
    cursor = first["page"]["next_cursor"]
    other = await client.get(search_case.url, params={**params, "q": f"{term}x", "cursor": cursor})
    assert other.status_code == 422
    assert other.json()["error"]["details"][0]["issue"] == "context"
    without = await client.get(search_case.url, params={**params, "cursor": cursor})
    assert without.status_code == 422
    # the cursor carries no search text
    payload = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
    assert set(payload) == {"v", "s", "c", "k"}
    same = await client.get(search_case.url, params={**params, "q": term, "cursor": cursor})
    assert same.status_code == 200
