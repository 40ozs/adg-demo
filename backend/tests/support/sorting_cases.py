"""One :class:`~tests.support.sorting.Case` per sortable list: seed, reader per key.

Each case seeds rows that vary every key's value, include missing values wherever the column
allows one, and tie on purpose (so the record-key tie-break is exercised). Text values are
plain ASCII letters and digits whose case-insensitive order is the same under every collation,
so the independent Python order is a fair oracle (PQ-1 records the collation policy).

An enumeration's order is written out here literally, not read from the application.
"""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import Callable
from typing import Any

from sqlalchemy import insert, literal, select
from sqlalchemy.ext.asyncio import AsyncSession

import app.main  # noqa: F401  (imports every route module, which registers its listing)
from app.listing import LISTINGS
from app.models.schema import (
    ReferenceKind,
    alert_events,
    alerts,
    collector_sources,
    membership_edges,
    ntfs_aces,
    ntfs_resources,
    principal_references,
    principals,
    review_campaigns,
    review_items,
    risk_findings,
    scan_run_errors,
    scan_runs,
    servers,
    simulations,
    smb_share_aces,
    smb_shares,
)
from app.simulation import ChangeKind, MembershipChange, SimulationOverlay, SimulationService
from tests.support.sorting import Case

T0 = dt.datetime(2026, 3, 1, 12, 0, tzinfo=dt.UTC)


def at(days: int) -> dt.datetime:
    return T0 + dt.timedelta(days=days)


def when(value: str | None) -> dt.datetime | None:
    return None if value is None else dt.datetime.fromisoformat(value)


def order(*names: str) -> dict[str, int]:
    return {name: index for index, name in enumerate(names)}


def folded(value: str | None) -> str | None:
    return None if value is None else value.casefold()


SEVERITY = order("critical", "high", "medium", "low", "informational")
CONFIDENCE = order("confirmed", "probable", "possible")

# ----------------------------------------------------------------------------- findings

_RULES = (
    "everyone_broad_access",
    "direct_user_ace",
    "broken_inheritance",
    "empty_permission_bearing_group",
    "deep_group_nesting",
)


async def seed_findings(session: AsyncSession) -> None:
    rows: list[dict[str, Any]] = []
    shapes = [
        # severity, confidence, status, subject column, subject, first-detected day, evidence n
        ("critical", "confirmed", "open", "resource_key", "\\\\aa01\\Alpha", 3, 1),
        ("high", "probable", "open", "share_key", "fs01|bravo", 1, 3),
        ("high", "probable", "open", "principal_key", "S-1-5-21-1-2-3-1104", 1, 3),
        ("medium", "possible", "resolved", "resource_key", "\\\\ab02\\charlie", 5, 0),
        ("low", "confirmed", "open", "share_key", "fs02|Delta", 2, 2),
        ("informational", "possible", "resolved", "principal_key", "S-1-5-21-1-2-3-512", 4, 5),
        ("critical", "probable", "open", "resource_key", "\\\\ac03\\echo", 3, 4),
        ("medium", "confirmed", "open", "share_key", "fs03|foxtrot", 6, 1),
        ("low", "possible", "open", "resource_key", "\\\\ad01\\golf", 2, 0),
        ("critical", "confirmed", "resolved", "principal_key", "S-1-5-21-1-2-3-2001", 3, 2),
    ]
    for index, (severity, confidence, status, column, subject, day, evidence) in enumerate(shapes):
        resolved = status == "resolved"
        rows.append(
            {
                "finding_key": f"{index + 1:064x}",
                "rule_id": _RULES[index % len(_RULES)],
                "rule_version": "1",
                "status": status,
                "severity": severity,
                "confidence": confidence,
                "severity_band": "default",
                "qualifiers": [],
                "resource_key": None,
                "share_key": None,
                "principal_key": None,
                column: subject,
                "evidence": [
                    {"kind": "configuration", "key": f"k{n}", "attributes": {}}
                    for n in range(evidence)
                ],
                "evidence_digest": f"{index + 1:064x}",
                "detail": {},
                "first_detected_at": at(day),
                "detected_at": at(day + 1),
                "last_evaluated_at": at(day + 2 + (index % 3)),
                "resolved_at": at(day + 7) if resolved else None,
                "occurrence_count": 1 + index % 4,
                "first_evaluation_id": uuid.uuid4(),
                "last_evaluation_id": uuid.uuid4(),
                "resolved_evaluation_id": uuid.uuid4() if resolved else None,
            }
        )
    await session.execute(insert(risk_findings), rows)
    await session.commit()


def _subject(row: dict[str, Any]) -> str:
    subject = row["subject"]
    return str(subject["resource_key"] or subject["share_key"] or subject["principal_key"])


FINDINGS = Case(
    listing=LISTINGS["risks.findings"],
    url="/api/v1/risks/findings",
    params={"status": ["open", "resolved"]},
    other_filters=(("rule", "direct_user_ace"), ("severity", "low")),
    seed=seed_findings,
    rows=lambda body: body["items"],
    ident=lambda row: row["key"],
    values={
        "severity": lambda r: (
            SEVERITY[r["severity"]],
            CONFIDENCE[r["confidence"]],
            when(r["first_detected_at"]),
        ),
        "title": lambda r: folded(r["title"]),
        "where": lambda r: folded(_subject(r)),
        "confidence": lambda r: CONFIDENCE[r["confidence"]],
        "first_detected_at": lambda r: when(r["first_detected_at"]),
        "last_evaluated_at": lambda r: when(r["last_evaluated_at"]),
        "resolved_at": lambda r: when(r["resolved_at"]),
        "occurrence_count": lambda r: r["occurrence_count"],
        "evidence_count": lambda r: r["evidence_count"],
        "rule_id": lambda r: folded(r["rule_id"]),
        "status": lambda r: order("open", "resolved")[r["status"]],
    },
)

# ------------------------------------------------------------------------------- alerts


async def seed_alerts(session: AsyncSession) -> None:
    shapes = [
        # trigger, status, watch label, day raised, occurrences, notified day, suppressed
        ("watched_resource_acl_changed", "open", "Finance share", 5, 1, 5, 0),
        ("watched_group_membership_changed", "open", "Admins", 4, 2, None, 3),
        ("critical_risk_finding_opened", "open", None, 3, 1, 3, 0),
        ("critical_risk_finding_opened", "resolved", None, 2, 4, 2, 1),
        ("watched_access_expanded", "open", "Finance share", 5, 3, 4, 0),
        ("critical_risk_finding_opened", "resolved", "Backup", 1, 2, None, 0),
        ("critical_risk_finding_opened", "open", "Backup", 6, 1, 6, 2),
        ("watched_group_membership_changed", "open", None, 3, 5, 3, 0),
    ]
    rows: list[dict[str, Any]] = []
    for index, (trigger, status, label, day, count, notified, suppressed) in enumerate(shapes):
        resolved = status == "resolved"
        rows.append(
            {
                "alert_key": f"{index + 1:064x}",
                "trigger": trigger,
                "lifecycle": "stateful"
                if trigger == "critical_risk_finding_opened"
                else "transient",
                "status": status,
                "watch_id": uuid.uuid4() if label else None,
                "watch_label": label,
                "resource_key": None,
                "share_key": f"fs01|share{index}",
                "principal_key": None,
                "summary": f"{'abcdefgh'[(index * 3) % 8]}{index} summary",
                "payload": {},
                "payload_digest": f"{index + 1:064x}",
                "first_raised_at": at(day - 1),
                "last_raised_at": at(day),
                "last_notified_at": None if notified is None else at(notified),
                "resolved_at": at(day + 1) if resolved else None,
                "occurrence_count": count,
                "suppressed_since_notice": 0,
                "suppressed_total": suppressed,
            }
        )
    await session.execute(insert(alerts), rows)
    await session.commit()


