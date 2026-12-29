r"""``GET /api/v1/directories`` (A-4): the current directory inventory as a sortable, paged list.

The generic qualification of every sort key (both directions, missing values last, a cursor walk
with no duplicate and no gap, the refusals) runs in ``test_list_sorting.py`` over the
``DIRECTORIES`` case. This file holds what is specific to the route: the filters, the shared
``q`` (a UNC path or server is the ``/search`` prefix predicate, any other term is a substring of
the path: A-R5), the count that must equal ``/search``, and who may read it.
"""

from __future__ import annotations

import base64
import json
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.resources import NtfsResourceSummary
from app.auth.roles import Role
from app.repositories.resources import DIRECTORIES
from tests.support.sorting_cases import DIRECTORY_ROWS, seed_directories

pytestmark = pytest.mark.smoke

URL = "/api/v1/directories"
ALL = sorted(row[0].casefold() for row in DIRECTORY_ROWS)


@pytest.fixture(autouse=True)
async def seeded(session: AsyncSession) -> None:
    await seed_directories(session)


async def keys(client: AsyncClient, **params: Any) -> list[str]:
    response = await client.get(URL, params={"limit": 500, **params})
    assert response.status_code == 200, response.text
    return [item["key"] for item in response.json()["items"]]


async def body(client: AsyncClient, **params: Any) -> dict[str, Any]:
    response = await client.get(URL, params=params)
    assert response.status_code == 200, response.text
    result: dict[str, Any] = response.json()
    return result


async def test_the_default_is_every_current_row_by_path_with_an_exact_total(
    client: AsyncClient,
) -> None:
    result = await body(client)
    assert [item["key"] for item in result["items"]] == ALL
    assert result["page"]["total"] == len(DIRECTORY_ROWS)
    assert result["page"]["total_kind"] == "exact"
    assert result["page"]["has_more"] is False
    # not interpreted, because there was no q
    assert result["query"] is result["interpreted_as"] is result["interpretation"] is None
    assert result["q_note"] is None


async def test_a_row_is_the_existing_summary_and_carries_no_access_decision(
    client: AsyncClient,
) -> None:
    for item in (await body(client))["items"]:
        assert set(item) == set(NtfsResourceSummary.model_fields)
        assert not {"access", "aces", "entries", "effective", "verdict", "rights"} & set(item)


async def test_the_filters_are_exact_matches_that_combine(client: AsyncClient) -> None:
    assert await keys(client, server="BRAVO") == [
        "\\\\bravo\\docs",
        "\\\\bravo\\docs\\d4",
    ]
    assert await keys(client, share="alpha|logs") == ["\\\\alpha\\logs"]
    # a share may be named by its key or by its UNC path, in any case
    assert await keys(client, share="\\\\ALPHA\\Logs") == ["\\\\alpha\\logs"]
    assert await keys(client, resource_kind="file") == [
        "\\\\alpha\\data\\proj\\b2",
        "\\\\bravo\\docs\\d4",
    ]
    boundary = {row[0].casefold() for row in DIRECTORY_ROWS if row[8]}
    assert set(await keys(client, acl_boundary="true")) == boundary
    assert set(await keys(client, acl_boundary="false")) == set(ALL) - boundary
    assert await keys(client, server="alpha", resource_kind="directory", acl_boundary="false") == [
        "\\\\alpha\\data\\c3",
        "\\\\alpha\\data\\proj\\a1",
    ]
    assert await keys(client, server="nowhere") == []
    result = await body(client, server="nowhere")
    assert result["page"]["total"] == 0 and result["page"]["total_kind"] == "exact"


async def test_the_total_follows_the_filters_not_the_page(client: AsyncClient) -> None:
    result = await body(client, server="alpha", limit=2)
    assert len(result["items"]) == 2 and result["page"]["has_more"] is True
    assert result["page"]["total"] == 6


@pytest.mark.parametrize(
    "params",
    [
        {"resource_kind": "symlink"},
        {"acl_boundary": "maybe"},
        {"server": "a\\b"},
        {"server": ""},
        {"share": "\\\\fs01\\finance\\reports"},  # a folder, not a share
        {"share": "fs01|a|b"},
        {"share": "fs01"},
        {"limit": 0},
        {"limit": 501},
    ],
)
async def test_a_malformed_filter_is_a_422_before_any_read(
    client: AsyncClient, params: dict[str, Any]
) -> None:
    response = await client.get(URL, params=params)
    assert response.status_code == 422, (params, response.text)
    assert "items" not in response.json()


