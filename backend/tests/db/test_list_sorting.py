"""Server-side sorting and the v2 cursor, for every sortable list (D-ADG-1).

One generic qualification (``tests/support/sorting.py``) runs against each list's case
(``tests/support/sorting_cases.py``): every declared key, both directions, against a seeded
database whose rows include missing values and ties.
"""

from __future__ import annotations

import base64
import json

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.roles import Role
from app.listing import LISTINGS, MemoryListing
from tests.support.sorting import Case, expected_order, fetch, walk
from tests.support.sorting_cases import CASES

pytestmark = pytest.mark.smoke


@pytest.fixture(params=CASES, ids=lambda case: case.id)
async def case(request: pytest.FixtureRequest, session: AsyncSession) -> Case:
    chosen: Case = request.param
    await chosen.seed(session)
    return chosen


#: Lists whose rows need ingested history or are not paged, so the generic walk cannot seed
#: them; each has its own test of every key in both directions, missing values last, paging
#: stability and refusals: ``test_changes_sort.py`` and ``test_search_sort.py``.
COVERED_ELSEWHERE = {
    "changes.feed",
    "changes.window",
    "search.identities",
    "search.servers",
    "search.shares",
    "search.directories",
}


def test_every_declared_key_is_checked() -> None:
    """A key declared without a reader (or a list without a case) is not qualified."""
    assert {c.listing.id for c in CASES} | COVERED_ELSEWHERE == set(LISTINGS), (
        "every declared list needs a case"
    )
    assert not {c.listing.id for c in CASES} & COVERED_ELSEWHERE
    for c in CASES:
        assert set(c.values) == set(c.listing.sorts), c.id


async def test_every_key_in_both_directions_matches_the_independent_order(
    case: Case, client: AsyncClient
) -> None:
    failures: list[str] = []
    for name in case.listing.sort_names:
        for token in (name, f"-{name}"):
            single = await fetch(client, case, token, limit=200)
            rows = case.rows(single)
            got = [case.ident(row) for row in rows]
            want = expected_order(case, rows, token)
            if got != want:
                failures.append(f"{token}: server {got} != independent {want}")
                continue
            walked = await walk(client, case, token, limit=case.walk_limit)
            if walked != want:
                failures.append(f"{token}: walk {walked} != {want}")
            assert case.page(single)["total"] == len(rows)
            assert case.page(single)["total_kind"] == "exact"
    assert not failures, "\n".join(failures)


async def test_the_default_order_is_the_declared_default(case: Case, client: AsyncClient) -> None:
    # an engine-ordered list is reached only by naming a key, so its default is named
    body = await fetch(
        client, case, None if case.default_reachable else case.listing.default, limit=200
    )
    rows = case.rows(body)
    assert [case.ident(r) for r in rows] == expected_order(case, rows, case.listing.default)


async def test_missing_values_sort_last_in_both_directions(case: Case, client: AsyncClient) -> None:
    covered = 0
    for name in case.listing.sort_names:
        rows = case.rows(await fetch(client, case, name, limit=200))
        missing = [case.values[name](row) is None for row in rows]
        if not any(missing):
            continue
        covered += 1
        for token in (name, f"-{name}"):
            flags = [
                case.values[name](r) is None
                for r in case.rows(await fetch(client, case, token, limit=200))
            ]
            assert flags == sorted(flags), (token, "a missing value is not last")
    assert covered or not case.expects_missing


async def test_an_unknown_key_is_refused_with_the_allowed_keys(
    case: Case, client: AsyncClient
) -> None:
    for token in ("nonsense", "-nonsense", "severity;drop", "+" + case.listing.sort_names[0], ""):
        response = await client.get(case.url, params={**case.params, "sort": token})
        assert response.status_code == 422, token
        body = response.json()
        assert body["error"]["code"] == "invalid_sort", token
        assert body["error"]["details"][0]["allowed_keys"] == list(
            case.allowed or case.listing.sort_names
        )


def _in_memory(case: Case) -> bool:
    return isinstance(case.listing, MemoryListing)


async def _first_cursor(client: AsyncClient, case: Case, token: str | None = None) -> str:
    body = await fetch(client, case, token or case.listing.default, limit=2)
    cursor = case.page(body)["next_cursor"]
    assert cursor is not None, "the case must have more than two rows"
    assert isinstance(cursor, str)
    return cursor


def _edit(cursor: str, **changes: object) -> str:
    payload = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
    payload.update(changes)
    return base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")


async def _refused(client: AsyncClient, case: Case, cursor: str, token: str | None = None) -> str:
    params = {**case.params, "limit": 2, "cursor": cursor, "sort": token or case.listing.default}
    response = await client.get(case.url, params=params)
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["error"]["code"] == "invalid_cursor"
    reason: str = body["error"]["details"][0]["issue"]
    return reason


async def test_a_cursor_carries_no_column_value(case: Case, client: AsyncClient) -> None:
    for name in case.listing.sort_names:
        cursor = await _first_cursor(client, case, name)
        payload = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        # an in-memory list's cursor holds an offset and a digest of the ordering instead
        expected = {"v", "s", "c", "o", "b"} if _in_memory(case) else {"v", "s", "c", "k"}
        assert set(payload) == expected
        assert payload["v"] == 2 and payload["s"] == name