def _state(row: dict[str, Any]) -> int:
    if row["lifecycle"] == "transient":
        return 1  # notice
    return {"open": 0, "resolved": 2}[row["status"]]


ALERTS = Case(
    listing=LISTINGS["alerts.feed"],
    url="/api/v1/alerts",
    other_filters=(("trigger", "watched_access_expanded"), ("status", "open")),
    seed=seed_alerts,
    rows=lambda body: body["items"],
    ident=lambda row: row["alert_key"],
    values={
        "state": _state,
        "summary": lambda r: folded(r["summary"]),
        "watch_label": lambda r: folded(r["watch_label"]),
        "last_raised_at": lambda r: when(r["last_raised_at"]),
        "first_raised_at": lambda r: when(r["first_raised_at"]),
        "last_notified_at": lambda r: when(r["last_notified_at"]),
        "occurrence_count": lambda r: r["occurrence_count"],
        "suppressed_total": lambda r: r["suppressed_total"],
        "trigger": lambda r: folded(r["trigger"]),
    },
)

ALERT_KEY = f"{1:064x}"
_TRANSITION = order("raised", "reopened", "repeated", "suppressed", "resolved")
_SUPPRESSION = order("identical_content", "within_cooldown", "watch_disabled")


async def seed_alert_events(session: AsyncSession) -> None:
    """One alert (the first seeded) with occurrences that vary every key, and tie."""
    await seed_alerts(session)
    shapes = [
        # transition, suppression reason, notified, folds, summary, occurred day, recorded day
        ("raised", None, True, 1, "b raised", 1, 1),
        ("suppressed", "within_cooldown", False, 1, "A held back", 2, 2),
        ("suppressed", "identical_content", False, 1, "c same again", 2, 3),
        ("repeated", None, True, 3, "d repeated", 4, 4),
        ("suppressed", "watch_disabled", False, 1, "e disabled", 5, 5),
        ("resolved", None, True, 1, "f resolved", 6, 5),
        ("reopened", None, True, 1, "g reopened", 7, 7),
    ]
    await session.execute(
        insert(alert_events),
        [
            {
                "event_id": _uuid(0xA100 + index),
                "alert_key": ALERT_KEY,
                "transition": transition,
                "trigger": "watched_resource_acl_changed",
                "suppression_reason": reason,
                "summary": summary,
                "payload": {},
                "payload_digest": f"{index + 1:064x}",
                "folds": folds,
                "notified": notified,
                "occurred_at": at(occurred),
                "recorded_at": at(recorded),
            }
            for index, (transition, reason, notified, folds, summary, occurred, recorded) in (
                enumerate(shapes)
            )
        ],
    )
    # another alert's occurrence must never appear in this alert's list
    await session.execute(
        insert(alert_events),
        [
            {
                "event_id": _uuid(0xA1FF),
                "alert_key": f"{2:064x}",
                "transition": "raised",
                "trigger": "watched_group_membership_changed",
                "suppression_reason": None,
                "summary": "elsewhere",
                "payload": {},
                "payload_digest": f"{99:064x}",
                "folds": 1,
                "notified": True,
                "occurred_at": at(1),
                "recorded_at": at(1),
            }
        ],
    )
    await session.commit()


ALERT_EVENTS = Case(
    listing=LISTINGS["alerts.events"],
    url=f"/api/v1/alerts/{ALERT_KEY}",
    seed=seed_alert_events,
    rows=lambda body: body["events"],
    page=lambda body: body["events_page"],
    ident=lambda row: row["event_id"],
    values={
        "occurred_at": lambda r: when(r["occurred_at"]),
        "recorded_at": lambda r: when(r["recorded_at"]),
        "transition": lambda r: _TRANSITION[r["transition"]],
        "notified": lambda r: r["notified"],
        "folds": lambda r: r["folds"],
        "suppression_reason": lambda r: (
            None if r["suppression_reason"] is None else _SUPPRESSION[r["suppression_reason"]]
        ),
        "summary": lambda r: folded(r["summary"]),
    },
)

# ---------------------------------------------------------------------------- principals

RUN = uuid.UUID("00000000-0000-0000-0000-0000000000aa")


def observed(day: int = 0) -> dict[str, Any]:
    """The provenance columns every current-state row carries."""
    return {
        "source_key": "sorting-test",
        "first_observed_at": at(day),
        "first_observed_run_id": RUN,
        "last_observed_at": at(day + 1),
        "last_observed_run_id": RUN,
        "created_at": at(day),
        "updated_at": at(day),
    }


def _principal(
    sid: str, kind: str, day: int, *, host: str | None = None, **names: Any
) -> dict[str, Any]:
    return {
        "principal_key": sid if host is None else f"{host}|{sid}",
        "sid": sid,
        "principal_kind": kind,
        "host_key": host,
        "domain_sid": None,
        "display_name": None,
        "sam_account_name": None,
        "user_principal_name": None,
        "distinguished_name": None,
        "group_scope": None,
        "group_type": None,
        "enabled": None,
        "is_deleted": False,
        "unresolved_reason": None,
        "last_known_name": None,
        **names,
        **observed(day),
    }


D = "S-1-5-21-1-2-3-"


async def seed_principals(session: AsyncSession) -> None:
    rows = [
        _principal(
            D + "1104",
            "user",
            1,
            display_name="alice",
            sam_account_name="aa1",
            enabled=True,
            user_principal_name="alice@x",
        ),
        _principal(D + "512", "user", 2, display_name="Bob", sam_account_name="bb2", enabled=False),
        _principal(D + "2001", "user", 3, sam_account_name="carol", enabled=True),
        _principal(D + "1500", "user", 4, user_principal_name="dave@x", enabled=None),
        _principal(D + "1600", "managed_service_account", 5, last_known_name="Erin"),
        _principal("weird-sid-value", "user", 6, display_name="frank", enabled=True),
        _principal(D + "700", "user", 7),
        _principal(D + "3000", "domain_group", 1, display_name="Finance", group_scope="global"),
        _principal(D + "3001", "domain_group", 2, display_name="admins", group_scope="universal"),
        _principal(
            D + "3002", "domain_group", 3, sam_account_name="staff", group_scope="domain_local"
        ),
        _principal(
            "S-1-5-32-544",
            "local_group",
            4,
            host="zfs01",
            display_name="Local Admins",
            group_scope="builtin_local",
        ),
        _principal(D + "3003", "domain_group", 5, display_name="eng"),
    ]
    await session.execute(insert(principals), rows)
    edges: list[dict[str, Any]] = []
    for group, member, kind, host in [
        (D + "3000", D + "1104", "directory_group_member", None),
        (D + "3000", D + "512", "directory_group_member", None),
        (D + "3000", D + "3001", "directory_group_member", None),
        (D + "3001", D + "1104", "directory_group_member", None),
        (D + "3001", D + "2001", "primary_group", None),
        (D + "3002", D + "1104", "directory_group_member", None),
        (D + "3002", D + "9999", "directory_group_member", None),  # a member nothing describes
        ("zfs01|S-1-5-32-544", D + "1104", "local_group_member", "zfs01"),
    ]:
        edges.append(
            {
                "edge_key": f"{group}->{member}|{kind}",
                "group_key": group,
                "member_key": member,
                "group_sid": group.split("|")[-1],
                "member_sid": member,
                "edge_kind": kind,
                "host_key": host,
                "member_kind": None,
                "is_foreign_security_principal": member.endswith("9999"),
                **observed(len(edges)),
            }
        )
    await session.execute(insert(membership_edges), edges)
    await session.commit()