@pytest.mark.parametrize(
    ("q", "ok"),
    [
        ("a", False),
        (" a ", False),  # trimmed first
        ("   ", False),
        ("", False),
        ("ab", True),
        (" ab ", True),
        ("a" * 256, True),
        ("a" * 257, False),
        (" " + "a" * 255, True),  # 256 characters on the wire, 255 after trimming
    ],
)
async def test_q_is_two_to_256_characters_after_trimming(
    client: AsyncClient, q: str, ok: bool
) -> None:
    response = await client.get(URL, params={"q": q})
    assert response.status_code == (200 if ok else 422), (q[:8], len(q), response.text[:200])


async def test_q_reads_a_path_or_a_server_as_a_prefix_of_the_case_folded_path(
    client: AsyncClient,
) -> None:
    under_data = [
        "\\\\alpha\\data",
        "\\\\alpha\\data\\c3",
        "\\\\alpha\\data\\proj",
        "\\\\alpha\\data\\proj\\a1",
        "\\\\alpha\\data\\proj\\b2",
    ]
    assert await keys(client, q="\\\\ALPHA\\Data") == under_data
    assert await keys(client, q="//alpha/data") == under_data  # the same canonical path
    assert await keys(client, q="\\\\alpha\\data\\proj\\") == under_data[2:]
    assert await keys(client, q="\\\\alpha\\data\\proj") == under_data[2:]
    # a server reads as "everything it publishes"
    assert await keys(client, q="\\\\bravo") == ["\\\\bravo\\docs", "\\\\bravo\\docs\\d4"]
    result = await body(client, q="\\\\bravo")
    assert result["interpreted_as"] == "server"
    assert result["interpretation"] == "Read as a server name (bravo)."
    assert result["q_note"] is None
    assert result["query"] == "\\\\bravo"
    # q combines with the filters (AND) and with sort and paging
    assert await keys(client, q="\\\\alpha", resource_kind="file") == ["\\\\alpha\\data\\proj\\b2"]
    assert await keys(client, q="\\\\alpha", sort="-declared_ace_count", limit=2) == [
        "\\\\alpha\\logs",
        "\\\\alpha\\data",
    ]


async def test_q_wildcards_match_themselves(client: AsyncClient) -> None:
    for term in ("\\\\alpha\\d_ta", "\\\\alpha\\d%", "\\\\alp%"):
        assert await keys(client, q=term) == [], term


async def test_a_name_is_a_case_insensitive_substring_of_the_path(client: AsyncClient) -> None:
    proj = ["\\\\alpha\\data\\proj", "\\\\alpha\\data\\proj\\a1", "\\\\alpha\\data\\proj\\b2"]
    data = ["\\\\alpha\\data", "\\\\alpha\\data\\c3", *proj]
    assert await keys(client, q="PROJ") == proj  # the path is stored as Proj
    assert await keys(client, q="proj") == proj
    assert await keys(client, q="data") == data  # not a prefix: /search finds none of these
    assert await keys(client, q="e5") == ["\\\\charlie\\media\\e5"]  # the two-character minimum
    assert await keys(client, q="  media  ") == ["\\\\charlie\\media", "\\\\charlie\\media\\e5"]
    assert await keys(client, q="\\data") == data  # a single backslash is a name, not a UNC path
    assert await keys(client, q="no-such-fragment") == []
    result = await body(client, q="proj")
    assert result["query"] == "proj"
    assert result["interpreted_as"] == "name"
    assert "substring of the directory path" in result["interpretation"]
    assert result["q_note"] is None  # a name now has an answer, so no "matches none" note
    assert result["page"]["total"] == 3 and result["page"]["total_kind"] == "exact"
    # it combines with the filters, sort and paging
    assert await keys(client, q="proj", resource_kind="file") == proj[2:]
    assert await keys(client, q="data", sort="-path", limit=2) == data[:-3:-1]
    assert (await body(client, q="data", limit=2))["page"]["total"] == 5


