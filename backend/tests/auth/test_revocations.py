"""The durable half of development sign-out (B12, E24), against stub databases.

``tests/db/test_development_sessions.py`` runs the same paths against PostgreSQL.
"""

from __future__ import annotations

import datetime as dt
import logging
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import pytest

import app.auth.tokens as tokens_module
from app.auth.revocations import REVOKED_BEFORE_JTI, load_revocations, revoke_development_token
from app.auth.tokens import LEEWAY_SECONDS, MAX_DEVELOPMENT_TOKEN_SECONDS, TokenRevocations
from tests.conftest import SessionStubDatabase


class UnreachableDatabase:
    def session(self) -> Any:
        raise OSError("connection refused")


async def test_revoking_refuses_at_once_and_writes_the_row() -> None:
    database = SessionStubDatabase()
    revocations = TokenRevocations()

    await revoke_development_token(
        database, revocations, jti="abc", expires=int(time.time()) + 3600
    )

    assert revocations.is_revoked("abc")
    [session] = database.sessions
    assert session.committed
    compiled = [str(statement) for statement in session.statements]
    assert any("INSERT INTO development_token_revocations" in text for text in compiled)
    assert any("DELETE FROM development_token_revocations" in text for text in compiled)


async def test_startup_loads_what_an_earlier_process_revoked() -> None:
    expires = dt.datetime.now(tz=dt.UTC) + dt.timedelta(hours=1)
    revocations = TokenRevocations()

    await load_revocations(SessionStubDatabase(rows=[("earlier", expires, expires)]), revocations)

    assert revocations.is_revoked("earlier")
    assert revocations.issued_before_refused is None


async def test_an_unreadable_database_fails_closed() -> None:
    revocations = TokenRevocations()

    await load_revocations(UnreachableDatabase(), revocations)

    assert revocations.issued_before_refused is not None


def _params(statement: Any) -> dict[str, Any]:
    return dict(statement.compile().params)


async def test_expired_rows_outlive_the_verifier_leeway() -> None:
    """B12-R m2: a row goes only once the verifier refuses its token by exp + leeway alone."""
    database = SessionStubDatabase()
    before = dt.datetime.now(tz=dt.UTC)

    await revoke_development_token(
        database, TokenRevocations(), jti="abc", expires=int(time.time()) + 3600
    )
    await load_revocations(database, TokenRevocations())

    deletes = [s for session in database.sessions for s in session.statements if s.is_delete]
    assert len(deletes) == 2
    for delete in deletes:
        [cutoff] = _params(delete).values()
        assert cutoff <= before - dt.timedelta(seconds=LEEWAY_SECONDS - 1)


async def test_overflow_persists_the_watermark_and_a_restart_reads_it_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """B12-R M1: the cap's watermark survives a restart, and only the sentinel row is left."""
    monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 1)
    database = SessionStubDatabase()
    revocations = TokenRevocations()
    expires = int(time.time()) + 3600
    await revoke_development_token(database, revocations, jti="first", expires=expires)

    await revoke_development_token(database, revocations, jti="second", expires=expires)

    watermark = revocations.revoked_before
    assert watermark is not None and len(revocations) == 1 and revocations.is_revoked("second")
    session = database.sessions[-1]
    assert session.committed
    statements = session.statements
    # B12-R-C N-3: only rows the watermark covers are deleted, its whole second included.
    assert statements[0].is_delete
    assert "revoked_at <" in str(statements[0]) and "<=" not in str(statements[0])
    assert list(_params(statements[0]).values()) == [
        dt.datetime.fromtimestamp(watermark + 1, tz=dt.UTC)
    ]
    row = _params(statements[1])
    assert row["jti"] == REVOKED_BEFORE_JTI
    assert int(row["revoked_at"].timestamp()) == watermark
    assert int(row["expires_at"].timestamp()) == (
        watermark + MAX_DEVELOPMENT_TOKEN_SECONDS + LEEWAY_SECONDS
    )
    assert str(statements[1]).count("greatest(") == 2  # B12-R-C N-4: a later watermark wins
    # RETRO-ADG-2f817c3-2: the stored value against the new one, not the new one twice.
    # tests/db/test_development_sessions.py proves the same against PostgreSQL.
    for column in ("expires_at", "revoked_at"):
        assert f"greatest(development_token_revocations.{column}, excluded.{column})" in str(
            statements[1]
        )
    kept = _params(statements[2])  # B12-R-C N-2: the crossing sign-out is recorded too
    assert kept["jti"] == "second"

    # A restarted process: new memory, the rows the database returns.
    restarted = TokenRevocations()
    rows = [
        (row["jti"], row["expires_at"], row["revoked_at"]),
        (kept["jti"], kept["expires_at"], kept["revoked_at"]),
    ]
    await load_revocations(SessionStubDatabase(rows=rows), restarted)

    assert restarted.revoked_before == watermark
    assert not restarted.is_revoked(REVOKED_BEFORE_JTI)
    assert restarted.is_revoked("second") and len(restarted) == 1
    assert restarted.issued_before_refused is None


