"""Lane B3: evaluate-all narrowing and cap, degree-count sorts, bounded refusal, duplicate shares,
substring search. One file, one seeded estate (``seed_access``), real PostgreSQL."""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import insert, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.access import evaluate_all_limits
from app.auth.roles import Role
from app.config import Settings
from app.db import Database
from app.main import create_app
from app.models.current import current_principals
from app.models.schema import (
    ReferenceKind,
    membership_edges,
    object_versions,
    principal_references,
    principals,
    smb_share_aces,
)
from app.repositories.membership import _DIRECT_GROUPS, _DIRECT_MEMBERS
from app.services.access import (
    EVALUATE_ALL_BUDGET_SECONDS,
    EVALUATE_ALL_CAP,
    EvaluateAllLimits,
)
from tests.support.auth import auth_headers
from tests.support.sorting_cases import (
    ALICE,
    D,
    _principal,
    observed,
    seed_access,
    seed_principals,
)

pytestmark = pytest.mark.smoke

RESOURCES = f"/api/v1/access/principals/{ALICE}/resources"
SHARES = f"/api/v1/access/principals/{ALICE}/shares"
RESOURCE_PRINCIPALS = "/api/v1/access/resources/%5C%5Calpha%5Cdata/principals"


@pytest.fixture
def limited(db_settings: Settings, database: Database) -> Any:
    """A client whose app has its own evaluate-all limits: the constants are never edited."""

    @asynccontextmanager
    async def build(cap: int, budget: float = 8.0) -> AsyncIterator[AsyncClient]:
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


def _detail(response: Any) -> dict[str, Any]:
    detail: dict[str, Any] = response.json()["error"]["details"][0]
    return detail


# ------------------------------------------------------------------ S-R1: the cap


def test_the_shipped_cap_is_five_thousand_and_the_budget_is_unchanged() -> None:
    assert EVALUATE_ALL_CAP == 5000
    assert EVALUATE_ALL_BUDGET_SECONDS == 8.0
    assert EvaluateAllLimits() == EvaluateAllLimits(cap=5000, budget_seconds=8.0)


# ------------------------------------------------------------------ S-R5: narrowing


async def test_a_resource_narrowing_lowers_the_count_the_cap_sees(
    session: AsyncSession, limited: Any
) -> None:
    await seed_access(session)
    params = {"sort": "access", "limit": 500}
    async with limited(10_000) as wide:
        everything = (await wide.get(RESOURCES, params=params)).json()
        narrowed = (
            await wide.get(RESOURCES, params={**params, "path_prefix": "\\\\alpha\\data\\d3"})
        ).json()
    total, count = everything["page"]["total"], narrowed["page"]["total"]
    assert 0 < count < total
    assert [i["resource"]["key"] for i in narrowed["items"]] == ["\\\\alpha\\data\\d3"]

    async with limited(count) as tight:
        refused = await tight.get(RESOURCES, params=params)
        succeeds = await tight.get(
            RESOURCES, params={**params, "path_prefix": "\\\\alpha\\data\\d3"}
        )
    assert refused.status_code == 422, refused.text
    refusal = _detail(refused)
    assert (refusal["issue"], refusal["limit"], refusal["candidates"]) == (
        "candidate_limit",
        "cap",
        total,
    )
    # the refusal names only narrowing this route has
    text = " ".join(refusal["narrowing"])
    assert "server=" in text and "path_prefix=" in text and "share=" not in text
    assert succeeds.status_code == 200, succeeds.text
    assert succeeds.json()["page"]["total"] == count


async def test_a_share_narrowing_lowers_the_count_the_cap_sees(
    session: AsyncSession, limited: Any
) -> None:
    await seed_access(session)
    params = {"sort": "access", "limit": 500}
    async with limited(10_000) as wide:
        total = (await wide.get(SHARES, params=params)).json()["page"]["total"]
        one = (await wide.get(SHARES, params={**params, "server": "ALPHA", "share": "ARCH"})).json()
    assert one["page"]["total"] == 1 < total
    assert [i["share"]["key"] for i in one["items"]] == ["alpha|archive"]

    async with limited(1) as tight:
        refused = await tight.get(SHARES, params=params)
        succeeds = await tight.get(SHARES, params={**params, "server": "alpha", "share": "arch"})
    assert refused.status_code == 422
    text = " ".join(_detail(refused)["narrowing"])
    assert "server=" in text and "share=" in text and "path_prefix=" not in text
    assert succeeds.status_code == 200, succeeds.text


