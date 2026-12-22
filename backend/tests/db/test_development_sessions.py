"""Development sign-out against PostgreSQL (B12, coordinator exception E24).

``tests/api/test_authorization.py`` proves the route with a stub database. What only a real
one can prove: the revocation row is written, a restarted API (a new process: new verifier,
new memory) reads it back and still refuses the token, and expired rows are removed. Marked
``smoke`` by this package's conftest, like every test beside it.
"""

from __future__ import annotations

import datetime as dt
import os
import subprocess
import sys

import jwt
import pytest
import sqlalchemy as sa
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

import app.auth.tokens as tokens_module
from app.auth.revocations import REVOKED_BEFORE_JTI
from app.auth.tokens import LEEWAY_SECONDS, MAX_DEVELOPMENT_TOKEN_SECONDS, issue_development_token
from app.config import Settings
from app.db import Database
from app.main import create_app
from app.models.schema import development_token_revocations as revocations
from tests.db.conftest import BACKEND_ROOT


async def _sign_in(client: AsyncClient, username: str) -> dict[str, str]:
    login = await client.post("/auth/dev/login", json={"username": username})
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['access_token']}"}


async def test_logout_writes_the_revocation_and_a_restart_still_refuses_the_token(
    db_settings: Settings, database: Database, session: AsyncSession
) -> None:
    app = create_app(db_settings)
    app.state.database = database
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        revoked = await _sign_in(c, "viewer")
        kept = await _sign_in(c, "viewer")
        assert (await c.post("/auth/dev/logout", headers=revoked)).status_code == 200

    rows = (await session.execute(sa.select(revocations))).mappings().all()
    assert len(rows) == 1
    assert rows[0]["expires_at"] > dt.datetime.now(tz=dt.UTC)

    # A new application is a restarted process: nothing carries over but the database.
    restarted = create_app(db_settings)
    async with (
        restarted.router.lifespan_context(restarted),
        AsyncClient(transport=ASGITransport(app=restarted), base_url="http://testserver") as c,
    ):
        refused = await c.get("/auth/me", headers=revoked)
        accepted = await c.get("/auth/me", headers=kept)
    assert refused.status_code == 401
    assert "session has ended" in refused.json()["detail"]
    assert accepted.status_code == 200


async def test_startup_removes_expired_revocations(
    db_settings: Settings, session: AsyncSession
) -> None:
    now = dt.datetime.now(tz=dt.UTC)
    await session.execute(
        sa.insert(revocations),
        [
            {"jti": "expired", "expires_at": now - dt.timedelta(hours=1), "revoked_at": now},
            {"jti": "current", "expires_at": now + dt.timedelta(hours=1), "revoked_at": now},
        ],
    )
    await session.commit()

    app = create_app(db_settings)
    async with app.router.lifespan_context(app):
        assert app.state.token_verifier.revocations.is_revoked("current")
        assert not app.state.token_verifier.revocations.is_revoked("expired")

    left = (await session.execute(sa.select(revocations.c.jti))).scalars().all()
    assert left == ["current"]


async def test_the_cap_watermark_survives_a_restart(
    db_settings: Settings,
    database: Database,
    session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """B12-R M1: past the cap the covered rows give way to the watermark row, and a restarted
    API still refuses every token issued at or before it. B12-R-C N-2: the sign-out that
    crossed the cap keeps its own row."""
    monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 1)
    app = create_app(db_settings)
    app.state.database = database
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        first, second, never_signed_out = [await _sign_in(c, "viewer") for _ in range(3)]
        assert (await c.post("/auth/dev/logout", headers=first)).status_code == 200
        assert (await c.post("/auth/dev/logout", headers=second)).status_code == 200
    watermark = app.state.token_verifier.revocations.revoked_before
    assert watermark is not None

    rows = (await session.execute(sa.select(revocations))).mappings().all()
    crossing = jwt.decode(second["Authorization"].split()[1], options={"verify_signature": False})
    by_jti = {row["jti"]: row for row in rows}
    assert sorted(by_jti) == sorted([REVOKED_BEFORE_JTI, crossing["jti"]])
    assert int(by_jti[REVOKED_BEFORE_JTI]["revoked_at"].timestamp()) == watermark

    newer, _ = issue_development_token(
        secret=db_settings.resolved_dev_auth_secret,
        subject="dev:viewer",
        roles=["viewer"],
        display_name="x",
        email=None,
        lifetime=dt.timedelta(minutes=5),
        now=dt.datetime.fromtimestamp(watermark + 1, tz=dt.UTC),
    )
    restarted = create_app(db_settings)
    async with (
        restarted.router.lifespan_context(restarted),
        AsyncClient(transport=ASGITransport(app=restarted), base_url="http://testserver") as c,
    ):
        assert restarted.state.token_verifier.revocations.revoked_before == watermark
        assert restarted.state.token_verifier.revocations.is_revoked(crossing["jti"])
        for headers in (first, second, never_signed_out):
            refused = await c.get("/auth/me", headers=headers)
            assert refused.status_code == 401
            assert "session has ended" in refused.json()["detail"]
        accepted = await c.get("/auth/me", headers={"Authorization": f"Bearer {newer}"})
    assert accepted.status_code == 200


