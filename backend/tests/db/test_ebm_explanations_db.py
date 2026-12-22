r"""B16 explanations against a real PostgreSQL: what the hermetic suite cannot show.

* **R10, the decide hint, per persona.** Every persona reads the item's explanation and then
  sends the real decide command; the command answers exactly as the hint said -- 201 where it
  is permitted, otherwise the refusal's native code as the error code.
* **R5 on the seeded dataset.** Genesee Press, reset once for the module the way an operator
  resets it, explained broadly (every trustee on the Apollo folder's ACL and a page of users
  against it, and every risk finding): every document is schema-valid and none is downgraded.
* **B15 on the seeded dataset.** A held principal's C19 subject is ``exact`` with the
  deployment's non-null dataset (CD-B15-10).
* **R11 per persona,** including the release accounts ``viewer`` and ``planner``
  (remediation_planner): a persona the native route refuses, the explanation refuses, and an
  explanation names nothing the native body withholds from that persona.

The Genesee Press tests use their own database, ``<dev database>_b16_demo_test``, dropped
and recreated once per module (the reset refuses any database whose name lacks ``demo``).
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
import logging
import urllib.parse
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
import sqlalchemy as sa
from httpx import ASGITransport, AsyncClient

from app.api.ebm_views import dataset_ref
from app.auth.roles import Role
from app.config import Settings, build_settings
from app.db import Database
from app.demo.genesee_press import vendor
from app.demo.genesee_press.scenarios import investigations
from app.demo_mode.lifecycle import ResetReport, reset_demo
from app.main import create_app
from tests.db.conftest import BASE_DATABASE_URL, _render
from tests.db.test_governance_api import (  # noqa: F401 - estate is a fixture used by name
    BASE,
    a_live_campaign,
    campaign_body,
    estate,
    subject_of,
)
from tests.support.auth import auth_headers, token_for_roles
from tests.support.databases import create_database, drop_database, run_database_url
from tests.support.ebm import errors
from tests.support.ingest import replay, storable_document

ClientFactory = Callable[..., AbstractAsyncContextManager[AsyncClient]]
EXPLAIN = "/api/v1/explanations"
APOLLO = r"\\GP-ENG-FS01\Engineering\Projects\Apollo"
ENGINEERING = r"\\GP-ENG-FS01\Engineering"
RESOURCES = (APOLLO, ENGINEERING)
BUILTIN_ADMINISTRATORS = "S-1-5-32-544"
ALICE = "S-1-5-21-1004336348-1177238915-682003330-1104"
PAYROLL = r"\\FS01\Finance\Payroll"


def _valid(document: dict[str, Any]) -> dict[str, Any]:
    problems = errors("explanation", document)
    assert not problems, problems
    return document


def _q(value: str) -> str:
    return urllib.parse.quote(value, safe="")


class Recorder(logging.Handler):
    """Every ``explanation.downgraded`` record, whatever the logging configuration does."""

    def __init__(self) -> None:
        super().__init__(logging.WARNING)
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.messages.append(record.getMessage())


@pytest.fixture
def downgrades() -> Iterator[Recorder]:
    recorder = Recorder()
    logger = logging.getLogger("adg.api")
    logger.addHandler(recorder)
    try:
        yield recorder
    finally:
        logger.removeHandler(recorder)


# --- R10 and R11 on governance: the hint against the real command ----------------------------


def _as(settings: Settings, database: Database, role: Role, username: str) -> AsyncClient:
    app = create_app(settings)
    app.state.database = database
    return AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://testserver",
        headers={"Authorization": f"Bearer {token_for_roles(settings, role, username=username)}"},
    )


@asynccontextmanager
async def _personas(
    settings: Settings, database: Database
) -> AsyncIterator[dict[str, AsyncClient]]:
    """One client per persona, each its own subject. The assigned reviewer is ``reviewer``."""
    personas = {
        "viewer": (Role.VIEWER, "viewer"),
        "planner": (Role.REMEDIATION_PLANNER, "planner"),
        "auditor": (Role.AUDITOR, "auditor"),
        "governance_admin": (Role.GOVERNANCE_ADMIN, "manager"),
        "admin": (Role.ADMIN, "admin-b16"),
        "other_reviewer": (Role.REVIEWER, "other-reviewer"),
        "reviewer": (Role.REVIEWER, "reviewer"),
    }
    clients = {name: _as(settings, database, *spec) for name, spec in personas.items()}
    try:
        yield clients
    finally:
        for client in clients.values():
            await client.aclose()


async def _first_item(manager: AsyncClient, campaign_id: str) -> str:
    response = await manager.get(f"{BASE}/campaigns/{campaign_id}/items")
    assert response.status_code == 200, response.text
    items = response.json()["items"]
    assert items, "the campaign generated no items"
    return str(items[0]["item_id"])


async def _hint_then_command(client: AsyncClient, item_id: str) -> dict[str, Any] | None:
    """Read the hint, send the command, and require that they agree. None when refused."""
    native = await client.get(f"{BASE}/items/{item_id}")
    explained = await client.get(f"{EXPLAIN}/governance-items/{item_id}")
    assert explained.status_code == native.status_code, explained.text
    if native.status_code == 403:
        return None
    document = _valid(explained.json())
    _withholds_nothing(document, native.json())
    [action] = document["permitted_actions"]["actions"]
    command = await client.post(action["path"], json={"decision": "certify"})
    if action["permitted"]:
        assert command.status_code == 201, command.text
    else:
        assert command.status_code in (403, 409), command.text
        assert command.json()["error"]["code"] == action["refusal"]["native_code"], (
            action,
            command.text,
        )
    return document


def _withholds_nothing(document: dict[str, Any], native: dict[str, Any]) -> None:
    """R11: every grant, decision and actor the explanation names, the native body names."""
    grants = {grant["ace_key"] for grant in native["item"]["grants"]}
    decisions = {str(entry["decision_id"]) for entry in native["decisions"]}
    actors = {entry["decided_by_subject"] for entry in native["decisions"]}
    assert {o["ref"]["id"] for o in document["observations"]["items"]} <= grants
    assert {d["decision_id"] for d in document["history"]["items"]} <= decisions
    assert {d["actor"]["id"] for d in document["history"]["items"]} <= actors


@pytest.mark.usefixtures("estate")
async def test_the_decide_hint_agrees_with_the_command_for_every_persona(
    db_settings: Settings, database: Database
) -> None:
    async with _personas(db_settings, database) as personas:
        reviewer_subject = await subject_of(personas["reviewer"])
        campaign_id = await a_live_campaign(personas["governance_admin"], reviewer_subject)
        item_id = await _first_item(personas["governance_admin"], campaign_id)

        hints = {}
        for name, client in personas.items():  # the assigned reviewer last: it decides
            document = await _hint_then_command(client, item_id)
            hints[name] = None if document is None else document["permitted_actions"]
        assert hints["viewer"] is None  # no governance:read: refused on both routes
        assert [
            name for name, hint in hints.items() if hint and hint["actions"][0]["permitted"]
        ] == ["reviewer"]

        after = await personas["reviewer"].get(f"{EXPLAIN}/governance-items/{item_id}")
        document = _valid(after.json())
        assert document["determination"]["status"] == "determined"
        assert document["determination"]["native_value"] == "certify"
        [decision] = document["history"]["items"]
        assert decision["standing"] == "in_force"
        assert decision["audit"] is not None and decision["audit"]["kind"] == "audit_event"


@pytest.mark.usefixtures("estate")
async def test_a_campaign_that_is_not_active_is_not_eligible(
    db_settings: Settings, database: Database
) -> None:
    async with _personas(db_settings, database) as personas:
        manager, reviewer = personas["governance_admin"], personas["reviewer"]
        created = await manager.post(f"{BASE}/campaigns", json=campaign_body())
        assert created.status_code == 201, created.text
        campaign_id = created.json()["campaign_id"]
        generated = await manager.post(f"{BASE}/campaigns/{campaign_id}/generation")
        assert generated.status_code == 200, generated.text
        assigned = await manager.post(
            f"{BASE}/campaigns/{campaign_id}/assignments",
            json={"reviewer_subject": await subject_of(reviewer)},
        )
        assert assigned.status_code == 201, assigned.text
        item_id = await _first_item(manager, campaign_id)

        document = await _hint_then_command(reviewer, item_id)
        assert document is not None
        [action] = document["permitted_actions"]["actions"]
        assert action["refusal"] == {"code": "state_not_eligible", "native_code": "conflict"}


@pytest.mark.usefixtures("estate")
async def test_an_unassigned_caller_on_a_draft_campaign_meets_the_campaign_first(
    db_settings: Settings, database: Database
) -> None:
    """The command checks the campaign before the assignment; the hint must too (review F8)."""
    async with _personas(db_settings, database) as personas:
        manager = personas["governance_admin"]
        created = await manager.post(f"{BASE}/campaigns", json=campaign_body())
        assert created.status_code == 201, created.text
        campaign_id = created.json()["campaign_id"]
        generated = await manager.post(f"{BASE}/campaigns/{campaign_id}/generation")
        assert generated.status_code == 200, generated.text
        item_id = await _first_item(manager, campaign_id)

        document = await _hint_then_command(personas["other_reviewer"], item_id)
        assert document is not None
        [action] = document["permitted_actions"]["actions"]
        assert action["refusal"] == {"code": "state_not_eligible", "native_code": "conflict"}


# --- Genesee Press: R5 on the seeded dataset, R11 for the release personas -------------------


DEMO_URL = _render(run_database_url(BASE_DATABASE_URL, "b16_demo_test"))


@pytest.fixture(scope="module")
def demo_settings() -> Iterator[Settings]:
    create_database(sa.engine.make_url(DEMO_URL), replace=True)
    try:
        yield build_settings(
            environment="test",
            log_format="text",
            log_level="WARNING",
            runtime_mode="demo",
            database_url=DEMO_URL,
        )
    finally:
        drop_database(sa.engine.make_url(DEMO_URL))


@pytest.fixture(scope="module")
def seeded(demo_settings: Settings) -> ResetReport:
    return asyncio.run(reset_demo(demo_settings, migrate=True))


@pytest.fixture
async def demo(demo_settings: Settings, seeded: ResetReport) -> AsyncIterator[ClientFactory]:
    database = Database(demo_settings)

    @asynccontextmanager
    async def build(role: Role = Role.ADMIN) -> AsyncIterator[AsyncClient]:
        app = create_app(demo_settings)
        app.state.database = database
        token = token_for_roles(demo_settings, role, username=role.value)
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://testserver",
            headers={"Authorization": f"Bearer {token}"},
        ) as client:
            yield client

    try:
        yield build
    finally:
        await database.dispose()


def _sids(value: Any) -> Iterator[str]:
    if isinstance(value, dict):
        sid = value.get("sid")
        if isinstance(sid, str) and sid.startswith("S-1-"):
            yield sid
        for item in value.values():
            yield from _sids(item)
    elif isinstance(value, list):
        for item in value:
            yield from _sids(item)


async def _subjects(client: AsyncClient) -> list[str]:
    """Every trustee on the Apollo folder's ACL, and a page of users."""
    acl = await client.get(f"/api/v1/resources/{_q(APOLLO)}/acl", params={"limit": 500})
    assert acl.status_code == 200, acl.text
    users = await client.get("/api/v1/principals", params={"kind": "users", "limit": 100})
    assert users.status_code == 200, users.text
    found = [*_sids(acl.json()["entries"]), *_sids(users.json()["items"])]
    return sorted(set(found) - {BUILTIN_ADMINISTRATORS})