def label(row: dict[str, Any]) -> str:
    for field_name in (
        "display_name",
        "sam_account_name",
        "user_principal_name",
        "last_known_name",
    ):
        if row.get(field_name) is not None:
            return str(row[field_name]).casefold()
    return str(row["sid"]).casefold()


def sid_array(row: dict[str, Any]) -> tuple[int, ...] | None:
    parts = str(row["sid"]).split("-")
    if parts[0] != "S" or not all(p.isdigit() for p in parts[1:]) or len(parts) < 3:
        return None
    return tuple(int(p) for p in parts[1:])


PRINCIPAL_VALUES = {
    "principal_key": lambda r: r["key"],
    "name": label,
    "sam_account_name": lambda r: folded(r["sam_account_name"]),
    "user_principal_name": lambda r: folded(r["user_principal_name"]),
    "sid": sid_array,
    "enabled": lambda r: r["enabled"],
    "direct_group_count": lambda r: r["direct_group_count"],
    "direct_member_count": lambda r: r["direct_member_count"],
    "kind": lambda r: order(
        "user",
        "managed_service_account",
        "domain_group",
        "local_group",
        "computer",
        "well_known",
        "foreign_security_principal",
        "unresolved",
    )[r["kind"]],
    "group_scope": lambda r: (
        None
        if r["group_scope"] is None
        else order("global", "domain_local", "universal", "builtin_local", "unknown")[
            r["group_scope"]
        ]
    ),
}


def _principal_case(kind: str) -> Case:
    return Case(
        listing=LISTINGS["identity.principals"],
        label=kind,
        url="/api/v1/principals",
        params={"kind": kind},
        other_filters=(("exclude_local", "true"), ("q", "al")),
        seed=seed_principals,
        rows=lambda body: body["items"],
        ident=lambda row: row["key"],
        values=PRINCIPAL_VALUES,
    )


USERS = _principal_case("users")
GROUPS = _principal_case("groups")

# --------------------------------------------------------------------- direct memberships


def _edge_cases() -> tuple[Case, ...]:
    def values(side: str) -> dict[str, Any]:
        return {
            "counterpart_key": lambda r: r["principal"]["key"],
            "principal": lambda r: label(r["principal"]),
            "edge_kind": lambda r: order(
                "directory_group_member",
                "primary_group",
                "local_group_member",
                "well_known_implicit",
            )[r["edge_kind"]],
            "first_observed_at": lambda r: when(r["first_observed_at"]),
            "last_observed_at": lambda r: when(r["last_observed_at"]),
            "is_foreign_security_principal": lambda r: r["is_foreign_security_principal"],
        }

    return (
        Case(
            listing=LISTINGS["identity.group_members"],
            url=f"/api/v1/groups/{D}3000/members",
            seed=seed_principals,
            rows=lambda body: body["items"],
            ident=lambda row: row["edge_key"],
            values=values("members"),
            walk_limit=2,
            other_filters=(),
            expects_missing=False,
        ),
        Case(
            listing=LISTINGS["identity.principal_groups"],
            url=f"/api/v1/principals/{D}1104/groups",
            params={"scope": "direct"},
            seed=seed_principals,
            rows=lambda body: body["items"],
            ident=lambda row: row["edge_key"],
            values=values("groups"),
            walk_limit=2,
            other_filters=(),
            expects_missing=False,
        ),
    )


_KINDS = order(
    "user",
    "managed_service_account",
    "domain_group",
    "local_group",
    "computer",
    "well_known",
    "foreign_security_principal",
    "unresolved",
)


async def seed_nested_groups(session: AsyncSession) -> None:
    """The principals, plus nesting three deep: Finance > admins > eng > Erin, frank, a nameless."""
    await seed_principals(session)
    await session.execute(
        insert(membership_edges),
        [
            {
                "edge_key": f"{group}->{member}|directory_group_member",
                "group_key": group,
                "member_key": member,
                "group_sid": group,
                "member_sid": member,
                "edge_kind": "directory_group_member",
                "host_key": None,
                "member_kind": None,
                "is_foreign_security_principal": False,
                **observed(day),
            }
            for day, (group, member) in enumerate(
                [
                    (D + "3001", D + "3003"),
                    (D + "3003", D + "1600"),
                    (D + "3003", "weird-sid-value"),
                    (D + "3003", D + "700"),
                    (D + "3002", D + "3003"),
                ]
            )
        ],
    )
    await session.commit()


def _chain(row: dict[str, Any]) -> tuple[str, ...] | None:
    return tuple(label(p) for p in row["path_principals"]) or None


def _effective_values() -> dict[str, Any]:
    return {
        "depth": lambda r: r["depth"],
        "principal": lambda r: label(r["principal"]),
        "sid": lambda r: sid_array(r["principal"]),
        "kind": lambda r: _KINDS.get(r["principal"]["kind"]),
        "chain": _chain,
        "via_foreign_security_principal": lambda r: r["via_foreign_security_principal"],
    }


EFFECTIVE_MEMBERS = Case(
    listing=LISTINGS["identity.effective_members"],
    url=f"/api/v1/groups/{D}3000/effective-members",
    params={"include": "all"},
    seed=seed_nested_groups,
    rows=lambda body: body["items"],
    ident=lambda row: row["principal"]["key"],
    values=_effective_values(),
    walk_limit=2,
    expects_missing=True,
)
EFFECTIVE_GROUPS = Case(
    listing=LISTINGS["identity.effective_groups"],
    url=f"/api/v1/principals/{D}1600/groups",
    params={"scope": "effective"},
    seed=seed_nested_groups,
    rows=lambda body: body["items"],
    ident=lambda row: row["principal"]["key"],
    values=_effective_values(),
    walk_limit=2,
    expects_missing=False,
)

# ------------------------------------------------------------- servers, shares and ACLs

ALICE, BOB, CAROL, DAVE, ERIN, NAMELESS, ORPHAN = (
    D + "1104",
    D + "512",
    D + "2001",
    D + "1500",
    D + "1600",
    D + "700",
    D + "9998",
)