async def test_a_sid_is_read_as_a_name_and_matches_a_path_that_contains_it(
    client: AsyncClient, session: AsyncSession
) -> None:
    sid = "S-1-5-21-1-2-3-1104"
    result = await body(client, q=sid)
    assert result["items"] == [] and result["q_note"] is None
    assert result["interpreted_as"] == "name"
    await _insert_paths(session, [f"\\\\zulu\\{sid}"])
    assert await keys(client, q=sid) == [f"\\\\zulu\\{sid}".casefold()]


async def test_a_unc_path_or_server_is_never_a_substring(client: AsyncClient) -> None:
    # "data" is inside several paths, but "\\\\data" reads as the server data, which has none
    assert await keys(client, q="\\\\data") == []
    assert (await body(client, q="\\\\data"))["interpreted_as"] == "server"
    # a path that is a substring only (not a prefix) of another matches nothing
    assert await keys(client, q="\\\\data\\proj") == []
    assert (await body(client, q="\\\\alpha\\data\\proj"))["interpreted_as"] == "unc_path"


async def test_a_path_term_is_the_case_folded_prefix_not_a_substring_of_the_display_path(
    client: AsyncClient, session: AsyncSession
) -> None:
    # casefold("Straße") is "strasse" but lower() keeps "ß", so only the /search predicate (a prefix
    # of the case-folded key) finds it; for ASCII paths an ILIKE on the display path agrees.
    path = "\\\\zulu\\Straße\\Akten"
    await _insert_paths(session, [path])
    term = "\\\\ZULU\\STRASSE"
    listed = await body(client, q=term)
    searched = (await client.get("/api/v1/search", params={"q": term})).json()
    assert [item["key"] for item in listed["items"]] == [path.casefold()]
    assert listed["page"]["total"] == searched["match_counts"]["directories"]["match_count"] == 1


async def _insert_paths(session: AsyncSession, paths: list[str]) -> None:
    from sqlalchemy import insert

    from app.models.schema import ntfs_resources
    from tests.support.sorting_cases import observed

    await session.execute(
        insert(ntfs_resources),
        [
            {
                "resource_key": path.casefold(),
                "path": path,
                "server_key": "zulu",
                "share_key": "zulu|x",
                "dacl_present": True,
                "dacl_protected": False,
                "inheritance_enabled": True,
                "is_acl_boundary": False,
                "ace_count": 1,
                "resource_kind": "directory",
                **observed(n),
            }
            for n, path in enumerate(paths)
        ],
    )
    await session.commit()


async def test_a_names_wildcards_and_backslashes_match_themselves(
    client: AsyncClient, session: AsyncSession
) -> None:
    pct, under, plain, slash = (
        "\\\\zulu\\x\\50%_off",
        "\\\\zulu\\x\\500_off",
        "\\\\zulu\\x\\ab",
        "\\\\zulu\\x\\a\\b",
    )
    await _insert_paths(session, [pct, under, plain, slash])
    assert await keys(client, q="50%_") == [pct.casefold()]  # % is not "any text"
    assert await keys(client, q="0_o") == [under.casefold()]  # _ is not "any one character"
    assert await keys(client, q="50_") == []  # both rows would match if it were
    assert await keys(client, q="00_") == [under.casefold()]
    assert await keys(client, q="%_") == [pct.casefold()]
    assert await keys(client, q="x%") == []  # no path holds an x followed by a percent sign
    assert await keys(client, q="a\\b") == [slash.casefold()]  # not the "ab" of the other row
    assert await keys(client, q="_ff") == []
    assert await keys(client, q="\\_") == []


async def test_a_name_cursor_is_bound_to_its_term(client: AsyncClient) -> None:
    first = await body(client, q="data", limit=2)
    cursor = first["page"]["next_cursor"]
    assert cursor
    assert (
        await client.get(URL, params={"q": "DATA", "limit": 2, "cursor": cursor})
    ).status_code == 422
    assert (
        await client.get(URL, params={"q": " data ", "limit": 2, "cursor": cursor})
    ).status_code == 200
    for changed in (
        {"q": "proj"},  # another name
        {"q": "\\\\alpha"},  # a name read as a UNC server
        {},  # q dropped
        {"q": "data", "resource_kind": "directory"},
    ):
        response = await client.get(URL, params={"limit": 2, "cursor": cursor, **changed})
        assert _refused_reason(response) == "context", changed
    # and a cursor issued for a UNC term is refused under a name term
    unc = (await body(client, q="\\\\alpha", limit=2))["page"]["next_cursor"]
    response = await client.get(URL, params={"limit": 2, "cursor": unc, "q": "data"})
    assert _refused_reason(response) == "context"