class FailingDatabase:
    @asynccontextmanager
    async def session(self) -> AsyncIterator[Any]:
        raise OSError("connection refused")
        yield


async def test_a_failed_write_is_logged_as_memory_only(caplog: pytest.LogCaptureFixture) -> None:
    """B12-R m2: the sign-out still holds in this process, and the operator is told why it
    will not survive a restart. The route still answers 500, as before."""
    revocations = TokenRevocations()

    with caplog.at_level(logging.ERROR, logger="adg.auth"), pytest.raises(OSError):
        await revoke_development_token(
            FailingDatabase(), revocations, jti="abc", expires=int(time.time()) + 3600
        )

    assert revocations.is_revoked("abc")
    [record] = [r for r in caplog.records if r.getMessage() == "auth.revocations.write_failed"]
    assert record.levelno == logging.ERROR
    assert record.__dict__["jti"] == "abc"
    assert "will not survive" in record.__dict__["consequence"]


CK, OTHER = "a" * 16, "b" * 16


async def test_a_partitioned_row_round_trips_through_load() -> None:
    """B12F: a token with ``ck`` is stored as ``<ck>:<jti>`` and reloads into its identity."""
    database = SessionStubDatabase()
    expires = int(time.time()) + 3600
    await revoke_development_token(
        database, TokenRevocations(), jti="abc", expires=expires, iat=expires - 60, client=CK
    )
    inserted = next(_params(s) for s in database.sessions[0].statements if "INSERT" in str(s))
    assert inserted["jti"] == f"{CK}:abc"

    restarted = TokenRevocations()
    await load_revocations(
        SessionStubDatabase(
            rows=[(inserted["jti"], inserted["expires_at"], inserted["revoked_at"])]
        ),
        restarted,
    )
    assert restarted.is_revoked("abc") and not restarted.is_revoked(f"{CK}:abc")
    # Reloaded with its identity: the identity cap counts it.
    for index in range(tokens_module.REVOCATION_CLIENT_CAP - 1):
        assert restarted.revoke(f"n{index}", expires, iat=1, client=CK) is False
    assert isinstance(restarted.revoke("last", expires, iat=1, client=CK), tokens_module.Collapse)


async def test_an_identity_sentinel_reloads_as_a_watermark_not_a_token() -> None:
    mark = dt.datetime.fromtimestamp(int(time.time()) - 60, tz=dt.UTC)
    rows = [(f"{CK}:{REVOKED_BEFORE_JTI}", mark + dt.timedelta(days=1), mark)]
    revocations = TokenRevocations()

    await load_revocations(SessionStubDatabase(rows=rows), revocations)

    assert revocations.client_revoked_before(CK) == int(mark.timestamp())
    assert revocations.client_revoked_before(OTHER) is None
    assert revocations.revoked_before is None
    assert len(revocations) == 0 and revocations.records == 1


async def test_an_identity_collapse_deletes_its_rows_and_upserts_its_sentinel() -> None:
    database = SessionStubDatabase()
    revocations = TokenRevocations()
    expires = int(time.time()) + 3600
    for index in range(tokens_module.REVOCATION_CLIENT_CAP):
        await revoke_development_token(
            database, revocations, jti=f"j{index}", expires=expires, iat=100 + index, client=CK
        )

    await revoke_development_token(
        database, revocations, jti="crossing", expires=expires, iat=50, client=CK
    )

    statements = database.sessions[-1].statements
    assert database.sessions[-1].committed
    delete = statements[0]
    assert delete.is_delete and " IN " in str(delete) and "LIKE" not in str(delete)
    [deleted] = _params(delete).values()
    assert sorted(deleted) == sorted(f"{CK}:j{i}" for i in range(16))
    sentinel = _params(statements[1])
    assert sentinel["jti"] == f"{CK}:{REVOKED_BEFORE_JTI}"
    assert int(sentinel["revoked_at"].timestamp()) == 100 + 15  # the newest iat, not now
    assert str(statements[1]).count("greatest(") == 2
    # The crossing token is covered by the watermark: no row of its own.
    assert not any(
        _params(s).get("jti") == f"{CK}:crossing" for s in statements if "INSERT" in str(s)
    )


async def test_a_heaviest_eviction_persists_its_sentinel_and_the_new_row(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 2)
    database = SessionStubDatabase()
    revocations = TokenRevocations()
    expires = int(time.time()) + 3600
    for jti in ("x", "y"):
        await revoke_development_token(
            database, revocations, jti=jti, expires=expires, iat=10, client=CK
        )

    with caplog.at_level(logging.INFO, logger="adg.auth"):
        await revoke_development_token(
            database, revocations, jti="z", expires=expires, iat=10, client=OTHER
        )

    jtis = [_params(s).get("jti") for s in database.sessions[-1].statements if not s.is_delete]
    assert jtis == [f"{CK}:{REVOKED_BEFORE_JTI}", f"{OTHER}:z"]
    [record] = [r for r in caplog.records if r.getMessage() == "auth.revocations.cap_reached"]
    assert record.__dict__["evicted_ck"] == CK
