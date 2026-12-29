"""Startup refusals around authentication.

The most valuable behavior in this phase is a process that does not start. A production
deployment that came up with development authentication would be an open front door onto a
map of every weak permission in the estate, so the refusal is asserted from several
directions here rather than trusted to one validator.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from app.auth.roles import ROLE_CAPABILITIES, Capability, Role
from app.config import MIN_COLLECTOR_KEY_LENGTH, Settings, build_settings

PRODUCTION = {
    "environment": "production",
    "database_url": "postgresql+psycopg://adg:secret@db.internal:5432/adg",
}
TENANT = {
    "oidc_issuer": "https://login.microsoftonline.com/tenant/v2.0",
    "oidc_audience": "api://adg",
    "oidc_jwks_url": "https://login.microsoftonline.com/tenant/discovery/v2.0/keys",
}


class TestProductionRefusesDevelopmentAuthentication:
    def test_the_process_does_not_start(self) -> None:
        with pytest.raises(ValidationError, match="ADG_AUTH_MODE=development cannot be used"):
            build_settings(**PRODUCTION)

    def test_the_message_names_what_to_set_instead(self) -> None:
        with pytest.raises(ValidationError) as caught:
            build_settings(**PRODUCTION, auth_mode="development")

        message = str(caught.value)
        assert "ADG_OIDC_ISSUER" in message
        assert "ADG_OIDC_AUDIENCE" in message
        assert "ADG_OIDC_JWKS_URL" in message

    def test_production_with_a_configured_tenant_starts(self) -> None:
        settings = build_settings(**PRODUCTION, auth_mode="oidc", **TENANT)

        assert settings.is_development_auth is False


class TestOidcConfiguration:
    def test_every_missing_value_is_named_at_once(self) -> None:
        with pytest.raises(ValidationError) as caught:
            build_settings(auth_mode="oidc")

        message = str(caught.value)
        assert "ADG_OIDC_ISSUER" in message
        assert "ADG_OIDC_AUDIENCE" in message
        assert "ADG_OIDC_JWKS_URL" in message

    @pytest.mark.parametrize("field", ["oidc_issuer", "oidc_jwks_url"])
    def test_plain_http_is_refused(self, field: str) -> None:
        """Verifying signatures over http would let anything on the path mint identities."""
        values = {**TENANT, field: "http://login.microsoftonline.com/tenant/v2.0"}

        with pytest.raises(ValidationError, match="must be an https URL"):
            build_settings(auth_mode="oidc", **values)

    def test_scopes_are_split_on_whitespace(self) -> None:
        settings = build_settings(oidc_scopes="openid  profile\temail")

        assert settings.oidc_scope_list == ["openid", "profile", "email"]


class TestTheGroupRoleMap:
    def test_pairs_are_parsed_and_case_folded(self) -> None:
        settings = build_settings(
            oidc_group_role_map="11111111-1111-1111-1111-111111111111:auditor"
        )

        assert settings.group_role_map == {"11111111-1111-1111-1111-111111111111": Role.AUDITOR}

    def test_an_unknown_role_is_refused_at_startup(self) -> None:
        """Not on the first sign-in attempt. An error at startup names the entry; the same
        error later is a user reporting a blank screen."""
        with pytest.raises(ValidationError, match="unknown role"):
            build_settings(oidc_group_role_map="11111111:not-a-role")

    def test_a_malformed_entry_is_refused(self) -> None:
        with pytest.raises(ValidationError, match="is not '<group object id>:<role>'"):
            build_settings(oidc_group_role_map="just-a-group-id")


class TestCollectorKeys:
    SECRET = "k" * MIN_COLLECTOR_KEY_LENGTH

    def test_keys_are_parsed_by_id(self) -> None:
        settings = build_settings(collector_api_keys=f"fs01:{self.SECRET}")

        assert settings.collector_key_map == {"fs01": self.SECRET}

    def test_no_keys_configured_is_an_empty_map_rather_than_an_error(self) -> None:
        """Ingestion then requires an administrator's token. It is never anonymous."""
        assert build_settings().collector_key_map == {}

    def test_a_short_key_is_refused_with_a_way_to_generate_one(self) -> None:
        with pytest.raises(ValidationError) as caught:
            build_settings(collector_api_keys="fs01:tooshort")

        assert "Get-Random" in str(caught.value)

    def test_a_duplicate_key_id_is_refused(self) -> None:
        with pytest.raises(ValidationError, match="more than once"):
            build_settings(collector_api_keys=f"fs01:{self.SECRET},fs01:{'j' * 40}")

    def test_a_malformed_entry_is_refused(self) -> None:
        with pytest.raises(ValidationError, match="is not '<key id>:<secret>'"):
            build_settings(collector_api_keys="no-separator-here")