async def seed_estate(session: AsyncSession) -> None:
    """Servers, shares, share ACLs and one directory's ACL, over the seeded principals."""
    await seed_principals(session)
    await session.execute(
        insert(servers),
        [
            {
                "server_key": key,
                "name": name,
                "dns_host_name": dns,
                "netbios_name": netbios,
                "computer_sid": csid,
                "domain_sid": dsid,
                "is_domain_member": member,
                "operating_system": os_,
                **observed(day),
            }
            for day, (key, name, dns, netbios, csid, dsid, member, os_) in enumerate(
                [
                    (
                        "alpha",
                        "Alpha",
                        "alpha.corp",
                        "ALPHA",
                        D + "1000",
                        D + "1",
                        True,
                        "Windows Server 2022",
                    ),
                    (
                        "bravo",
                        "bravo",
                        None,
                        "BRAVO",
                        D + "999",
                        D + "1",
                        False,
                        "windows server 2019",
                    ),
                    ("charlie", "Charlie", "charlie.corp", None, "not-a-sid", None, None, None),
                    ("delta", "delta", None, None, None, D + "2", True, "Windows Server 2022"),
                    ("echo", "Echo", "echo.corp", "ECHO", D + "1000", D + "1", False, None),
                    ("foxtrot", "foxtrot", None, None, None, None, None, "Windows Server 2016"),
                ]
            )
        ],
    )
    # (server, name, type, local path, description, limit, caching, special)
    shares = [
        ("alpha", "archive", "disk", "D:\\arch", "old files", None, "manual", False),
        ("alpha", "Backup", "disk", None, None, 10, None, None),
        ("alpha", "C$", "disk", "C:\\", "Default share", None, None, True),
        ("alpha", "data", "disk", "E:\\data", "Data", 100, "manual", False),
        ("alpha", "IPC$", "ipc", None, "Remote IPC", None, None, True),
        ("alpha", "Printers", "print", None, "printer queue", None, "none", None),
        ("bravo", "docs", "disk", "D:\\docs", None, None, None, None),
        ("bravo", "tools$", "disk", "D:\\tools", "hidden", 5, "manual", False),
        ("charlie", "media", "device", None, None, None, None, None),
        ("charlie", "ADMIN$", "disk", "C:\\Windows", "Remote Admin", None, None, True),
        ("echo", "x", "unknown", None, None, None, None, None),
    ]
    await session.execute(
        insert(smb_shares),
        [
            {
                "share_key": f"{server}|{name.casefold()}",
                "server_key": server,
                "name": name,
                "local_path": path,
                "share_type": kind,
                "description": description,
                "concurrent_user_limit": limit,
                "caching_mode": caching,
                "is_special": special,
                **observed(index),
            }
            for index, (
                server,
                name,
                kind,
                path,
                description,
                limit,
                caching,
                special,
            ) in enumerate(shares)
        ],
    )
    # (share, trustee, type, right token, mask, permission, order index)
    aces = [
        ("alpha|data", ALICE, "allow", "read", None, "read", 0),
        ("alpha|data", BOB, "deny", "0x001301bf", 0x1301BF, None, 1),
        ("alpha|data", CAROL, "allow", "change", None, "change", None),
        ("alpha|data", DAVE, "allow", "full", None, "full", 2),
        ("alpha|data", ALICE, "allow", "0x001f01ff", 0x1F01FF, None, 3),
        ("alpha|data", ORPHAN, "allow", "read", None, "read", None),
        ("alpha|data", ERIN, "deny", "read", None, "read", 4),
        ("alpha|data", NAMELESS, "allow", "0x00120089", 0x120089, None, 5),
        ("alpha|archive", ALICE, "allow", "read", None, "read", 0),
        ("alpha|backup", ALICE, "deny", "full", None, "full", 0),
        ("bravo|docs", ALICE, "allow", "change", None, "change", None),
        ("bravo|docs", BOB, "allow", "read", None, "read", 0),
        ("charlie|media", ALICE, "allow", "0x00120089", 0x120089, None, 1),
        ("zulu|ghost", ALICE, "allow", "full", None, "full", 0),
        ("echo|x", ALICE, "allow", "read", None, "read", 0),
    ]
    await session.execute(
        insert(smb_share_aces),
        [
            {
                "ace_key": f"{share}|{trustee.casefold()}|{kind}|{token}",
                "share_key": share,
                "trustee_sid": trustee,
                "trustee_key": trustee,
                "ace_type": kind,
                "access_mask": mask,
                "permission": permission,
                "right_token": token,
                "order_index": index,
                **observed(position),
            }
            for position, (share, trustee, kind, token, mask, permission, index) in enumerate(aces)
        ],
    )
    # (trustee, type, mask, flags, inherited from, order index)
    directories = ("\\\\alpha\\data\\proj", "\\\\alpha\\data")
    ntfs = [
        (ALICE, "allow", 0x1F01FF, 0x03, None, 0),
        (BOB, "deny", 0x120089, 0x00, None, 1),
        (CAROL, "allow", 0x1301BF, 0x13, "\\\\alpha\\data", None),
        (DAVE, "allow", 0x1F01FF, 0x0B, None, 2),
        (ORPHAN, "allow", 0x120089, 0x10, "\\\\alpha\\data", 3),
        (ERIN, "deny", 0x100000, 0x14, None, None),
        (NAMELESS, "allow", 0x1301BF, 0x12, "\\\\alpha", 4),
        (ALICE, "deny", 0x000001, 0x01, None, 5),
    ]
    await session.execute(
        insert(ntfs_aces),
        [
            {
                "ace_key": f"{directory.casefold()}|{trustee.casefold()}|{kind}|{mask}|{flags}",
                "resource_key": directory.casefold(),
                "trustee_sid": trustee,
                "trustee_key": trustee,
                "ace_type": kind,
                "access_mask": mask,
                "ace_flags": flags,
                "source": "inherited" if flags & 0x10 else "explicit",
                "inherited_from": origin if flags & 0x10 else None,
                "order_index": index,
                **observed(position),
            }
            for directory in directories
            for position, (trustee, kind, mask, flags, origin, index) in enumerate(ntfs)
        ],
    )
    await session.commit()


async def seed_access(session: AsyncSession) -> None:
    """The estate, plus what the effective-access lists need: references naming each trustee,
    directories with varied ACLs for Alice, and a group ACE with a membership chain behind it."""
    await seed_estate(session)
    extra = [  # (directory, trustee, type, mask)
        ("\\\\alpha\\data\\d3", ALICE, "allow", 0x120089),
        ("\\\\alpha\\data\\d4", ALICE, "allow", 0x1F01FF),
        ("\\\\alpha\\data\\d5", ALICE, "deny", 0x000001),
        ("\\\\alpha\\data\\d6", ALICE, "allow", 0x1301BF),
        ("\\\\alpha\\data", D + "3000", "allow", 0x1301BF),
    ]
    await session.execute(
        insert(ntfs_aces),
        [
            {
                "ace_key": f"{directory.casefold()}|{trustee.casefold()}|{kind}|{mask}|x",
                "resource_key": directory.casefold(),
                "trustee_sid": trustee,
                "trustee_key": trustee,
                "ace_type": kind,
                "access_mask": mask,
                "ace_flags": 0x03,
                "source": "explicit",
                "inherited_from": None,
                "order_index": 0,
                **observed(position),
            }
            for position, (directory, trustee, kind, mask) in enumerate(extra)
        ],
    )
    for table, column, kind in (
        (smb_share_aces, "share_key", ReferenceKind.SMB_ACE),
        (ntfs_aces, "resource_key", ReferenceKind.NTFS_ACE),
    ):
        await session.execute(
            insert(principal_references).from_select(
                [
                    "principal_key",
                    "sid",
                    "reference_kind",
                    "reference_key",
                    "first_observed_at",
                    "first_observed_run_id",
                    "last_observed_at",
                    "last_observed_run_id",
                    "created_at",
                    "updated_at",
                ],
                select(
                    table.c.trustee_key,
                    table.c.trustee_sid,
                    literal(kind.value),
                    table.c[column],
                    table.c.first_observed_at,
                    table.c.first_observed_run_id,
                    table.c.last_observed_at,
                    table.c.last_observed_run_id,
                    table.c.created_at,
                    table.c.updated_at,
                ).distinct(table.c.trustee_key, table.c[column]),
            )
        )
    await session.commit()