async def test_no_seeded_answer_is_downgraded(demo: ClientFactory, downgrades: Recorder) -> None:
    """T-R5: zero downgrades over what this test reads, every document schema-valid.

    Read: every trustee on the Apollo ACL and a page of 100 users, against Apollo and
    Engineering; and at most 500 findings per status (open, resolved), not every finding
    (Genesee has thousands open).

    **The seeded set holds no settled negative, and that is correct** (R4). Both resources sit
    under the Engineering share, whose ACLs name Proj-Zephyr-RW (no membership edges since
    2019) and, on Apollo, a former employee's unresolved SID. For any subject in neither, the
    engine raises ``trustee_membership_unobserved`` (understating), so a subject with no grant
    is ``indeterminate``, never ``no_grant`` or ``denied`` (``classify_access``). So this test
    pins that every unsettled access answer is the engine's own ``indeterminate``, never a
    negative R3 or R5 took away; the settled negative is proven over a fixture with complete
    coverage in ``test_a_no_grant_over_complete_coverage_is_a_settled_negative``.
    """
    access_statuses: set[tuple[str, Any]] = set()
    unsettled: list[dict[str, Any]] = []
    risk_statuses: set[tuple[str, Any]] = set()
    async with demo() as client:
        subjects = await _subjects(client)
        for resource in RESOURCES:
            for sid in subjects:
                params = {"principal": sid, "resource": resource}
                native = await client.get("/api/v1/access/explain", params=params)
                explained = await client.get(f"{EXPLAIN}/access", params=params)
                if native.status_code == 409:
                    assert explained.status_code == 200, explained.text
                else:
                    assert explained.status_code == native.status_code, (sid, explained.text)
                if explained.status_code != 200:
                    continue
                document = _valid(explained.json())
                determination = document["determination"]
                access_statuses.add((determination["status"], determination["polarity"]))
                if native.status_code == 200:
                    assert determination["native_value"] == native.json()["verdict"]["outcome"]
                    assert document["basis"]["snapshot_id"] == native.json()["basis"]["token"]
                    if determination["status"] == "undetermined":
                        unsettled.append(document)

        keys = []
        for state in ("open", "resolved"):
            findings = await client.get(
                "/api/v1/risks/findings", params={"limit": 500, "status": state}
            )
            assert findings.status_code == 200, findings.text
            keys += [item["key"] for item in findings.json()["items"]]
        assert keys, "the seeded estate has findings"
        for key in keys:
            explained = await client.get(f"{EXPLAIN}/risk-findings/{key}")
            assert explained.status_code == 200, explained.text
            determination = _valid(explained.json())["determination"]
            risk_statuses.add((determination["status"], determination["polarity"]))

    assert ("determined", "positive") in risk_statuses, risk_statuses
    assert ("determined", "positive") in access_statuses
    assert unsettled, "the page of users holds people the Engineering share does not grant"
    for document in unsettled:
        assert document["determination"]["native_value"] == "indeterminate", document
        assert "conclusion" in {gap["affects"] for gap in document["evidence_gaps"]["items"]}
    assert any(
        gap["native_code"] == "trustee_membership_unobserved"
        for document in unsettled
        for gap in document["evidence_gaps"]["items"]
    )
    assert "explanation.downgraded" not in downgrades.messages, downgrades.messages


