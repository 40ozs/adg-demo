"""Per-client limit on POST /auth/dev/login, public demo only (ADG-DEMO-ENTRY-01, decision 03).

No database: the login route never opens a session, so the app is used without its lifespan.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from app import main as main_module
from app.auth.client_identity import CLIENT_IP_HEADER, EDGE_SECRET_HEADER
from app.auth.token_buckets import MAX_BUCKET_KEYS, TokenBuckets
from app.config import Settings, build_settings
from app.main import create_app

EDGE = "e" * 40


class Clock:
    now = 1000.0

    def __call__(self) -> float:
        return self.now


def settings_for(tmp_path: Path, *, release: bool = True, **overrides: Any) -> Settings:
    values: dict[str, Any] = {
        "environment": "test",
        "log_format": "text",
        "runtime_mode": "demo",
        "database_url": "postgresql+psycopg://adg:pw@localhost:5432/adg_demo",
        "dev_auth_users": "viewer:viewer",
        "dev_auth_secret": "a-fixed-secret-for-these-tests-only",
        "client_ip_trust": True,
        "client_ip_edge_secret": EDGE,
    }
    if release:
        record = tmp_path / "demo-release.json"
        record.write_text(json.dumps({}), encoding="utf-8")
        values["demo_release_record"] = str(record)
    values.update(overrides)
    return build_settings(**values)


def proven(address: str) -> dict[str, str]:
    return {CLIENT_IP_HEADER: address, EDGE_SECRET_HEADER: EDGE}


class Demo:
    def __init__(self, settings: Settings) -> None:
        self.app = create_app(settings)
        self.clock = Clock()
        limiter = self.app.state.signin_limiter
        if limiter is not None:
            self.app.state.signin_limiter = TokenBuckets(
                settings.dev_auth_signin_limit_per_minute, self.clock
            )
        self.client = AsyncClient(transport=ASGITransport(app=self.app), base_url="http://t")

    async def login(self, headers: dict[str, str] | None = None, user: str = "viewer") -> Any:
        return await self.client.post(
            "/auth/dev/login", json={"username": user}, headers=headers or {}
        )


@pytest.fixture
def demo(tmp_path: Path) -> Demo:
    return Demo(settings_for(tmp_path))


async def test_twentieth_passes_and_twenty_first_is_refused(demo: Demo) -> None:
    for _ in range(20):
        assert (await demo.login(proven("203.0.113.7"))).status_code == 200
    refused = await demo.login(proven("203.0.113.7"))
    assert refused.status_code == 429
    assert refused.headers["retry-after"] == "3"
    assert "set-cookie" not in refused.headers
    assert "access_token" not in refused.text
    assert "choose Explore the demo" in refused.json()["detail"]


async def test_second_address_is_unaffected(demo: Demo) -> None:
    for _ in range(21):
        await demo.login(proven("203.0.113.7"))
    assert (await demo.login(proven("203.0.113.7"))).status_code == 429
    assert (await demo.login(proven("198.51.100.9"))).status_code == 200


@pytest.mark.parametrize(
    "headers",
    [
        lambda i: {CLIENT_IP_HEADER: f"198.51.100.{i}"},  # no edge secret
        lambda i: {CLIENT_IP_HEADER: f"198.51.100.{i}", EDGE_SECRET_HEADER: "wrong"},
        lambda i: {CLIENT_IP_HEADER: "not-an-address", EDGE_SECRET_HEADER: EDGE},
        lambda i: {},
    ],
)
async def test_unproven_clients_share_one_bucket(demo: Demo, headers: Any) -> None:
    for i in range(20):
        assert (await demo.login(headers(i))).status_code == 200
    assert (await demo.login(headers(21))).status_code == 429
    assert (await demo.login(proven("203.0.113.7"))).status_code == 200  # proven is separate


async def test_trust_off_never_skips_the_limit(tmp_path: Path) -> None:
    demo = Demo(settings_for(tmp_path, client_ip_trust=False, client_ip_edge_secret=""))
    for i in range(20):
        await demo.login({CLIENT_IP_HEADER: f"198.51.100.{i}"})
    assert (await demo.login({CLIENT_IP_HEADER: "198.51.100.99"})).status_code == 429


def test_startup_warns_when_the_limit_has_no_client_address(tmp_path: Path) -> None:
    def warned(settings: Settings) -> bool:
        with patch.object(main_module.logger, "warning") as warning:
            create_app(settings)
        return any(
            c.args[:1] == ("auth.signin_limit.shared_bucket",) for c in warning.call_args_list
        )

    assert not warned(settings_for(tmp_path))
    assert warned(settings_for(tmp_path, client_ip_trust=False, client_ip_edge_secret=""))
    # no limit, no warning
    assert not warned(settings_for(tmp_path, release=False, client_ip_trust=False))


async def test_every_attempt_counts_even_an_unknown_account(demo: Demo) -> None:
    for _ in range(20):
        assert (await demo.login(proven("203.0.113.7"), user="nobody")).status_code == 404
    assert (await demo.login(proven("203.0.113.7"))).status_code == 429


async def test_recovers_after_a_minute(demo: Demo) -> None:
    for _ in range(21):
        await demo.login(proven("203.0.113.7"))
    assert (await demo.login(proven("203.0.113.7"))).status_code == 429
    demo.clock.now += 60
    for _ in range(20):
        assert (await demo.login(proven("203.0.113.7"))).status_code == 200
    assert (await demo.login(proven("203.0.113.7"))).status_code == 429


async def test_setting_is_honoured(tmp_path: Path) -> None:
    demo = Demo(settings_for(tmp_path, dev_auth_signin_limit_per_minute=2))
    codes = [(await demo.login(proven("203.0.113.7"))).status_code for _ in range(3)]
    assert codes == [200, 200, 429]


def test_setting_default_and_minimum(tmp_path: Path) -> None:
    assert settings_for(tmp_path).dev_auth_signin_limit_per_minute == 20
    with pytest.raises(ValidationError):
        settings_for(tmp_path, dev_auth_signin_limit_per_minute=0)


def test_key_table_is_capped() -> None:
    buckets = TokenBuckets(20, Clock())
    for index in range(MAX_BUCKET_KEYS + 500):
        buckets.take(f"k{index}")
    assert len(buckets._state) == MAX_BUCKET_KEYS


def test_idle_keys_expire_after_a_minute_without_changing_answers() -> None:
    clock = Clock()
    buckets = TokenBuckets(20, clock)
    for _ in range(20):
        assert buckets.take("old") == 0.0
    assert buckets.take("old") > 0.0  # limited
    clock.now += 59.0
    buckets.take("recent")
    assert set(buckets._state) == {"old", "recent"}  # 59 s: not yet expired
    clock.now += 1.0
    buckets.take("new")
    assert set(buckets._state) == {"recent", "new"}  # "old" idle for 60 s: dropped
    for _ in range(20):  # and it starts full, as it would have refilled anyway
        assert buckets.take("old") == 0.0


async def test_not_active_without_a_release_record(tmp_path: Path) -> None:
    app_settings = settings_for(tmp_path, release=False)
    assert app_settings.visitor_account is None
    demo = Demo(app_settings)
    assert demo.app.state.signin_limiter is None
    for _ in range(100):
        assert (await demo.login(proven("203.0.113.7"))).status_code == 200


def test_enterprise_mode_has_no_login_route(tmp_path: Path) -> None:
    app = create_app(
        build_settings(
            environment="test",
            log_format="text",
            auth_mode="oidc",
            database_url="postgresql+psycopg://adg:pw@localhost:5432/adg",
            oidc_issuer="https://issuer.example",
            oidc_audience="api://adg",
            oidc_jwks_url="https://issuer.example/jwks",
        )
    )
    assert app.state.signin_limiter is None
    assert "/auth/dev/login" not in {getattr(r, "path", "") for r in app.routes}