@pytest.mark.parametrize("url", [RESOURCES, SHARES])
async def test_server_narrows_by_name_in_either_case(
    client: AsyncClient, session: Any, url: str
) -> None:
    await seed_access(session)
    everything = (await client.get(url, params={"limit": 500})).json()["page"]["total"]
    alpha = (await client.get(url, params={"limit": 500, "server": " Alpha "})).json()
    nothing = (await client.get(url, params={"limit": 500, "server": "no-such"})).json()
    assert 0 < alpha["page"]["total"] <= everything
    assert (nothing["items"], nothing["page"]["total"]) == ([], 0)


async def test_a_path_prefix_is_a_directory_tree_not_a_string_prefix(
    client: AsyncClient, session: Any
) -> None:
    await seed_access(session)

    def keys(body: dict[str, Any]) -> list[str]:
        return [i["resource"]["key"] for i in body["items"]]

    exact = (await client.get(RESOURCES, params={"path_prefix": "\\\\alpha\\data"})).json()
    spelled = (await client.get(RESOURCES, params={"path_prefix": "//ALPHA/Data/"})).json()
    partial = (await client.get(RESOURCES, params={"path_prefix": "\\\\alpha\\dat"})).json()
    assert keys(exact) == keys(spelled) and "\\\\alpha\\data\\d3" in keys(exact)
    assert partial["items"] == []
    other_server = (
        await client.get(RESOURCES, params={"path_prefix": "\\\\alpha\\data", "server": "bravo"})
    ).json()
    assert other_server["items"] == []


@pytest.mark.parametrize(
    ("url", "name", "value"),
    [
        (RESOURCES, "server", ""),
        (RESOURCES, "server", "   "),
        (RESOURCES, "server", "a\\b"),
        (RESOURCES, "server", "a|b"),
        (RESOURCES, "server", ".."),
        (RESOURCES, "server", "x" * 256),
        (RESOURCES, "path_prefix", "alpha"),
        (RESOURCES, "path_prefix", "\\\\alpha"),
        (RESOURCES, "path_prefix", "\\\\alpha\\data\\.."),
        (RESOURCES, "path_prefix", "\\\\alpha\\da|ta"),
        (RESOURCES, "path_prefix", "x" * 1025),
        (SHARES, "server", "a/b"),
        (SHARES, "share", ""),
        (SHARES, "share", "a|b"),
        (SHARES, "share", "a\\b"),
        (SHARES, "share", "x" * 256),
    ],
)
async def test_a_bad_narrowing_is_a_422(
    client: AsyncClient, url: str, name: str, value: str
) -> None:
    response = await client.get(url, params={name: value})
    assert response.status_code == 422, response.text


@pytest.mark.parametrize(
    ("url", "narrow", "sort"),
    [
        (RESOURCES, {"server": "alpha"}, "resource"),
        (RESOURCES, {"server": "alpha"}, "access"),
        (RESOURCES, {"path_prefix": "\\\\alpha\\data"}, "resource"),
        (SHARES, {"server": "alpha"}, "share"),
        (SHARES, {"share": "d"}, "access"),
    ],
)
async def test_a_narrowed_cursor_is_refused_without_the_narrowing(
    session: AsyncSession, client: AsyncClient, url: str, narrow: dict[str, str], sort: str
) -> None:
    await seed_access(session)
    page = (await client.get(url, params={"sort": sort, "limit": 1, **narrow})).json()["page"]
    cursor = page["next_cursor"]
    assert cursor, "the narrowed list has more than one row"

    same = await client.get(url, params={"sort": sort, "limit": 1, "cursor": cursor, **narrow})
    assert same.status_code == 200, same.text
    elsewhere = {"server": "bravo", "path_prefix": "\\\\alpha\\data\\d3", "share": "zz"}
    for other in ({}, {name: elsewhere[name] for name in narrow}):
        moved = await client.get(url, params={"sort": sort, "limit": 1, "cursor": cursor, **other})
        assert moved.status_code == 422, moved.text
        # The shared InvalidCursor path every list uses: code invalid_cursor, reason context.
        assert moved.json()["error"]["code"] == "invalid_cursor"
        assert (_detail(moved)["field"], _detail(moved)["issue"]) == ("cursor", "context")