def _a_whole_scan_naming_a_bystander() -> dict[str, Any]:
    """Scenario 09 as one reconciled NTFS run named for its server, plus Alice from 01.

    The run's target is the server's name, as every run in the Genesee seed names it, so the
    answer's coverage (``for_server``) reads it; it reconciles its one scope, so the scope is
    collected. Payroll refuses inheritance and names only the server's Administrators group, whose
    membership the run holds; the share names Everyone. Alice is a collected user nothing
    names: her answer is a certain ``no_grant`` over complete coverage. Own data in the
    per-test database, so the shared seed keeps its meaning.
    """
    document = storable_document("09-broken-inheritance")
    document["start"]["source"]["target"] = "FS01"
    [alice] = [
        item
        for item in storable_document("01-direct-user-grant")["batches"][0]["observations"]
        if item["kind"] == "principal"
    ]
    alice["run_id"] = document["start"]["run_id"]
    document["batches"][-1]["observations"].append(alice)
    document["completion"]["observation_count"] += 1
    return document


async def test_a_no_grant_over_complete_coverage_is_a_settled_negative(
    client: AsyncClient, downgrades: Recorder
) -> None:
    """T-R5's other half (review F8, D4; R4): a settled negative is reachable end to end."""
    await replay(client, _a_whole_scan_naming_a_bystander())
    params = {"principal": ALICE, "resource": PAYROLL}

    native = await client.get("/api/v1/access/explain", params=params)
    assert native.status_code == 200, native.text
    verdict = native.json()["verdict"]
    assert (verdict["outcome"], verdict["certainty"]) == ("no_grant", "certain")

    explained = await client.get(f"{EXPLAIN}/access", params=params)
    assert explained.status_code == 200, explained.text
    document = _valid(explained.json())
    determination = document["determination"]
    assert (determination["status"], determination["polarity"]) == ("determined", "negative")
    assert determination["native_value"] == "no_grant"
    assert document["coverage"]["state"] == "complete"
    assert [view["state"] for view in document["coverage"]["scopes"]] == ["complete"]
    assert document["basis"]["snapshot_id"] == native.json()["basis"]["token"]
    assert "explanation.downgraded" not in downgrades.messages, downgrades.messages