class TestTheDevelopmentSigningSecret:
    def test_one_is_generated_when_none_is_configured(self) -> None:
        settings = build_settings()

        assert len(settings.resolved_dev_auth_secret) >= 32

    def test_two_processes_do_not_share_it(self) -> None:
        """Generated rather than defaulted to a constant: a constant in the repository is a
        secret in the repository, and somebody would eventually verify a real token with
        it."""
        assert build_settings().resolved_dev_auth_secret != (
            build_settings().resolved_dev_auth_secret
        )

    def test_a_configured_secret_is_used_as_given(self) -> None:
        settings = build_settings(dev_auth_secret="a-secret-chosen-by-the-developer")

        assert settings.resolved_dev_auth_secret == "a-secret-chosen-by-the-developer"

    def test_no_secret_is_generated_for_a_tenant_deployment(self) -> None:
        settings = build_settings(auth_mode="oidc", **TENANT)

        assert settings.resolved_dev_auth_secret == ""


class TestTheDevelopmentAccountList:
    def test_it_is_validated_at_startup(self) -> None:
        with pytest.raises(ValidationError, match="unknown role"):
            build_settings(dev_auth_users="dana:superuser")

    def test_it_is_not_validated_when_the_mode_cannot_use_it(self) -> None:
        """A tenant deployment with a stale ADG_DEV_AUTH_USERS in its environment must
        still start; the value is unreachable, so it cannot be a startup failure."""
        settings = build_settings(auth_mode="oidc", dev_auth_users="dana:superuser", **TENANT)

        assert settings.is_development_auth is False

    def test_the_token_lifetime_is_bounded(self) -> None:
        with pytest.raises(ValidationError):
            build_settings(dev_auth_token_lifetime_minutes=0)
        with pytest.raises(ValidationError):
            build_settings(dev_auth_token_lifetime_minutes=10_000)