@pytest.mark.parametrize("url", [RESOURCES, SHARES])
async def test_narrowing_does_not_change_who_may_ask(
    session: AsyncSession,
    anonymous_client: AsyncClient,
    client_as: Callable[..., AbstractAsyncContextManager[AsyncClient]],
    client: AsyncClient,
    url: str,
) -> None:
    await seed_access(session)
    narrow = {"server": "alpha", "sort": "access"}
    assert (await anonymous_client.get(url, params=narrow)).status_code == 401
    async with client_as() as nobody:  # a valid token holding no role
        assert (await nobody.get(url, params=narrow)).status_code == 403
    async with client_as(Role.VIEWER) as viewer:
        assert (await viewer.get(url, params=narrow)).status_code == 200
    assert (await client.get(url, params=narrow)).status_code == 200


async def test_without_a_narrowing_the_rows_and_cursors_are_what_they_were(
    session: AsyncSession, client: AsyncClient
) -> None:
    """A narrowing joins the cursor digest only when it is given."""
    await seed_access(session)
    plain = (await client.get(RESOURCES, params={"limit": 1})).json()["page"]["next_cursor"]
    explicit_none = (await client.get(RESOURCES, params={"limit": 1})).json()["page"]["next_cursor"]
    assert plain == explicit_none
    assert (await client.get(RESOURCES, params={"limit": 1, "cursor": plain})).status_code == 200


# ------------------------------------------------------------------ S-R2: degree-count sorts


async def _tombstone_an_edge(session: AsyncSession) -> None:
    """Close one membership edge the way a reconciled scan does: an open "not present" version."""
    now = dt.datetime(2026, 1, 1, tzinfo=dt.UTC)
    await session.execute(
        insert(object_versions).values(
            object_kind="membership_edge",
            object_key=f"{D}3000->{D}512|directory_group_member",
            is_present=False,
            state=None,
            state_hash=None,
            valid_from=now,
            last_seen_at=now,
            valid_to=None,
            close_reason=None,
            opened_by_run_id=uuid.UUID(int=7),
            last_seen_run_id=uuid.UUID(int=7),
            closed_by_run_id=None,
            created_at=now,
            updated_at=now,
        )
    )
    await session.commit()


@pytest.mark.parametrize("kind", ["users", "groups"])
@pytest.mark.parametrize("key", ["direct_group_count", "direct_member_count"])
@pytest.mark.parametrize("descending", [False, True])
async def test_a_degree_sort_is_the_correlated_count_in_the_same_order(
    session: AsyncSession, client: AsyncClient, kind: str, key: str, descending: bool
) -> None:
    """The set-based sort must order exactly as the per-row count did: same values (a closed
    edge is not counted, a principal on no edge counts zero), the record key last in the sort's
    direction, and a cursor walk that repeats and skips nothing."""
    await seed_principals(session)
    await _tombstone_an_edge(session)

    expression = _DIRECT_GROUPS if key == "direct_group_count" else _DIRECT_MEMBERS
    kinds = (
        ["user", "managed_service_account"] if kind == "users" else ["domain_group", "local_group"]
    )

    def direction(column: Any) -> Any:
        return column.desc() if descending else column.asc()

    reference = (
        await session.execute(
            select(
                current_principals.c.principal_key,
                _DIRECT_MEMBERS,
                _DIRECT_GROUPS,
            )
            .where(current_principals.c.principal_kind.in_(kinds))
            .order_by(direction(expression), direction(current_principals.c.principal_key))
        )
    ).all()
    expected = [(row[0], row[1], row[2]) for row in reference]
    assert len({count for _, count, _ in expected} | {count for _, _, count in expected}) > 1

    token = ("-" if descending else "") + key
    for page_size in (500, 2):
        walked: list[tuple[str, int, int]] = []
        cursor: str | None = None
        while True:
            params: dict[str, Any] = {"kind": kind, "sort": token, "limit": page_size}
            if cursor:
                params["cursor"] = cursor
            body = (await client.get("/api/v1/principals", params=params)).json()
            walked += [
                (i["key"], i["direct_member_count"], i["direct_group_count"]) for i in body["items"]
            ]
            cursor = body["page"]["next_cursor"]
            if cursor is None:
                break
        assert walked == expected, (kind, token, page_size)

    # the closed edge is not counted: Bob (512) is no longer a member of Finance (3000)
    counts = {key_: (members, groups) for key_, members, groups in expected}
    if kind == "users":
        assert counts[D + "512"] == (0, 0)
    else:
        assert counts[D + "3000"][0] == 2


