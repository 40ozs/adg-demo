"""The documented sort orders (D-ADG-5) name exactly the values of their enumeration.

A value added to an enumeration and left out of its order would sort as missing (last), and a
value left in the order but gone from the enumeration would be a lie. Presentation order only:
none of these is a risk or privilege hierarchy, and the test says so by not ranking anything.
"""

from __future__ import annotations

from enum import StrEnum

import pytest

from app.access_engine import AccessOutcome
from app.access_engine.resolver import AccessCertainty, LimitingLayer
from app.alerts import AlertStatus, AlertTransition
from app.alerts.dedupe import SuppressionReason
from app.changes import ChangeAction, ChangeDirection, ChangeSeverity, ChangeSignificance
from app.domain import (
    AceSource,
    AceType,
    CampaignStatus,
    MembershipEdgeKind,
    PrincipalKind,
    ReviewItemStatus,
    ScanStatus,
    SharePermission,
    ShareType,
)
from app.domain.identity import GroupScope
from app.history.model import Certainty as ItemCertainty
from app.listing import SORT_ORDERS
from app.models.schema import RiskFindingStatus
from app.risk_engine import Confidence, Severity

ENUMERATED: dict[str, type[StrEnum]] = {
    "severity": Severity,
    "confidence": Confidence,
    "finding_status": RiskFindingStatus,
    "scan_status": ScanStatus,
    "campaign_status": CampaignStatus,
    "item_status": ReviewItemStatus,
    "item_certainty": ItemCertainty,
    "certainty": AccessCertainty,
    "ace_type": AceType,
    "ace_source": AceSource,
    "share_permission": SharePermission,
    "principal_kind": PrincipalKind,
    "group_scope": GroupScope,
    "edge_kind": MembershipEdgeKind,
    "share_type": ShareType,
    "change_action": ChangeAction,
    "change_significance": ChangeSignificance,
    "change_severity": ChangeSeverity,
    "change_direction": ChangeDirection,
    "access_outcome": AccessOutcome,
    "limiting_layer": LimitingLayer,
    "alert_transition": AlertTransition,
    "suppression_reason": SuppressionReason,
}


@pytest.mark.parametrize("name", sorted(ENUMERATED))
def test_an_order_names_exactly_the_values_of_its_enumeration(name: str) -> None:
    assert sorted(SORT_ORDERS[name]) == sorted(member.value for member in ENUMERATED[name])


def test_the_alert_state_order_is_the_lifecycle_not_the_status() -> None:
    # A transient alert never resolves, so "notice" stands where its status never could.
    assert SORT_ORDERS["alert_state"] == ("open", "notice", "resolved")
    assert {status.value for status in AlertStatus} <= set(SORT_ORDERS["alert_state"])


def test_every_order_is_covered_or_is_the_alert_lifecycle() -> None:
    assert set(SORT_ORDERS) - set(ENUMERATED) == {"alert_state"}