class TestAReleaseDeploymentOffersNoPrivilegedAccount:
    """B12 T12: a deployment of an exported demo release is public, so its account list is
    the visitor policy and may not offer 'admin' or any role holding 'collectors:ingest'."""

    @staticmethod
    def _demo(tmp_path: Path, *, record: bool, **overrides: Any) -> Settings:
        path = tmp_path / "demo-release.json"
        path.write_text("{}", encoding="utf-8")
        return build_settings(
            environment="test",
            runtime_mode="demo",
            database_url="postgresql+psycopg://adg:pw@localhost:5432/adg_demo",
            demo_release_record=str(path) if record else "",
            **overrides,
        )

    def test_the_default_list_is_refused_naming_admin(self, tmp_path: Path) -> None:
        with pytest.raises(ValidationError, match="offers admin"):
            self._demo(tmp_path, record=True)

    def test_an_explicit_admin_is_refused(self, tmp_path: Path) -> None:
        with pytest.raises(ValidationError, match="offers boss"):
            self._demo(tmp_path, record=True, dev_auth_users="viewer:viewer,boss:admin")

    def test_a_role_holding_collectors_ingest_is_refused(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setitem(
            ROLE_CAPABILITIES,
            Role.AUDITOR,
            ROLE_CAPABILITIES[Role.AUDITOR] | {Capability.COLLECTORS_INGEST},
        )
        with pytest.raises(ValidationError, match="offers auditor"):
            self._demo(tmp_path, record=True, dev_auth_users="viewer:viewer,auditor:auditor")

    def test_the_public_accounts_are_accepted(self, tmp_path: Path) -> None:
        settings = self._demo(
            tmp_path, record=True, dev_auth_users="viewer:viewer,planner:remediation_planner"
        )

        assert [user.username for user in settings.development_users] == ["viewer", "planner"]

    #: The account list of the I-ADG review stack (I-ADG-PACKET.md section 2), verbatim.
    REVIEW_STACK = (
        "viewer:viewer:Development Viewer,auditor:auditor:Development Auditor,"
        "admin:admin:Development Administrator,reviewer:reviewer:Development Reviewer,"
        "governance:governance_admin:Development Governance Administrator,"
        "planner:remediation_planner:Development Remediation Planner,"
        "approver:remediation_approver:Development Remediation Approver"
    )

    def test_the_seven_account_review_stack_list_is_refused_under_a_release_record(
        self, tmp_path: Path
    ) -> None:
        """A-1: the review stack runs without a release record because its list holds ``admin``.
        With one, startup refuses it, and names the one account that makes it unacceptable."""
        with pytest.raises(ValidationError) as refused:
            self._demo(tmp_path, record=True, dev_auth_users=self.REVIEW_STACK)

        message = str(refused.value)
        assert "ADG_DEMO_RELEASE_RECORD is set" in message
        assert "offers admin, which holds 'admin' or 'collectors:ingest'" in message
        for accepted in ("viewer", "auditor", "reviewer", "governance", "planner", "approver"):
            assert f"offers {accepted}" not in message and f", {accepted}," not in message

    def test_the_same_list_without_a_release_record_is_accepted(self, tmp_path: Path) -> None:
        settings = self._demo(tmp_path, record=False, dev_auth_users=self.REVIEW_STACK)

        assert [user.username for user in settings.development_users] == [
            "viewer",
            "auditor",
            "admin",
            "reviewer",
            "governance",
            "planner",
            "approver",
        ]

    def test_a_release_accepts_the_other_six_with_the_viewer_first(self, tmp_path: Path) -> None:
        """Only ``admin`` (it holds ``collectors:ingest``) is refused; the order is free except
        that the first account is the visitor and must be viewer-level."""
        six = ",".join(
            item for item in self.REVIEW_STACK.split(",") if not item.startswith("admin:")
        )
        settings = self._demo(tmp_path, record=True, dev_auth_users=six)

        assert [user.username for user in settings.development_users] == [
            "viewer",
            "auditor",
            "reviewer",
            "governance",
            "planner",
            "approver",
        ]
        assert settings.visitor_account == "viewer"
        with pytest.raises(ValidationError, match=r"account \(auditor\) is the account"):
            self._demo(tmp_path, record=True, dev_auth_users="auditor:auditor,viewer:viewer")

    def test_a_checkout_demo_keeps_the_default_list(self, tmp_path: Path) -> None:
        settings = self._demo(tmp_path, record=False)

        assert "admin" in [user.username for user in settings.development_users]

    def test_a_visitor_account_above_viewer_is_refused(self, tmp_path: Path) -> None:
        """B12F T1: the first account is the one-click visitor; it must be viewer-level."""
        with pytest.raises(ValidationError, match=r"account \(planner\) is the account"):
            self._demo(
                tmp_path, record=True, dev_auth_users="planner:remediation_planner,viewer:viewer"
            )

    def test_the_viewer_first_list_names_the_visitor(self, tmp_path: Path) -> None:
        settings = self._demo(
            tmp_path, record=True, dev_auth_users="viewer:viewer,planner:remediation_planner"
        )

        assert settings.visitor_account == "viewer"

    def test_a_checkout_demo_accepts_any_order_and_has_no_visitor(self, tmp_path: Path) -> None:
        settings = self._demo(
            tmp_path, record=False, dev_auth_users="planner:remediation_planner,viewer:viewer"
        )

        assert settings.visitor_account is None


class TestClientAddressTrust:
    """B12F, D-12 condition 2: a client address is trusted only behind an edge secret."""

    EDGE = "an-edge-secret-for-these-tests-only-0123456789"

    def test_it_is_off_by_default_with_no_secret(self) -> None:
        settings = build_settings(environment="test")
        assert settings.client_ip_trust is False
        assert settings.client_ip_edge_secret == ""

    def test_trust_without_a_secret_does_not_start(self) -> None:
        with pytest.raises(ValidationError, match="ADG_CLIENT_IP_EDGE_SECRET must be set"):
            build_settings(environment="test", client_ip_trust=True)

    def test_trust_with_a_short_secret_does_not_start(self) -> None:
        with pytest.raises(ValidationError, match="at least 32"):
            build_settings(environment="test", client_ip_trust=True, client_ip_edge_secret="short")

    def test_trust_with_a_secret_starts(self) -> None:
        settings = build_settings(
            environment="test", client_ip_trust=True, client_ip_edge_secret=self.EDGE
        )
        assert settings.client_ip_trust is True

    def test_the_secret_comes_from_the_environment(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("ADG_CLIENT_IP_TRUST", "true")
        monkeypatch.setenv("ADG_CLIENT_IP_EDGE_SECRET", self.EDGE)
        settings = Settings(_env_file=None)  # type: ignore[call-arg]
        assert (settings.client_ip_trust, settings.client_ip_edge_secret) == (True, self.EDGE)
