r"""A-5: the ``DISTINCT`` behind a principal's share candidates merges nothing it should not.

``ResourceRepository._share_source`` selects ``DISTINCT principal_references.reference_key``: the
**share key** (``server|name``, case-folded) and no other column. So one share reached through
two groups collapses to one candidate, and nothing else can: two shares that merely share a
*name* have different keys (the server is part of it), two shares reached by different groups are
different keys, and a share's ACL is not part of the key at all, so a different ACL context can
neither merge two shares nor be lost from one.

What the collapse must not cost: the evaluated answer for the one remaining row, and the paths
that explain it, are read from the share's whole ACL and the principal's whole token, not from
the candidate rows. ``/access/paths/...`` is where the permission paths come from (one path per
ACE-and-chain pair, each with its ``ace_key`` and ``chain``); the candidate row only says that a
share exists to be evaluated.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import quote

import pytest
from httpx import AsyncClient
from sqlalchemy import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.schema import (
    ReferenceKind,
    ntfs_aces,
    ntfs_resources,
    principal_references,
    smb_share_aces,
    smb_shares,
)
from app.repositories.resources import ResourceRepository, _share_source
from tests.support.sorting_cases import ALICE, D, observed, seed_access

pytestmark = pytest.mark.smoke

SHARES = f"/api/v1/access/principals/{ALICE}/shares"
FINANCE, ADMINS, STAFF = D + "3000", D + "3001", D + "3002"

#: (share key, trustee, ACE type, permission level). Alice is in Finance, admins (itself inside
#: Finance) and staff; none of these ACEs names her directly.
ACES = (
    # the same name on two servers, with ACLs that decide differently
    ("delta|data", STAFF, "allow", "read"),
    ("echo|data", STAFF, "deny", "full"),
    # two different shares, each reached by a different group
    ("delta|finance", FINANCE, "allow", "change"),
    ("delta|staff", STAFF, "allow", "read"),
    # one share, reached by two groups with different rights
    ("delta|shared", FINANCE, "allow", "change"),
    ("delta|shared", STAFF, "allow", "read"),
)
ADDED = {key for key, *_ in ACES}


async def _seed(session: AsyncSession) -> set[str]:
    """The sorting estate, then the shares above. Returns what Alice's candidates were before."""
    await seed_access(session)
    before = {
        key
        for (key,) in (
            await session.execute(
                _share_source([ALICE, FINANCE, ADMINS, STAFF, "zfs01|S-1-5-32-544"])
            )
        ).all()
    }
    await session.execute(
        insert(smb_shares),
        [
            {
                "share_key": key,
                "server_key": key.partition("|")[0],
                "name": key.partition("|")[2],
                "local_path": None,
                "share_type": "disk",
                "description": None,
                "concurrent_user_limit": None,
                "caching_mode": None,
                "is_special": False,
                **observed(),
            }
            for key in sorted(ADDED)
        ],
    )
    # Each share's root directory grants Alice everything, so the share layer is what decides.
    roots = [f"\\\\{key.partition('|')[0]}\\{key.partition('|')[2]}" for key in sorted(ADDED)]
    await session.execute(
        insert(ntfs_resources),
        [
            {
                "resource_key": root,
                "path": root,
                "server_key": root.split("\\")[2],
                "share_key": key,
                "dacl_present": True,
                "dacl_protected": True,
                "inheritance_enabled": False,
                "is_acl_boundary": True,
                "ace_count": 1,
                "depth_from_share_root": 0,
                "resource_kind": "directory",
                "boundary_reason": "share_root",
                **observed(),
            }
            for root, key in zip(roots, sorted(ADDED), strict=True)
        ],
    )
    await session.execute(
        insert(ntfs_aces),
        [
            {
                "ace_key": f"{root}|{ALICE.casefold()}|allow|full",
                "resource_key": root,
                "trustee_sid": ALICE,
                "trustee_key": ALICE,
                "ace_type": "allow",
                "access_mask": 0x1F01FF,
                "ace_flags": 0x03,
                "source": "explicit",
                "inherited_from": None,
                "order_index": 0,
                **observed(),
            }
            for root in roots
        ],
    )
    await session.execute(
        insert(smb_share_aces),
        [
            {
                "ace_key": f"{key}|{trustee.casefold()}|{kind}|{level}",
                "share_key": key,
                "trustee_sid": trustee,
                "trustee_key": trustee,
                "ace_type": kind,
                "access_mask": None,
                "permission": level,
                "right_token": level,
                "order_index": index,
                **observed(index),
            }
            for index, (key, trustee, kind, level) in enumerate(ACES)
        ],
    )
    await session.execute(
        insert(principal_references),
        [
            {
                "principal_key": trustee,
                "sid": trustee,
                "reference_kind": ReferenceKind.SMB_ACE.value,
                "reference_key": key,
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
            for key, trustee, _, _ in ACES
        ],
    )
    await session.commit()
    return before


async def _listed(client: AsyncClient, **params: Any) -> list[dict[str, Any]]:
    response = await client.get(SHARES, params={"limit": 500, **params})
    assert response.status_code == 200, response.text
    items: list[dict[str, Any]] = response.json()["items"]
    return items


def test_the_distinct_is_over_the_share_key_and_nothing_else() -> None:
    """Pinned so that widening or narrowing the DISTINCT is a visible change, not an accident."""
    statement = _share_source(["x"])
    assert [column.name for column in statement.selected_columns] == ["candidate_key"]
    compiled = str(statement.compile())
    assert compiled.startswith(
        "SELECT DISTINCT principal_references.reference_key AS candidate_key"
    )


async def test_no_two_distinct_share_keys_are_merged_and_one_is_listed_once(
    session: AsyncSession, client: AsyncClient
) -> None:
    before = await _seed(session)

    items = await _listed(client, sort="share")
    keys = [item["share"]["key"] for item in items]

    assert len(keys) == len(set(keys)), "a share is listed twice"
    # every share that was reachable still is, and every added share appears, exactly once
    assert set(keys) == before | ADDED
    assert all(keys.count(key) == 1 for key in ADDED)
    body = (await client.get(SHARES, params={"limit": 500})).json()
    assert body["page"]["total"] == len(keys) and body["page"]["total_kind"] == "exact"


async def test_the_count_used_to_cap_evaluate_all_counts_each_share_key_once(
    session: AsyncSession,
) -> None:
    before = await _seed(session)
    repository = ResourceRepository(session)
    names_alice = [ALICE, FINANCE, ADMINS, STAFF, "zfs01|S-1-5-32-544"]

    counted = await repository.count_named_by(names_alice, shares=True)

    assert counted == len(before | ADDED)
    # ``delta|shared`` is named by two of the token's principals and counted once
    assert counted < len(before) + len(ACES)
    only_staff = await repository.count_named_by([STAFF], shares=True)
    only_finance = await repository.count_named_by([FINANCE], shares=True)
    both = await repository.count_named_by([STAFF, FINANCE], shares=True)
    # staff: delta|data, echo|data, delta|staff, delta|shared; finance: delta|finance, delta|shared
    assert (only_staff, only_finance, both) == (4, 2, 5)
    assert both == only_staff + only_finance - 1  # exactly the one share both reach


async def test_the_same_name_on_two_servers_is_two_shares_with_their_own_answers(
    session: AsyncSession, client: AsyncClient
) -> None:
    await _seed(session)

    rows = {item["share"]["key"]: item for item in await _listed(client)}

    assert {"delta|data", "echo|data"} <= set(rows)
    granted, denied = rows["delta|data"], rows["echo|data"]
    assert granted["share"]["key"] != denied["share"]["key"]
    assert granted["access"] is True and granted["outcome"] == "granted"
    assert denied["access"] is False and denied["outcome"] == "denied"
    assert granted["rights"] != denied["rights"]


async def test_shares_reached_by_different_groups_stay_separate(
    session: AsyncSession, client: AsyncClient
) -> None:
    await _seed(session)

    rows = {item["share"]["key"]: item for item in await _listed(client)}

    assert rows["delta|finance"]["rights"]["value"] != rows["delta|staff"]["rights"]["value"]
    assert rows["delta|finance"]["outcome"] == rows["delta|staff"]["outcome"] == "granted"


async def test_the_one_share_two_groups_reach_keeps_both_of_its_permission_paths(
    session: AsyncSession, client: AsyncClient
) -> None:
    """The row is listed once; the paths that explain it come from the share's own ACL and the
    principal's token (``/access/paths``), so the collapse cannot have dropped one of them."""
    await _seed(session)
    row = next(item for item in await _listed(client) if item["share"]["key"] == "delta|shared")
    assert row["outcome"] == "granted"

    resource = quote("\\\\delta\\shared", safe="")
    paths = await client.get(
        f"/api/v1/access/paths/principals/{quote(ALICE, safe='')}/resources/{resource}",
        params={"access_path": "remote_smb"},
    )
    assert paths.status_code == 200, paths.text
    share_paths = [p for p in paths.json()["paths"] if p["layer"] == "smb_share"]

    # one path per contributing ACE, each ending at the trustee that the ACE names
    by_ace = {p["ace_key"]: [entry["key"] for entry in p["chain"]] for p in share_paths}
    assert set(by_ace) == {
        f"delta|shared|{FINANCE.casefold()}|allow|change",
        f"delta|shared|{STAFF.casefold()}|allow|read",
    }
    assert all(chain[0] == ALICE for chain in by_ace.values())
    assert {chain[-1] for chain in by_ace.values()} == {FINANCE, STAFF}
    # and the share's ACL (the contributing entries) lists both, whichever route reads it
    acl = (await client.get("/api/v1/shares/delta%7Cshared/acl")).json()
    assert {entry["trustee"]["key"] for entry in acl["entries"]} == {FINANCE, STAFF}
    assert acl["page"]["total"] == 2


async def test_shares_with_different_acl_contexts_keep_their_own_acls(
    session: AsyncSession, client: AsyncClient
) -> None:
    await _seed(session)

    delta = (await client.get("/api/v1/shares/delta%7Cdata/acl")).json()
    echo = (await client.get("/api/v1/shares/echo%7Cdata/acl")).json()

    assert [(e["ace_type"], e["right"]) for e in delta["entries"]] == [("allow", "read")]
    assert [(e["ace_type"], e["right"]) for e in echo["entries"]] == [("deny", "full")]
    # the same trustee, the same share name, and nothing about one leaked into the other
    assert delta["entries"][0]["trustee"]["key"] == echo["entries"][0]["trustee"]["key"] == STAFF
    assert delta["share_key"] != echo["share_key"]


async def test_a_trustee_with_two_entries_on_one_share_is_one_row_with_both_entries(
    session: AsyncSession, client: AsyncClient
) -> None:
    """``/principals/{trustee}/shares`` has its own DISTINCT (over ``smb_share_aces.share_key``):
    it too lists a share once and still returns every entry that names the trustee."""
    await seed_access(session)
    rows = (await client.get(f"/api/v1/principals/{ALICE}/shares", params={"limit": 500})).json()
    keys = [item["share_key"] for item in rows["items"]]
    assert len(keys) == len(set(keys))
    data = next(item for item in rows["items"] if item["share_key"] == "alpha|data")
    assert len(data["aces"]) == 2  # Alice's two entries on alpha|data: read, and the mask
    assert rows["page"]["total"] == len(keys)