async def test_a_principal_on_no_edge_sorts_as_zero_in_both_degree_keys(
    session: AsyncSession, client: AsyncClient
) -> None:
    await seed_principals(session)
    await session.execute(insert(principals), [_principal(D + "9000", "user", 9)])
    await session.commit()
    for token, key in (
        ("direct_group_count", "direct_group_count"),
        ("direct_member_count", "direct_member_count"),
    ):
        body = (
            await client.get(
                "/api/v1/principals", params={"kind": "users", "sort": token, "limit": 100}
            )
        ).json()
        first = body["items"][0]
        assert first[key] == 0, token


# ------------------------------------------------------------------ S-R3: bounded refusal


async def _seed_many_members(session: AsyncSession, groups: int, per_group: int) -> int:
    """Hang ``groups`` subgroups of ``per_group`` users each under Finance (3000), and name
    Finance on the share ACL of ``alpha|data`` so that ``\\\\alpha\\data`` expands it. Returns
    the users added."""
    await session.execute(
        insert(smb_share_aces).values(
            ace_key="alpha|data|finance|allow|read",
            share_key="alpha|data",
            trustee_sid=D + "3000",
            trustee_key=D + "3000",
            ace_type="allow",
            access_mask=None,
            permission="read",
            right_token="read",
            order_index=20,
            **observed(),
        )
    )
    rows: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []

    def edge(group: str, member: str) -> dict[str, Any]:
        return {
            "edge_key": f"{group}->{member}|directory_group_member",
            "group_key": group,
            "member_key": member,
            "group_sid": group,
            "member_sid": member,
            "edge_kind": "directory_group_member",
            "host_key": None,
            "member_kind": None,
            "is_foreign_security_principal": False,
            **observed(len(edges)),
        }

    for g in range(groups):
        group = f"{D}5{g:03d}"
        rows.append(_principal(group, "domain_group", 1, display_name=f"sub{g}"))
        edges.append(edge(D + "3000", group))
        for u in range(per_group):
            user = f"{D}6{g:03d}{u:02d}"
            rows.append(_principal(user, "user", 1, display_name=f"user {g} {u}"))
            edges.append(edge(group, user))
    await session.execute(insert(principals), rows)
    await session.execute(insert(membership_edges), edges)
    await session.commit()
    return groups * per_group