async def test_a_held_principal_is_exact_on_the_seeded_demo(demo: ClientFactory) -> None:
    """B15 (CD-B15-10, review F2): on the seeded Genesee Press demo (C3 non-null), the Apollo
    investigation's person is explained as a C19 subject that is ``exact``, with the account
    id its own ``employees.jsonl`` record carries and the lock's dataset; every ref in the
    document carries that dataset. Fails if seeded principal keys stop being the bare SIDs the
    projection records pair."""
    [seed] = investigations()
    person = seed["person"]
    [record] = [
        r for r in vendor.records("employees.jsonl") if r["employee_id"] == person["employee_id"]
    ]
    dataset = dataset_ref(vendor.lock())
    params = {"principal": person["sid"], "resource": seed["resource"]}
    async with demo() as client:
        explained = await client.get(f"{EXPLAIN}/access", params=params)
    assert explained.status_code == 200, explained.text
    document = _valid(explained.json())
    assert document["subject"] == {
        "resolution": "exact",
        "canonical_id": record["account_canonical_id"],
        "kind": "account",
        "app_local": {"application": "adg", "type": "principal", "id": person["sid"]},
        "dataset": dataset,
    }
    assert all(ref["dataset"] == dataset for ref in _refs(document))


def _refs(node: Any) -> list[dict[str, Any]]:
    """Every C15 reference in a document (subject, related, candidates, hop ends)."""
    found: list[dict[str, Any]] = []
    if isinstance(node, dict):
        if isinstance(node.get("resolution"), str):
            found.append(node)
        for value in node.values():
            found += _refs(value)
    elif isinstance(node, list):
        for value in node:
            found += _refs(value)
    return found