async def test_a_later_watermark_row_survives_a_cap_crossing(
    db_settings: Settings,
    database: Database,
    session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """B12-R-C N-4 (RETRO-ADG-2f817c3-2): a later watermark row, as another instance writes
    it, is not lowered by this instance's earlier one; ``GREATEST`` keeps both columns."""
    monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 1)
    later = dt.datetime.now(tz=dt.UTC).replace(microsecond=0) + dt.timedelta(hours=1)
    later_expiry = later + dt.timedelta(seconds=MAX_DEVELOPMENT_TOKEN_SECONDS + LEEWAY_SECONDS)
    await session.execute(
        sa.insert(revocations).values(
            jti=REVOKED_BEFORE_JTI, expires_at=later_expiry, revoked_at=later
        )
    )
    await session.commit()
    app = create_app(db_settings)  # no lifespan: this instance has not read that row
    app.state.database = database
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        for headers in [await _sign_in(c, "viewer") for _ in range(2)]:
            assert (await c.post("/auth/dev/logout", headers=headers)).status_code == 200
    watermark = app.state.token_verifier.revocations.revoked_before
    assert watermark is not None and watermark < later.timestamp()

    query = sa.select(revocations).where(revocations.c.jti == REVOKED_BEFORE_JTI)
    row = (await session.execute(query)).mappings().one()
    assert (row["revoked_at"], row["expires_at"]) == (later, later_expiry)


def test_the_models_match_the_migrated_schema(migrated_database: str) -> None:
    """``alembic check``: the revision creates exactly what app/models/schema.py declares."""
    completed = subprocess.run(
        [sys.executable, "-m", "alembic", "check"],
        cwd=BACKEND_ROOT,
        env={**os.environ, "ADG_DATABASE_URL": migrated_database, "ADG_MIGRATION_DATABASE_URL": ""},
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr


EDGE_SECRET = "an-edge-secret-for-these-tests-only-0123456789"


def _trusted(db_settings: Settings) -> Settings:
    return db_settings.model_copy(
        update={"client_ip_trust": True, "client_ip_edge_secret": EDGE_SECRET}
    )


def _edge(address: str) -> dict[str, str]:
    return {"X-ADG-Client-IP": address, "X-ADG-Edge-Secret": EDGE_SECRET}


async def _sign_in_from(client: AsyncClient, headers: dict[str, str]) -> dict[str, str]:
    login = await client.post("/auth/dev/login", json={"username": "viewer"}, headers=headers)
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.json()['access_token']}"}


def _ck(bearer: dict[str, str]) -> str:
    claims = jwt.decode(bearer["Authorization"].split()[1], options={"verify_signature": False})
    return str(claims["ck"])


async def test_an_identity_watermark_survives_a_restart_and_spares_other_identities(
    db_settings: Settings, database: Database, session: AsyncSession
) -> None:
    """B12F: past its cap one client identity's rows become its watermark row; a restarted
    API still refuses that identity's older sessions and no one else's."""
    settings = _trusted(db_settings)
    app = create_app(settings)
    app.state.database = database
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        attacker_other = await _sign_in_from(c, _edge("203.0.113.7"))
        neighbour = await _sign_in_from(c, _edge("198.51.100.1"))
        unidentified = await _sign_in_from(c, {})
        for _ in range(tokens_module.REVOCATION_CLIENT_CAP + 1):
            signed_out = await _sign_in_from(c, _edge("203.0.113.7"))
            assert (await c.post("/auth/dev/logout", headers=signed_out)).status_code == 200
    ck = _ck(attacker_other)

    jtis = (await session.execute(sa.select(revocations.c.jti))).scalars().all()
    assert jtis == [f"{ck}:{REVOKED_BEFORE_JTI}"]

    restarted = create_app(settings)
    async with (
        restarted.router.lifespan_context(restarted),
        AsyncClient(transport=ASGITransport(app=restarted), base_url="http://testserver") as c,
    ):
        answers = [
            (await c.get("/auth/me", headers=h)).status_code
            for h in (attacker_other, signed_out, neighbour, unidentified)
        ]
        assert restarted.state.token_verifier.revocations.revoked_before is None
    assert answers == [401, 401, 200, 200]


async def test_the_identity_collapse_trims_only_that_identitys_rows(
    db_settings: Settings, database: Database, session: AsyncSession
) -> None:
    """Another identity's rows, and rows another instance wrote for this identity (not known
    to be covered by this instance's watermark), survive the collapse."""
    settings = _trusted(db_settings)
    app = create_app(settings)
    app.state.database = database
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        neighbour = await _sign_in_from(c, _edge("198.51.100.1"))
        assert (await c.post("/auth/dev/logout", headers=neighbour)).status_code == 200
        probe = await _sign_in_from(c, _edge("203.0.113.7"))
        ck = _ck(probe)
        later = dt.datetime.now(tz=dt.UTC) + dt.timedelta(hours=1)
        await session.execute(
            sa.insert(revocations).values(
                jti=f"{ck}:from-another-instance", expires_at=later, revoked_at=later
            )
        )
        await session.commit()
        for _ in range(tokens_module.REVOCATION_CLIENT_CAP + 1):
            signed_out = await _sign_in_from(c, _edge("203.0.113.7"))
            assert (await c.post("/auth/dev/logout", headers=signed_out)).status_code == 200

    jtis = sorted((await session.execute(sa.select(revocations.c.jti))).scalars().all())
    neighbour_jti = jwt.decode(
        neighbour["Authorization"].split()[1], options={"verify_signature": False}
    )["jti"]
    assert jtis == sorted(
        [
            f"{ck}:{REVOKED_BEFORE_JTI}",
            f"{ck}:from-another-instance",
            f"{_ck(neighbour)}:{neighbour_jti}",
        ]
    )