def _engine_values(access: Callable[[dict[str, Any]], dict[str, Any]]) -> dict[str, Any]:
    """Access, Rights, Narrower layer and Certainty as the API states them (D-ADG-5 orders)."""
    outcomes = order("granted", "denied", "no_grant")
    layers = order("both", "smb_share", "ntfs", "none")
    certainties = order("certain", "at_most", "at_least", "uncertain")
    return {
        "access": lambda r: outcomes.get(access(r)["outcome"]),
        "rights": lambda r: (
            None if access(r)["rights"]["indeterminate"] else access(r)["rights"]["value"]
        ),
        "layer": lambda r: layers.get(access(r)["limiting_layer"]),
        "certainty": lambda r: certainties[access(r)["certainty"]],
    }


def _access_cases() -> tuple[Case, ...]:
    def resource_key(row: dict[str, Any]) -> str:
        return str(row["resource"]["key"])

    def share_key(row: dict[str, Any]) -> str:
        return str(row["share"]["key"])

    def items(body: dict[str, Any]) -> list[dict[str, Any]]:
        return list(body["items"])

    def through(row: dict[str, Any]) -> str | None:
        keys = [entry["principal"]["key"].casefold() for entry in row["via"]]
        return min(keys) if keys else None

    def make(
        listing: str,
        url: str,
        ident: Callable[[dict[str, Any]], str],
        values: dict[str, Any],
        *,
        expects_missing: bool = True,
        params: dict[str, Any] | None = None,
    ) -> Case:
        return Case(
            listing=LISTINGS[listing],
            url=url,
            seed=seed_access,
            rows=items,
            ident=ident,
            values=values,
            params=params or {},
            walk_limit=2,
            expects_missing=expects_missing,
            allowed=tuple(
                key
                for other in LISTINGS.values()
                if other.route == LISTINGS[listing].route
                for key in other.sort_names
            ),
            default_reachable=listing != "access.principal_resources.evaluated"
            and listing != "access.principal_shares.evaluated",
        )

    person = f"/api/v1/access/principals/{ALICE}"
    return (
        make(
            "access.principal_resources",
            f"{person}/resources",
            resource_key,
            {"resource": resource_key},
            expects_missing=False,
        ),
        make(
            "access.principal_resources.evaluated",
            f"{person}/resources",
            resource_key,
            _engine_values(lambda r: r),
        ),
        make(
            "access.principal_shares",
            f"{person}/shares",
            share_key,
            {
                "share": share_key,
                "server": lambda r: share_key(r).split("|")[0],
                "name": lambda r: folded(r["share"]["name"]),
            },
        ),
        make(
            "access.principal_shares.evaluated",
            f"{person}/shares",
            share_key,
            _engine_values(lambda r: r),
        ),
        make(
            "access.resource_principals",
            "/api/v1/access/resources/%5C%5Calpha%5Cdata/principals",
            lambda r: str(r["principal"]["key"]),
            {
                "key": lambda r: r["principal"]["key"],
                "identity": lambda r: label(r["principal"]),
                "through": through,
                **_engine_values(lambda r: r),
            },
            params={"members": "all"},
        ),
    )


def _trustee_label(row: dict[str, Any]) -> str:
    return label(row["trustee"])


def _ace_values() -> dict[str, Any]:
    return {
        "order_index": lambda r: r["order_index"],
        "ace_type": lambda r: order("deny", "allow")[r["ace_type"]],
        "trustee": _trustee_label,
        "trustee_sid": lambda r: sid_array(r["trustee"]),
        "first_observed_at": lambda r: when(r["provenance"]["first_observed_at"]),
        "last_observed_at": lambda r: when(r["provenance"]["last_observed_at"]),
    }


def _share_acl_values() -> dict[str, Any]:
    return {
        **_ace_values(),
        # levels before masks; a level by its position, a mask by its value
        "right": lambda r: (
            (0, order("read", "change", "full")[r["permission"]])
            if r["permission"] is not None
            else (1, r["access_mask"])
        ),
        "access_mask": lambda r: r["access_mask"],
        "permission": lambda r: (
            None if r["permission"] is None else order("read", "change", "full")[r["permission"]]
        ),
    }


def _ntfs_acl_values() -> dict[str, Any]:
    return {
        **_ace_values(),
        "access_mask": lambda r: r["access_mask"],
        "rights": lambda r: r["access_mask"],
        "ace_flags": lambda r: r["ace_flags"],
        "source": lambda r: order("explicit", "inherited")[r["source"]],
        "inherited_from": lambda r: folded(r["inherited_from"]),
        "is_inheritable": lambda r: r["is_inheritable"],
        "applies_to_this_object": lambda r: r["applies_to_this_object"],
    }


def _share_values(summary: Callable[[dict[str, Any]], dict[str, Any] | None]) -> dict[str, Any]:
    """Share columns as the API renders them (the derived ones are the API's, not the SQL's)."""

    def of(field_name: str, fold: bool = False) -> Callable[[dict[str, Any]], Any]:
        def read(row: dict[str, Any]) -> Any:
            share = summary(row)
            value = None if share is None else share[field_name]
            return folded(value) if fold else value

        return read

    kinds = order("disk", "print", "ipc", "device", "unknown")
    return {
        "share": lambda r: r["share_key"],
        "server": lambda r: r["share_key"].split("|")[0],
        "name": of("name", True),
        "share_type": lambda r: (
            None if (share := summary(r)) is None else kinds[share["share_type"]]
        ),
        "local_path": of("local_path", True),
        "description": of("description", True),
        "concurrent_user_limit": of("concurrent_user_limit"),
        "caching_mode": of("caching_mode", True),
        "is_special": of("is_special"),
        "is_hidden": of("is_hidden"),
        "is_administrative": of("is_administrative"),
        "carries_file_permissions": of("carries_file_permissions"),
    }


def _share_rows(body: dict[str, Any]) -> list[dict[str, Any]]:
    return [{"share_key": item["key"], "summary": item} for item in body["items"]]


def _trustee_share_rows(body: dict[str, Any]) -> list[dict[str, Any]]:
    return [{"share_key": item["share_key"], "summary": item["share"]} for item in body["items"]]


LISTING_SHARES = LISTINGS["resources.shares"]
SERVERS = Case(
    listing=LISTINGS["resources.servers"],
    url="/api/v1/servers",
    seed=seed_estate,
    rows=lambda body: body["items"],
    ident=lambda row: row["key"],
    values={
        "server_key": lambda r: r["key"],
        "name": lambda r: folded(r["name"]),
        "dns_host_name": lambda r: folded(r["dns_host_name"]),
        "netbios_name": lambda r: folded(r["netbios_name"]),
        "computer_sid": lambda r: (
            sid_array({"sid": r["computer_sid"]}) if r["computer_sid"] else None
        ),
        "domain_sid": lambda r: sid_array({"sid": r["domain_sid"]}) if r["domain_sid"] else None,
        "is_domain_member": lambda r: r["is_domain_member"],
        "operating_system": lambda r: folded(r["operating_system"]),
        "share_count": lambda r: r["share_count"],
    },
)
SERVER_SHARES = Case(
    listing=LISTINGS["resources.server_shares"],
    url="/api/v1/servers/alpha/shares",
    seed=seed_estate,
    rows=_share_rows,
    ident=lambda row: row["share_key"],
    values=_share_values(lambda r: r["summary"]),
    expects_missing=True,
)
TRUSTEE_SHARES = Case(
    listing=LISTINGS["resources.trustee_shares"],
    url=f"/api/v1/principals/{ALICE}/shares",
    seed=seed_estate,
    rows=_trustee_share_rows,
    ident=lambda row: row["share_key"],
    values=_share_values(lambda r: r["summary"]),
    walk_limit=2,
)
ALL_SHARES = Case(
    listing=LISTING_SHARES,
    url="/api/v1/shares",
    seed=seed_estate,
    rows=_share_rows,
    ident=lambda row: row["share_key"],
    other_filters=(("server", "bravo"), ("q", "ab")),
    values={
        **{
            ("key" if name == "share" else "server_key" if name == "server" else name): read
            for name, read in _share_values(lambda r: r["summary"]).items()
        },
        "unc_path": lambda r: folded(r["summary"]["unc_path"]),
    },
)
SHARE_ACL = Case(
    listing=LISTINGS["resources.share_acl"],
    url="/api/v1/shares/alpha%7Cdata/acl",
    seed=seed_estate,
    rows=lambda body: body["entries"],
    ident=lambda row: row["ace_key"],
    values=_share_acl_values(),
)
ROOT_ACL = Case(
    listing=LISTINGS["resources.root_acl"],
    url="/api/v1/shares/alpha%7Cdata/root-acl",
    seed=seed_estate,
    rows=lambda body: body["entries"],
    ident=lambda row: row["ace_key"],
    values=_ntfs_acl_values(),
)
RESOURCE_ACL = Case(
    listing=LISTINGS["resources.resource_acl"],
    url="/api/v1/resources/%5C%5Calpha%5Cdata%5Cproj/acl",
    seed=seed_estate,
    rows=lambda body: body["entries"],
    ident=lambda row: row["ace_key"],
    values=_ntfs_acl_values(),
)