async def test_a_name_walk_has_no_duplicate_and_no_gap(client: AsyncClient) -> None:
    for sort in ("path", "-declared_ace_count", "boundary_reason", "-owner_sid"):
        seen: list[str] = []
        cursor: str | None = None
        for _ in range(20):
            params: dict[str, Any] = {"q": "data", "limit": 2, "sort": sort}
            if cursor:
                params["cursor"] = cursor
            page = await body(client, **params)
            seen += [item["key"] for item in page["items"]]
            cursor = page["page"]["next_cursor"]
            assert page["page"]["total"] == 5
            if cursor is None:
                break
        assert len(seen) == len(set(seen)) == 5, sort


async def test_the_total_equals_the_search_count_for_the_same_term(client: AsyncClient) -> None:
    """For a UNC path or server, the same predicate: equal totals and the same reading. For any
    other term the list is a superset (A-R5): /search matches a directory only by prefix and
    finds none for a name, which the list answers by substring, so "View all" can only grow."""
    terms = [
        "\\\\alpha",
        "\\\\alpha\\data",
        "\\\\alpha\\data\\proj",
        "\\\\bravo\\docs\\d4",
        "\\\\charlie",
        "\\\\nowhere",
        "//alpha/logs",
        "\\\\alpha\\d_ta",
        "\\\\alpha\\data\\",
    ]
    names = ["data", "proj", "S-1-5-21-1-2-3-1104", "no-such-fragment"]
    compared = 0
    for term in terms:
        searched = (await client.get("/api/v1/search", params={"q": term})).json()
        listed = await body(client, q=term)
        count = searched["match_counts"]["directories"]
        # the same reading of the term, word for word
        assert listed["interpreted_as"] == searched["interpreted_as"], term
        assert listed["interpretation"] == searched["interpretation"], term
        assert listed["q_note"] is None, term
        if count["match_count_kind"] == "exact":
            assert listed["page"]["total"] == count["match_count"], term
            assert {item["key"] for item in listed["items"]} >= {
                hit["resource_key"] for hit in searched["directories"]
            }
            compared += 1
    assert compared == len(terms)
    for term in names:
        searched = (await client.get("/api/v1/search", params={"q": term})).json()
        listed = await body(client, q=term)
        count = searched["match_counts"]["directories"]
        assert listed["interpreted_as"] == "name", term
        assert count["match_count_kind"] == "exact" and count["match_count"] == 0, term
        assert listed["page"]["total"] >= count["match_count"], term
        assert {item["key"] for item in listed["items"]} >= {
            hit["resource_key"] for hit in searched["directories"]
        }
    # strictly more: a name /search cannot find as a directory has a list answer
    assert (await body(client, q="data"))["page"]["total"] == 5


async def test_search_and_the_list_share_one_population_past_the_search_cap(
    client: AsyncClient, session: AsyncSession
) -> None:
    """More than a search page of matches: search says truncated, the list holds them all."""
    from sqlalchemy import insert

    from app.models.schema import ntfs_resources
    from tests.support.sorting_cases import observed

    await session.execute(
        insert(ntfs_resources),
        [
            {
                "resource_key": f"\\\\zulu\\big\\n{n:03d}",
                "path": f"\\\\zulu\\big\\n{n:03d}",
                "server_key": "zulu",
                "share_key": "zulu|big",
                "dacl_present": True,
                "dacl_protected": False,
                "inheritance_enabled": True,
                "is_acl_boundary": False,
                "ace_count": 1,
                "resource_kind": "directory",
                **observed(n),
            }
            for n in range(25)
        ],
    )
    await session.commit()
    searched = (await client.get("/api/v1/search", params={"q": "\\\\zulu"})).json()
    assert searched["truncated"] == ["directories"]
    assert searched["match_counts"]["directories"] == {
        "match_count": 25,
        "match_count_kind": "exact",
    }
    listed = await body(client, q="\\\\zulu", limit=10)
    assert listed["page"]["total"] == 25 and listed["page"]["has_more"] is True
    assert len(await keys(client, q="\\\\zulu")) == 25