async def test_a_cursor_for_another_sort_or_filter_is_refused(
    case: Case, client: AsyncClient
) -> None:
    names = case.listing.sort_names
    cursor = await _first_cursor(client, case, names[0])
    assert await _refused(client, case, cursor, f"-{names[0]}") == "context"
    assert await _refused(client, case, cursor, names[-1]) == "context" if len(names) > 1 else True
    other = {**case.params, "limit": 2, "cursor": cursor, "sort": names[0]}
    other["q_unrelated"] = "x"  # an unknown name is ignored, so the digest must not change
    assert (await client.get(case.url, params=other)).status_code == 200
    for filter_name, value in case.other_filters:
        response = await client.get(
            case.url,
            params={
                **case.params,
                "limit": 2,
                "cursor": cursor,
                "sort": names[0],
                filter_name: value,
            },
        )
        assert response.status_code == 422, filter_name
        assert response.json()["error"]["details"][0]["issue"] == "context"


async def test_a_tampered_or_old_format_cursor_is_refused(case: Case, client: AsyncClient) -> None:
    cursor = await _first_cursor(client, case)
    assert await _refused(client, case, _edit(cursor, c="0" * 32)) == "context"
    assert await _refused(client, case, _edit(cursor, v=1)) == "format"
    assert await _refused(client, case, _edit(cursor, extra="x")) == "malformed"
    if _in_memory(case):
        for bad in ("2", 0, -1, True, 10**9, None):
            assert await _refused(client, case, _edit(cursor, o=bad)) == "malformed", bad
        assert await _refused(client, case, _edit(cursor, b="short")) == "malformed"
        assert await _refused(client, case, _edit(cursor, k="x")) == "malformed"
        reordered = {**json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))}
        del reordered["b"], reordered["o"]
        reordered["k"] = "x"
        forged = base64.urlsafe_b64encode(json.dumps(reordered).encode()).decode().rstrip("=")
        assert await _refused(client, case, forged) == "format", "a keyset cursor"
    else:
        assert await _refused(client, case, _edit(cursor, k=7)) == "malformed"
        assert await _refused(client, case, _edit(cursor, k="")) == "malformed"
        assert await _refused(client, case, _edit(cursor, k="x" * 600)) == "malformed"
    assert await _refused(client, case, "not-base64!!") == "malformed"
    assert (
        await _refused(client, case, base64.urlsafe_b64encode(b'{"t":"o","o":2}').decode())
        == "format"
    )
    assert await _refused(client, case, base64.urlsafe_b64encode(b"[1]").decode()) == "malformed"


async def test_a_cursor_whose_anchor_is_gone_is_refused_as_stale(
    case: Case, client: AsyncClient
) -> None:
    cursor = await _first_cursor(client, case)
    if _in_memory(case):
        # the basis digests the whole ordering: a cursor from other data no longer matches it
        forged = _edit(cursor, b="0" * 32)
    else:
        forged = _edit(
            cursor,
            k="0" * 8 if case.listing.parse_key is str else "00000000-0000-0000-0000-000000000000",
        )
    # the digest binds route, filters, sort and caller, not the anchor, so a well-formed
    # anchor (or basis) that names no readable row is the stale case
    assert await _refused(client, case, forged) == "stale"


async def test_a_cursor_issued_to_another_caller_is_refused(
    case: Case, client: AsyncClient, client_as: object
) -> None:
    cursor = await _first_cursor(client, case)
    async with client_as(Role.AUDITOR) as other:  # type: ignore[operator]
        assert await _refused(other, case, cursor) == "context"


async def test_a_cursor_issued_to_another_subject_with_the_same_roles_is_refused(
    case: Case, client: AsyncClient, client_as: object
) -> None:
    """The digest binds the subject itself, not only what the roles grant (PLAN section 1)."""
    cursor = await _first_cursor(client, case)  # the default caller is the admin account
    async with client_as(Role.ADMIN, username="someone-else") as other:  # type: ignore[operator]
        assert await _refused(other, case, cursor) == "context"


async def test_a_caller_without_the_capability_cannot_sort_or_page(
    case: Case, client_as: object, anonymous_client: AsyncClient
) -> None:
    async with client_as() as nobody:  # type: ignore[operator]
        for token in (case.listing.default, "nonsense"):
            assert (
                await nobody.get(case.url, params={**case.params, "sort": token})
            ).status_code == 403
    assert (
        await anonymous_client.get(case.url, params={"sort": case.listing.default})
    ).status_code == 401


async def test_a_cursor_is_bound_to_the_path_it_was_issued_for(
    session: AsyncSession, client: AsyncClient
) -> None:
    """A cursor from one server's shares replayed on another's is refused, not followed."""
    from tests.support.sorting_cases import SERVER_SHARES, seed_estate

    await seed_estate(session)
    first = (await client.get(SERVER_SHARES.url, params={"limit": 2})).json()
    cursor = first["page"]["next_cursor"]
    assert cursor

    elsewhere = await client.get("/api/v1/servers/bravo/shares", params={"cursor": cursor})

    assert elsewhere.status_code == 422
    assert elsewhere.json()["error"]["details"][0]["issue"] == "context"