async def test_the_refusal_stops_counting_at_cap_plus_one(
    session: AsyncSession, limited: Any
) -> None:
    await seed_access(session)
    added = await _seed_many_members(session, groups=20, per_group=5)
    params = {"sort": "access", "members": "all", "limit": 500}
    async with limited(10_000) as wide:
        total = (await wide.get(RESOURCE_PRINCIPALS, params=params)).json()["page"]["total"]
    assert total > added

    for cap in (30, 60, total - 1):
        async with limited(cap) as tight:
            response = await tight.get(RESOURCE_PRINCIPALS, params=params)
        assert response.status_code == 422, (cap, response.text)
        detail = _detail(response)
        assert (detail["issue"], detail["limit"], detail["cap"]) == ("candidate_limit", "cap", cap)
        assert detail["candidates"] == cap + 1, "counting stopped at cap + 1"
        assert detail["candidates_exact"] is False
        assert detail["narrowing"] == [
            "a name key (sort=key, sort=identity or sort=through)",
            "members=users",
        ]
    # a name key is never refused
    async with limited(1) as tightest:
        by_name = await tightest.get(RESOURCE_PRINCIPALS, params={**params, "sort": "identity"})
    assert by_name.status_code == 200


async def test_an_answer_at_or_under_the_cap_is_the_same_whatever_the_cap(
    session: AsyncSession, limited: Any
) -> None:
    """Bounding the count must not change an answer that is not refused."""
    await seed_access(session)
    await _seed_many_members(session, groups=20, per_group=5)
    base = {"members": "all", "limit": 40}
    async with limited(10_000) as wide:
        total = (await wide.get(RESOURCE_PRINCIPALS, params=base)).json()["page"]["total"]
        reference = {}
        for sort in ("access", "-rights", "certainty", "layer", "identity", "-key", None):
            params = {**base, **({"sort": sort} if sort else {})}
            first = await wide.get(RESOURCE_PRINCIPALS, params=params)
            second = await wide.get(
                RESOURCE_PRINCIPALS,
                params={**params, "cursor": first.json()["page"]["next_cursor"]},
            )
            reference[sort] = (first.json(), second.json())
    for cap in (total, total + 1):
        async with limited(cap) as bounded:
            for sort, (first_ref, second_ref) in reference.items():
                params = {**base, **({"sort": sort} if sort else {})}
                first = await bounded.get(RESOURCE_PRINCIPALS, params=params)
                assert first.json() == first_ref, (cap, sort)
                second = await bounded.get(
                    RESOURCE_PRINCIPALS,
                    params={**params, "cursor": first.json()["page"]["next_cursor"]},
                )
                assert second.json() == second_ref, (cap, sort)


async def test_a_request_s_own_node_bound_below_the_cap_still_answers(
    session: AsyncSession, limited: Any
) -> None:
    """A caller who bounds the traversal below the cap gets the (truncated, labelled) answer it
    always got, not a refusal made from nodes that traversal would never have returned."""
    await seed_access(session)
    await _seed_many_members(session, groups=20, per_group=5)
    async with limited(50) as client:
        response = await client.get(
            RESOURCE_PRINCIPALS,
            params={"sort": "access", "members": "all", "max_nodes": 10, "limit": 100},
        )
    assert response.status_code == 200, response.text
    assert response.json()["page"]["total"] <= 50


# ------------------------------------------------------------------ S-R4: duplicate shares