async def test_an_ambiguous_builtin_sid_is_explained(demo: ClientFactory) -> None:
    params = {"principal": BUILTIN_ADMINISTRATORS, "resource": APOLLO}
    async with demo() as client:
        native = await client.get("/api/v1/access/explain", params=params)
        explained = await client.get(f"{EXPLAIN}/access", params=params)
    assert native.status_code == 409, native.text
    assert explained.status_code == 200, explained.text
    document = _valid(explained.json())
    assert document["subject_resolution"]["state"] == "ambiguous"
    assert document["subject_resolution"]["candidate_count"] == len(
        native.json()["detail"]["candidates"]
    )


async def test_a_revalidation_is_a_304(demo: ClientFactory) -> None:
    [seed] = investigations()
    params = {"principal": seed["person"]["sid"], "resource": APOLLO}
    async with demo() as client:
        first = await client.get(f"{EXPLAIN}/access", params=params)
        again = await client.get(
            f"{EXPLAIN}/access", params=params, headers={"If-None-Match": first.headers["etag"]}
        )
    assert first.status_code == 200, first.text
    assert again.status_code == 304
    assert first.headers["etag"].startswith('W/"')


@pytest.fixture
def release(demo_settings: Settings, seeded: ResetReport, tmp_path: Path) -> Settings:
    """The same database served as a LIVE_READ_ONLY release (D-12): a release record, and the
    release accounts viewer and planner, as ``test_live_read_only.py`` configures it."""
    record = tmp_path / "demo-release.json"
    record.write_text(
        json.dumps(
            {
                "schema": "genesee-press-demo-release/1",
                "application": "adg",
                "release_id": "adg-demo-2026.12.04-1",
                "application_upstream_sha": "1" * 40,
                "exporter": {"repository": "40ozs/synthetic-enterprise", "tool_sha256": "a" * 64},
            }
        ),
        encoding="utf-8",
    )
    settings = build_settings(
        environment="test",
        log_format="text",
        log_level="WARNING",
        runtime_mode="demo",
        database_url=DEMO_URL,
        demo_release_record=str(record),
        dev_auth_users="viewer:viewer,planner:remediation_planner",
    )
    assert settings.is_demo_release
    return settings