# ------------------------------------------------------------------------------ directories

#: (path, share key, local path, owner, group, dacl present, protected, inheritance on,
#:  boundary, declared ACEs, depth, kind, reason). Paths keep letters and digits apart from the
#:  separators, so their order is the same under every collation.
DIRECTORY_ROWS = (
    (
        "\\\\alpha\\data",
        "alpha|data",
        "E:\\data",
        D + "1104",
        D + "512",
        True,
        False,
        True,
        True,
        3,
        0,
        "directory",
        "share_root",
    ),
    (
        "\\\\alpha\\data\\Proj",
        "alpha|data",
        "E:\\data\\Proj",
        D + "512",
        D + "512",
        True,
        True,
        False,
        True,
        2,
        1,
        "directory",
        "protected_dacl",
    ),
    (
        "\\\\alpha\\data\\Proj\\a1",
        "alpha|data",
        None,
        D + "1104",
        None,
        True,
        False,
        True,
        False,
        1,
        2,
        "directory",
        None,
    ),
    (
        "\\\\alpha\\data\\Proj\\b2",
        "alpha|data",
        None,
        "not-a-sid",
        D + "700",
        False,
        False,
        True,
        True,
        0,
        2,
        "file",
        "parent_null_dacl",
    ),
    (
        "\\\\alpha\\data\\c3",
        "alpha|data",
        "E:\\data\\c3",
        None,
        None,
        True,
        False,
        True,
        False,
        0,
        None,
        "directory",
        None,
    ),
    (
        "\\\\alpha\\logs",
        "alpha|logs",
        "E:\\logs",
        D + "1500",
        D + "512",
        True,
        False,
        True,
        True,
        4,
        0,
        "directory",
        "share_root",
    ),
    (
        "\\\\bravo\\docs",
        "bravo|docs",
        None,
        D + "1104",
        D + "1500",
        True,
        False,
        True,
        True,
        1,
        0,
        "directory",
        "share_root",
    ),
    (
        "\\\\bravo\\docs\\d4",
        "bravo|docs",
        None,
        D + "512",
        D + "1500",
        True,
        False,
        True,
        False,
        1,
        1,
        "file",
        None,
    ),
    (
        "\\\\charlie\\media",
        "charlie|media",
        "D:\\media",
        None,
        None,
        False,
        False,
        True,
        True,
        0,
        0,
        "directory",
        "share_root",
    ),
    (
        "\\\\charlie\\media\\e5",
        "charlie|media",
        "D:\\media\\e5",
        D + "512",
        None,
        True,
        True,
        False,
        True,
        2,
        1,
        "directory",
        "protected_dacl",
    ),
)


async def seed_directories(session: AsyncSession) -> None:
    """Directory rows that vary every column of the row view, with missing values and ties."""
    await session.execute(
        insert(ntfs_resources),
        [
            {
                "resource_key": path.casefold(),
                "path": path,
                "server_key": share.partition("|")[0],
                "share_key": share,
                "local_path": local,
                "owner_sid": owner,
                "group_sid": group,
                "dacl_present": present,
                "dacl_protected": protected,
                "inheritance_enabled": inherits,
                "is_acl_boundary": boundary,
                "ace_count": aces,
                "depth_from_share_root": depth,
                "resource_kind": kind,
                "boundary_reason": reason,
                **observed(index),
            }
            for index, (
                path,
                share,
                local,
                owner,
                group,
                present,
                protected,
                inherits,
                boundary,
                aces,
                depth,
                kind,
                reason,
            ) in enumerate(DIRECTORY_ROWS)
        ],
    )
    await session.commit()


def _sid_or_none(value: str | None) -> tuple[int, ...] | None:
    return sid_array({"sid": value}) if value else None


DIRECTORIES = Case(
    listing=LISTINGS["resources.directories"],
    url="/api/v1/directories",
    seed=seed_directories,
    rows=lambda body: body["items"],
    ident=lambda row: row["key"],
    other_filters=(
        ("server", "bravo"),
        ("share", "alpha|data"),
        ("acl_boundary", "true"),
        ("resource_kind", "file"),
        ("q", "\\\\alpha\\"),
    ),
    values={
        "path": lambda r: folded(r["path"]),
        "key": lambda r: r["key"],
        "server_key": lambda r: r["server_key"],
        "share_key": lambda r: r["share_key"],
        "local_path": lambda r: folded(r["local_path"]),
        "is_share_root": lambda r: r["is_share_root"],
        "depth_from_share_root": lambda r: r["depth_from_share_root"],
        "owner_sid": lambda r: _sid_or_none(r["owner_sid"]),
        "group_sid": lambda r: _sid_or_none(r["group_sid"]),
        "dacl_present": lambda r: r["dacl_present"],
        "dacl_protected": lambda r: r["dacl_protected"],
        "inheritance_enabled": lambda r: r["inheritance_enabled"],
        "is_acl_boundary": lambda r: r["is_acl_boundary"],
        "grants_everyone_full_access": lambda r: r["grants_everyone_full_access"],
        "denies_everyone": lambda r: r["denies_everyone"],
        "declared_ace_count": lambda r: r["declared_ace_count"],
        "resource_kind": lambda r: r["resource_kind"],
        "parent_path": lambda r: folded(r["parent_path"]),
        "boundary_reason": lambda r: r["boundary_reason"],
    },
)


# ---------------------------------------------------------------------------- scan runs


def _uuid(n: int) -> uuid.UUID:
    return uuid.UUID(int=n)