async def test_a_share_named_by_two_of_the_principals_groups_is_listed_once(
    session: AsyncSession, client: AsyncClient
) -> None:
    await seed_access(session)
    before = (await client.get(SHARES, params={"limit": 500})).json()
    keys_before = [i["share"]["key"] for i in before["items"]]
    assert len(keys_before) == len(set(keys_before)), "the seed has no duplicate to begin with"

    # Alice is in Finance (3000) and admins (3001); name both on alpha|data, where she is
    # already named herself: three references to one share.
    extra = [(D + "3000", "change"), (D + "3001", "read")]
    await session.execute(
        insert(smb_share_aces),
        [
            {
                "ace_key": f"alpha|data|{trustee.casefold()}|allow|{token}",
                "share_key": "alpha|data",
                "trustee_sid": trustee,
                "trustee_key": trustee,
                "ace_type": "allow",
                "access_mask": None,
                "permission": token,
                "right_token": token,
                "order_index": 10 + position,
                **observed(position),
            }
            for position, (trustee, token) in enumerate(extra)
        ],
    )
    await session.execute(
        insert(principal_references),
        [
            {
                "principal_key": trustee,
                "sid": trustee,
                "reference_kind": ReferenceKind.SMB_ACE.value,
                "reference_key": "alpha|data",
                **{
                    name: observed()[name]
                    for name in (
                        "first_observed_at",
                        "first_observed_run_id",
                        "last_observed_at",
                        "last_observed_run_id",
                        "created_at",
                        "updated_at",
                    )
                },
            }
            for trustee, _ in extra
        ],
    )
    await session.commit()

    by_name = (await client.get(SHARES, params={"limit": 500, "sort": "share"})).json()
    evaluated = (await client.get(SHARES, params={"limit": 500, "sort": "access"})).json()
    paged: list[dict[str, Any]] = []
    cursor: str | None = None
    while True:
        page = (
            await client.get(SHARES, params={"limit": 2, **({"cursor": cursor} if cursor else {})})
        ).json()
        paged += page["items"]
        cursor = page["page"]["next_cursor"]
        if cursor is None:
            break

    for body in (by_name, evaluated):
        keys = [i["share"]["key"] for i in body["items"]]
        assert len(keys) == len(set(keys)), keys
        assert body["page"]["total"] == len(set(keys)) == len(keys_before)
    paged_keys = [i["share"]["key"] for i in paged]
    assert paged_keys == [i["share"]["key"] for i in by_name["items"]]

    # The rows are what the engine says, once each: the same row from either path, and the
    # shares the extra ACEs did not touch are exactly as they were.
    rows = {i["share"]["key"]: i for i in by_name["items"]}
    assert rows == {i["share"]["key"]: i for i in evaluated["items"]}
    untouched = {i["share"]["key"]: i for i in before["items"] if i["share"]["key"] != "alpha|data"}
    assert {k: v for k, v in rows.items() if k != "alpha|data"} == untouched


# ------------------------------------------------------------------ S-R6: substring q


@pytest.mark.parametrize(
    ("q", "expected"),
    [
        ("lic", [ALICE]),  # inside display name "alice"
        ("ALI", [ALICE]),  # case-insensitive
        ("@x", [ALICE, D + "1500"]),  # inside a UPN
        ("1-2-3-15", [D + "1500"]),  # inside a SID
        ("%%", []),  # a wildcard in the term matches itself
        ("a_", []),
        ("\\\\", []),
        ("nope", []),
    ],
)
async def test_principals_q_is_a_case_insensitive_substring(
    session: AsyncSession, client: AsyncClient, q: str, expected: list[str]
) -> None:
    await seed_principals(session)
    body = (await client.get("/api/v1/principals", params={"kind": "users", "q": q})).json()
    assert sorted(i["key"] for i in body["items"]) == sorted(expected)
    assert body["page"]["total"] == len(expected)


@pytest.mark.parametrize("q", ["", "   ", "a", " a "])
async def test_principals_q_follows_the_two_character_rule_of_the_other_lists(
    client: AsyncClient, q: str
) -> None:
    response = await client.get("/api/v1/principals", params={"kind": "users", "q": q})
    assert response.status_code == 422, response.text


async def test_search_finds_a_name_inside_it_and_still_reads_a_path_from_its_start(
    session: AsyncSession, client: AsyncClient
) -> None:
    await seed_access(session)
    inside = (await client.get("/api/v1/search", params={"q": "lic"})).json()
    assert [p["principal_key"] for p in inside["identities"]] == [ALICE]
    assert "substring" in inside["interpretation"]
    shares = (await client.get("/api/v1/search", params={"q": "ackup"})).json()
    assert [s["share_key"] for s in shares["shares"]] == ["alpha|backup"]
    servers = (await client.get("/api/v1/search", params={"q": "lph"})).json()
    assert [s["server_key"] for s in servers["servers"]] == ["alpha"]
    # a UNC path is rooted: the middle of a path names nothing
    rooted = (await client.get("/api/v1/search", params={"q": "\\\\alpha\\dat"})).json()
    assert rooted["shares"] and not rooted["identities"]
    middle = (await client.get("/api/v1/search", params={"q": "\\\\lpha\\data"})).json()
    assert middle["directories"] == [] and middle["shares"] == []