async def _engineering(client: AsyncClient) -> tuple[str, str]:
    """The server key and share key of the seeded Engineering share, read, not assumed."""
    servers = await client.get("/api/v1/servers", params={"limit": 500})
    assert servers.status_code == 200, servers.text
    for server in servers.json()["items"]:
        shares = await client.get(f"/api/v1/servers/{_q(server['key'])}/shares")
        assert shares.status_code == 200, shares.text
        for share in shares.json()["items"]:
            if share["unc_path"].casefold() == ENGINEERING.casefold():
                return str(server["key"]), str(share["key"])
    raise AssertionError("the seeded estate has no Engineering share")


async def _a_review_item(demo: ClientFactory) -> str:
    """A pending item, created on the writable demo before the release serves the database."""
    async with demo(Role.GOVERNANCE_ADMIN) as manager:
        _, share_key = await _engineering(manager)
        baseline = (dt.datetime.now(dt.UTC) - dt.timedelta(minutes=1)).isoformat()
        created = await manager.post(
            f"{BASE}/campaigns",
            json={
                "name": "B16 release persona",
                "focus": "resource",
                "scopes": [{"kind": "share", "key": share_key}],
                "baseline_at": baseline,
            },
        )
        assert created.status_code == 201, created.text
        campaign_id = created.json()["campaign_id"]
        generated = await manager.post(f"{BASE}/campaigns/{campaign_id}/generation")
        assert generated.status_code == 200, generated.text
        return await _first_item(manager, str(campaign_id))