async def seed_scan_runs(session: AsyncSession) -> None:
    sources = [
        ("active_directory", "dc01", "ldap", "1.0", None),
        ("smb", "fs01", "rpc", "1.1", "\\\\fs01"),
        ("ntfs", "fs02", "win32", None, "\\\\fs02\\data"),
        ("local_groups", "fs01", "rpc", "1.0", None),
    ]
    await session.execute(
        insert(collector_sources),
        [
            {
                "id": index + 1,
                "fingerprint": f"{index + 1:064x}",
                "collector": collector,
                "collector_host": host,
                "method": method,
                "collector_version": version,
                "target": target,
                "first_seen_at": at(0),
                "last_seen_at": at(1),
            }
            for index, (collector, host, method, version, target) in enumerate(sources)
        ],
    )
    # (source, status, day, hours long or None, mode, job, batches, applied, affirmed, errors, why)
    runs = [
        (1, "succeeded", 1, 2, "full", "nightly", 3, 500, 0, 0, None),
        (2, "failed", 2, 1, "full", None, 1, 10, 0, 4, "short"),
        (3, "partial", 3, 5, "reconcile", "weekly", 2, 300, 20, 2, None),
        (4, "running", 4, None, "full", "nightly", 0, 0, 0, 0, None),
        (1, "pending", 4, None, "delta", None, 0, 0, 0, 0, None),
        (2, "canceled", 5, 1, "full", "ad-hoc", 1, 5, 0, 0, None),
        (3, "succeeded", 6, 3, "delta", "hourly", 4, 300, 20, 0, None),
        (4, "failed", 6, 2, "full", "nightly", 1, 0, 0, 9, "no batches"),
        (1, "succeeded", 2, 6, "full", "weekly", 5, 100, 7, 0, None),
        (2, "partial", 1, 1, "delta", "hourly", 2, 100, 7, 1, "fewer batches"),
    ]
    await session.execute(
        insert(scan_runs),
        [
            {
                "run_id": _uuid(index + 1),
                "source_id": source,
                "status": status,
                "incremental": mode == "delta",
                "started_at": at(day),
                "completed_at": None if hours is None else at(day) + dt.timedelta(hours=hours),
                "batch_count_received": batches,
                "observation_count_applied": applied,
                "affirmation_count_applied": affirmed,
                "error_count": errors,
                "mode": mode,
                "job": job,
                "downgrade_reason": why,
                "created_at": at(day),
                "updated_at": at(day),
            }
            for index, (
                source,
                status,
                day,
                hours,
                mode,
                job,
                batches,
                applied,
                affirmed,
                errors,
                why,
            ) in enumerate(runs)
        ],
    )
    await session.commit()


SCAN_RUNS = Case(
    listing=LISTINGS["collectors.scan_runs"],
    url="/api/v1/scan-runs",
    seed=seed_scan_runs,
    rows=lambda body: body["items"],
    ident=lambda row: row["run_id"],
    other_filters=(("collector", "smb"), ("status", "failed")),
    values={
        "started_at": lambda r: when(r["started_at"]),
        "completed_at": lambda r: when(r["completed_at"]),
        "status": lambda r: order(
            "failed", "partial", "canceled", "running", "pending", "succeeded"
        )[r["status"]],
        "incremental": lambda r: r["incremental"],
        "collector": lambda r: folded(r["collector"]),
        "collector_host": lambda r: folded(r["collector_host"]),
        "method": lambda r: folded(r["method"]),
        "collector_version": lambda r: folded(r["collector_version"]),
        "target": lambda r: folded(r["target"].replace("\\", "")) if r["target"] else None,
        "mode": lambda r: folded(r["mode"]),
        "job": lambda r: folded(r["job"]),
        "batch_count_received": lambda r: r["batch_count_received"],
        "observation_count_applied": lambda r: r["observation_count_applied"],
        "affirmation_count_applied": lambda r: r["affirmation_count_applied"],
        "error_count": lambda r: r["error_count"],
        "downgrade_reason": lambda r: folded(r["downgrade_reason"]),
    },
)


async def seed_error_groups(session: AsyncSession) -> None:
    """Runs, then errors across seven codes: ties in count, no target, no time at all."""
    await seed_scan_runs(session)
    # (run, code, target, occurred day or None); runs 4 and 5 never completed
    shapes = [
        (2, "access_denied", "fs01hr", 2),
        (2, "access_denied", "fs01finance", 2),
        (3, "access_denied", "fs02data", 3),
        (3, "access_denied", None, None),
        (3, "access_denied", "fs02data", 4),
        (2, "timeout", "fs01", 2),
        (3, "timeout", "fs02", 3),
        (8, "timeout", "fs03", 6),
        (8, "timeout", "fs04", 6),
        (8, "timeout", "fs05", 6),
        (1, "ldap_bind", "dc01", 1),
        (1, "ldap_bind", None, 1),
        (4, "rpc_unavailable", None, None),
        (4, "rpc_unavailable", None, None),
        (4, "rpc_unavailable", None, None),
        (5, "unreachable", None, None),
        (9, "zeta_unknown", "btarget", 2),
        (10, "zeta_unknown", "Atarget", 1),
    ]
    await session.execute(
        insert(scan_run_errors),
        [
            {
                "run_id": _uuid(run),
                "code": code,
                "message": "m",
                "target": target,
                "occurred_at": None if day is None else at(day),
            }
            for run, code, target, day in shapes
        ],
    )
    await session.commit()


def _sample(row: dict[str, Any]) -> str | None:
    return folded(row["sample_targets"][0]) if row["sample_targets"] else None


ERROR_GROUPS = Case(
    listing=LISTINGS["collection.error_groups"],
    url="/api/v1/collection/operations",
    seed=seed_error_groups,
    rows=lambda body: body["errors"],
    page=lambda body: body["errors_page"],
    ident=lambda row: row["code"],
    walk_limit=2,
    values={
        "code": lambda r: folded(r["code"]),
        "count": lambda r: r["count"],
        "collectors": lambda r: ",".join(sorted(r["collectors"])).casefold(),
        "latest_occurred_at": lambda r: when(r["latest_occurred_at"]),
        "examples": _sample,
    },
)

# -------------------------------------------------------------------------- governance

CAMPAIGN = _uuid(0xCA00)