def _refused_reason(response: Any) -> str:
    assert response.status_code == 422, response.text
    error = response.json()["error"]
    assert error["code"] == "invalid_cursor"
    issue: str = error["details"][0]["issue"]
    return issue


async def test_a_cursor_is_refused_when_q_or_a_filter_changes(client: AsyncClient) -> None:
    first = await body(client, q="\\\\alpha", limit=2)
    cursor = first["page"]["next_cursor"]
    assert cursor
    same = await client.get(URL, params={"q": "\\\\alpha", "limit": 2, "cursor": cursor})
    assert same.status_code == 200
    # the digest carries the term as normalised, so spelling the same term differently is the same
    assert (
        await client.get(URL, params={"q": " \\\\alpha ", "limit": 2, "cursor": cursor})
    ).status_code == 200
    for changed in (
        {"q": "\\\\bravo"},
        {},  # q dropped
        {"q": "\\\\alpha", "server": "alpha"},
        {"q": "\\\\alpha", "share": "alpha|data"},
        {"q": "\\\\alpha", "acl_boundary": "true"},
        {"q": "\\\\alpha", "resource_kind": "directory"},
    ):
        response = await client.get(URL, params={"limit": 2, "cursor": cursor, **changed})
        assert _refused_reason(response) == "context", changed
    # and the other way round: a cursor from no q is refused under a q
    plain = (await body(client, limit=2))["page"]["next_cursor"]
    response = await client.get(URL, params={"limit": 2, "cursor": plain, "q": "\\\\alpha"})
    assert _refused_reason(response) == "context"


async def test_a_filtered_walk_has_no_duplicate_and_no_gap(client: AsyncClient) -> None:
    for sort in ("path", "-declared_ace_count", "boundary_reason", "-owner_sid"):
        seen: list[str] = []
        cursor: str | None = None
        for _ in range(20):
            params: dict[str, Any] = {"q": "\\\\alpha", "limit": 2, "sort": sort}
            if cursor:
                params["cursor"] = cursor
            page = await body(client, **params)
            seen += [item["key"] for item in page["items"]]
            cursor = page["page"]["next_cursor"]
            assert page["page"]["total"] == 6
            if cursor is None:
                break
        assert len(seen) == len(set(seen)) == 6, sort
        assert set(seen) == {key for key in ALL if key.startswith("\\\\alpha")}, sort


async def test_an_unknown_sort_is_invalid_sort_with_every_allowed_key(client: AsyncClient) -> None:
    response = await client.get(URL, params={"sort": "severity"})
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == "invalid_sort"
    assert error["details"][0]["allowed_keys"] == list(DIRECTORIES.sort_names)
    assert DIRECTORIES.default == "path"
    # every column of the row view is a sort key, under the field's own name (no more, no fewer)
    assert set(DIRECTORIES.sort_names) == set(NtfsResourceSummary.model_fields)
    assert len(DIRECTORIES.sort_names) == 19


async def test_a_cursor_names_a_directory_and_no_other_value(client: AsyncClient) -> None:
    cursor = (await body(client, limit=2, sort="-owner_sid"))["page"]["next_cursor"]
    payload = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
    assert set(payload) == {"v", "s", "c", "k"}
    assert payload["k"] in ALL


async def test_who_may_read_it(client: AsyncClient, client_as: Any) -> None:
    async with client_as(Role.VIEWER) as viewer:  # the narrowest role that holds resources:read
        assert (await viewer.get(URL)).status_code == 200
    async with client_as() as nobody:  # a session with no role: authenticated, no capability
        refused = await nobody.get(URL)
        assert refused.status_code == 403
        assert "items" not in refused.text


async def test_without_a_session_it_is_401(anonymous_client: AsyncClient) -> None:
    response = await anonymous_client.get(URL)
    assert response.status_code == 401
    assert "items" not in response.text