async def test_the_release_personas_see_what_the_native_routes_give_them(
    demo: ClientFactory, release: Settings
) -> None:
    """T-R11 and D-12 for the release accounts ``viewer`` and ``planner``.

    viewer holds no governance:read: refused on both governance routes. planner reads the
    item: its decide hint is refused demo_read_only, and the real command answers 403
    demo_only. The access explanation carries the native verdict and basis, and the scopes
    planner's collectors:read entitles it to.
    """
    item_id = await _a_review_item(demo)
    [seed] = investigations()
    params = {"principal": seed["person"]["sid"], "resource": APOLLO}
    database = Database(release)
    try:
        for username in ("viewer", "planner"):
            app = create_app(release)
            app.state.database = database
            async with AsyncClient(
                transport=ASGITransport(app=app),
                base_url="http://testserver",
                headers=auth_headers(release, username),
            ) as client:
                native_item = await client.get(f"{BASE}/items/{item_id}")
                explained_item = await client.get(f"{EXPLAIN}/governance-items/{item_id}")
                assert explained_item.status_code == native_item.status_code
                if username == "viewer":
                    assert native_item.status_code == 403
                else:
                    assert native_item.status_code == 200, native_item.text
                    document = _valid(explained_item.json())
                    _withholds_nothing(document, native_item.json())
                    [action] = document["permitted_actions"]["actions"]
                    assert action["refusal"] == {
                        "code": "demo_read_only",
                        "native_code": "demo_only",
                    }
                    command = await client.post(action["path"], json={"decision": "certify"})
                    assert command.status_code == 403
                    assert command.json()["error"]["code"] == "demo_only"

                native = await client.get("/api/v1/access/explain", params=params)
                explained = await client.get(f"{EXPLAIN}/access", params=params)
                assert explained.status_code == native.status_code == 200, explained.text
                document = _valid(explained.json())
                assert (
                    document["determination"]["native_value"] == native.json()["verdict"]["outcome"]
                )
                assert document["basis"]["snapshot_id"] == native.json()["basis"]["token"]
                assert document["coverage"]["scopes"], "collectors:read entitles both to scopes"
                keys = {hop["record_key"] for hop in native.json()["evidence"] if hop["record_key"]}
                assert {o["ref"]["id"] for o in document["observations"]["items"]} <= keys

                findings = await client.get("/api/v1/risks/findings", params={"limit": 5})
                assert findings.status_code == 200, findings.text
                key = findings.json()["items"][0]["key"]
                native_finding = await client.get(f"/api/v1/risks/findings/{key}")
                explained_finding = await client.get(f"{EXPLAIN}/risk-findings/{key}")
                assert explained_finding.status_code == native_finding.status_code == 200
                evidence = {item["key"] for item in native_finding.json()["evidence"]}
                document = _valid(explained_finding.json())
                assert {o["ref"]["id"] for o in document["observations"]["items"]} <= evidence
    finally:
        await database.dispose()


async def _marked_lists(client: AsyncClient) -> list[str]:
    """One concrete URL for each of the ten lists that carry the marker."""
    [seed] = investigations()
    person = _q(seed["person"]["sid"])
    groups = await client.get(
        "/api/v1/principals", params={"kind": "groups", "exclude_local": "true", "limit": 1}
    )
    assert groups.status_code == 200, groups.text
    group = _q(groups.json()["items"][0]["key"])
    server_key, share_key = await _engineering(client)
    server, share = _q(server_key), _q(share_key)
    return [
        "/api/v1/servers",
        f"/api/v1/servers/{server}/shares",
        f"/api/v1/shares/{share}/acl",
        f"/api/v1/shares/{share}/root-acl",
        f"/api/v1/resources/{_q(APOLLO)}/acl",
        f"/api/v1/principals/{person}/shares",
        "/api/v1/principals?kind=users",
        f"/api/v1/groups/{group}/members",
        f"/api/v1/access/principals/{person}/resources",
        f"/api/v1/access/principals/{person}/shares",
    ]


async def test_every_list_of_collected_state_carries_the_marker(demo: ClientFactory) -> None:
    """Design §9.1, on all ten lists, against the collection the reset produced."""
    async with demo() as client:
        status = await client.get("/api/v1/collection/status")
        health = status.json()["health"]
        expected = {"no_data": "unknown", "healthy": "complete"}.get(health, "incomplete")
        urls = await _marked_lists(client)
        assert len(urls) == 10
        for url in urls:
            response = await client.get(url)
            assert response.status_code == 200, (url, response.text)
            marker = response.json()["coverage"]
            assert not errors("explanation.coverage", marker), url
            assert (marker["native_value"], marker["state"]) == (health, expected), url