async def seed_governance(session: AsyncSession) -> None:
    digest = "ab" * 32
    # (name, status, day, due offset or None, items, activated, closed, focus, requirement)
    campaigns = [
        ("Quarterly finance", "active", 1, 30, 12, True, False, "resource", "standard"),
        ("annual hr", "closed", 2, None, 5, True, True, "resource", "always"),
        ("Draft one", "draft", 3, 10, 0, False, False, "principal", "standard"),
        ("beta review", "active", 3, None, 5, True, False, "principal", "standard"),
        ("Contractors", "canceled", 5, 20, 0, False, False, "resource", "always"),
        ("zeta audit", "closed", 5, 7, 12, True, True, "principal", "standard"),
    ]
    rows = []
    for index, (name, status, day, due, count, activated, closed, focus, need) in enumerate(
        campaigns
    ):
        generated = status != "draft"
        rows.append(
            {
                "campaign_id": _uuid(0xCA00 + index) if index else CAMPAIGN,
                "name": name,
                "description": None,
                "focus": focus,
                "status": status,
                "baseline_at": at(day),
                "due_at": None if due is None else at(day + due),
                "comment_requirement": need,
                "snapshot_digest": digest if generated else None,
                "item_count": count,
                "excluded_counts": {},
                "generated_at": at(day + 1) if generated else None,
                "activated_at": at(day + 2) if activated else None,
                "closed_at": at(day + 3) if closed else None,
                "closed_by_subject": "closer" if closed else None,
                "created_by_subject": ["Admin", "bob", "carol", "Admin", "dave", "bob"][index],
                "created_at": at(day),
                "updated_at": at(day),
            }
        )
    await session.execute(insert(review_campaigns), rows)
    # (target, principal sid, display name, grants, certainty, status, kind)
    items = [
        ("\\\\fs01\\fin", D + "1104", "alice", 1, "observed", "pending", "share"),
        ("\\\\fs01\\hr", D + "512", "Bob", 2, "inferred", "decided", "share"),
        ("\\\\fs02\\data", D + "1104", "alice", 3, "observed", "decided", "resource"),
        ("\\\\fs02\\eng", D + "700", None, 1, "unobserved", "pending", "resource"),
        ("\\\\fs03\\ops", D + "2001", "carol", 2, "backfilled", "pending", "share"),
        ("\\\\fs03\\ops\\x", D + "1500", None, 1, "observed", "decided", "resource"),
        ("\\\\fs04\\a", D + "9999", "Zed", 4, "inferred", "pending", "resource"),
        ("\\\\fs04\\b", D + "512", "Bob", 2, "observed", "pending", "share"),
    ]

    def grant(n: int, kind: str) -> dict[str, Any]:
        return {
            "target_kind": kind,
            "ace_key": f"ace{n}",
            "trustee_sid": D + "1",
            "trustee_key": D + "1",
            "ace_type": "allow",
            "access_mask": 1,
            "permission": None,
            "ace_flags": 0,
            "source": "explicit" if kind == "resource" else None,
            "inherited_from": None,
            "order_index": n,
            "version_id": n,
            "observed_from": at(0).isoformat(),
            "last_confirmed_at": at(1).isoformat(),
            "certainty": "observed",
        }

    await session.execute(
        insert(review_items),
        [
            {
                "item_id": _uuid(0x1000 + index),
                "campaign_id": CAMPAIGN,
                "focus": "resource",
                "target_kind": kind,
                "target_key": target.casefold(),
                "target_path": target,
                "principal_key": sid,
                "principal_sid": sid,
                "principal_display_name": name,
                "grants": [grant(n, kind) for n in range(count)],
                "evidence_digest": digest,
                "certainty": certainty,
                "status": status,
                "current_decision_id": _uuid(0x2000 + index) if status == "decided" else None,
                "decided_at": at(index) if status == "decided" else None,
                "created_at": at(index % 3),
                "updated_at": at(index),
            }
            for index, (target, sid, name, count, certainty, status, kind) in enumerate(items)
        ],
    )
    await session.commit()


CAMPAIGNS = Case(
    listing=LISTINGS["governance.campaigns"],
    url="/api/v1/governance/campaigns",
    seed=seed_governance,
    rows=lambda body: body["items"],
    ident=lambda row: row["campaign_id"],
    other_filters=(("status", "active"), ("mine", "true")),
    values={
        "name": lambda r: folded(r["name"]),
        "focus": lambda r: folded(r["focus"]),
        "status": lambda r: order("draft", "active", "closed", "canceled")[r["status"]],
        "baseline_at": lambda r: when(r["baseline_at"]),
        "due_at": lambda r: when(r["due_at"]),
        "item_count": lambda r: r["item_count"],
        "comment_requirement": lambda r: folded(r["comment_requirement"]),
        "generated_at": lambda r: when(r["generated_at"]),
        "activated_at": lambda r: when(r["activated_at"]),
        "closed_at": lambda r: when(r["closed_at"]),
        "created_by_subject": lambda r: folded(r["created_by_subject"]),
        "created_at": lambda r: when(r["created_at"]),
    },
)
ITEMS = Case(
    listing=LISTINGS["governance.items"],
    url=f"/api/v1/governance/campaigns/{CAMPAIGN}/items",
    seed=seed_governance,
    rows=lambda body: body["items"],
    ident=lambda row: row["item_id"],
    other_filters=(("status", "pending"), ("unassigned", "true")),
    values={
        "target": lambda r: r["target_key"],
        "principal": lambda r: folded(r["principal_display_name"] or r["principal_sid"]),
        "principal_sid": lambda r: sid_array({"sid": r["principal_sid"]}),
        "focus": lambda r: folded(r["focus"]),
        "target_kind": lambda r: folded(r["target_kind"]),
        "grants": lambda r: len(r["grants"]),
        "certainty": lambda r: order("observed", "inferred", "backfilled", "unobserved")[
            r["certainty"]
        ],
        "status": lambda r: order("pending", "decided")[r["status"]],
        "decided_at": lambda r: when(r["decided_at"]),
        "created_at": lambda r: when(r["created_at"]),
    },
)

# ------------------------------------------------------------------------- simulations


def _overlay(changes: int) -> SimulationOverlay:
    """A proposal of ``changes`` distinct membership removals (the column must equal its length)."""
    return SimulationOverlay(
        tuple(
            MembershipChange(
                kind=ChangeKind.REMOVE_MEMBER, group_key=D + "3000", member_key=f"{D}11{n}"
            )
            for n in range(changes)
        )
    )


async def seed_simulations(session: AsyncSession) -> None:
    fresh = (await SimulationService(session).current_basis()).token
    stale = "0" * 32
    # (name, description, author, day, changes, token, kind, as-of day)
    shapes = [
        ("Alpha plan", "first", "ann", 1, 2, fresh, "current", None),
        ("beta plan", None, None, 2, 0, stale, "current", None),
        ("Charlie", "third", "bob", 3, 2, fresh, "as_of", 1),
        ("delta", None, "ann", 3, 5, stale, "as_of", 2),
        ("Echo plan", "fifth", None, 5, 1, fresh, "current", None),
        ("foxtrot", "sixth", "Cy", 6, 0, stale, "current", None),
    ]
    await session.execute(
        insert(simulations),
        [
            {
                "simulation_id": _uuid(0x5100 + index),
                "name": name,
                "description": description,
                "created_by": author,
                "overlay": (overlay := _overlay(changes)).document(),
                "overlay_hash": overlay.overlay_hash,
                "change_count": len(overlay),
                "baseline_kind": kind,
                "baseline_at": None if as_of is None else at(as_of),
                "baseline_token": token,
                "baseline_run_id": None,
                "baseline_captured_at": at(day) + dt.timedelta(hours=index),
                "created_at": at(day),
                "updated_at": at(day + index % 2),
            }
            for index, (name, description, author, day, changes, token, kind, as_of) in enumerate(
                shapes
            )
        ],
    )
    await session.commit()


SIMULATIONS = Case(
    listing=LISTINGS["simulations.stored"],
    url="/api/v1/simulations",
    seed=seed_simulations,
    rows=lambda body: body["simulations"],
    ident=lambda row: row["simulation_id"],
    values={
        "name": lambda r: folded(r["name"]),
        "description": lambda r: folded(r["description"]),
        "created_by": lambda r: folded(r["created_by"]),
        "created_at": lambda r: when(r["created_at"]),
        "updated_at": lambda r: when(r["updated_at"]),
        "change_count": lambda r: r["change_count"],
        "baseline_kind": lambda r: folded(r["baseline"]["kind"]),
        "baseline_at": lambda r: when(r["baseline"]["at"]),
        "baseline_captured_at": lambda r: when(r["baseline"]["captured_at"]),
        "baseline": lambda r: 1 if r["baseline"]["stale"] else 0,
    },
)


CASES: tuple[Case, ...] = (
    FINDINGS,
    ALERTS,
    ALERT_EVENTS,
    USERS,
    GROUPS,
    *_edge_cases(),
    EFFECTIVE_MEMBERS,
    EFFECTIVE_GROUPS,
    *_access_cases(),
    SERVERS,
    SERVER_SHARES,
    TRUSTEE_SHARES,
    ALL_SHARES,
    SHARE_ACL,
    ROOT_ACL,
    RESOURCE_ACL,
    DIRECTORIES,
    SCAN_RUNS,
    ERROR_GROUPS,
    CAMPAIGNS,
    ITEMS,
    SIMULATIONS,
)
