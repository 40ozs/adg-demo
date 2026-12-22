"""Where revoked development tokens are kept across restarts (B12, coordinator exception E24).

:class:`app.auth.tokens.TokenRevocations` answers every verification from memory. This module
is its durable half: ``/auth/dev/logout`` writes each revocation to
``development_token_revocations``, and application startup reads back the unexpired ones.
Rows whose token the verifier refuses by ``exp`` alone (past ``exp`` plus the leeway) are
deleted on both paths.

When the in-memory cap is reached (B12-R M1), the rows the watermark covers are replaced by one
sentinel row, :data:`REVOKED_BEFORE_JTI`: its ``revoked_at`` is the watermark, and its
``expires_at`` is when the last token the watermark refuses would have expired anyway. Rows
revoked after the watermark's second (another instance's) are kept; the sentinel is upserted with
``GREATEST``. Using ``revoked_at`` as the stand-in for a token's ``iat`` holds only while the
clock never steps back (docs/ebm/B12-sessions.md, clock steps).

Partitioned revocations (B12F) share the table, with no migration: a token carrying ``ck`` is
stored as ``"<ck>:<jti>"`` (``:`` never occurs in a URL-safe base64 ``jti``), and an identity
watermark as ``"<ck>:*revoked-before*"`` with the same sentinel rule. ``ck`` is an opaque keyed
hash, never a client address.

shortcut: one API process holds the in-memory set (see TokenRevocations); several processes
would need a shared lookup.
"""

from __future__ import annotations

import datetime as dt
import logging
import time
from typing import Any

import sqlalchemy as sa
from sqlalchemy.dialects.postgresql import insert

from app.auth.tokens import (
    LEEWAY_SECONDS,
    MAX_DEVELOPMENT_TOKEN_SECONDS,
    Collapse,
    TokenRevocations,
)
from app.models.schema import development_token_revocations as table

__all__ = ["REVOKED_BEFORE_JTI", "load_revocations", "revoke_development_token"]

logger = logging.getLogger("adg.auth")

#: Reserved ``jti`` of the revoke-all row. A real ``jti`` is URL-safe base64, never ``*``.
REVOKED_BEFORE_JTI = "*revoked-before*"


def _instant(seconds: int) -> dt.datetime:
    return dt.datetime.fromtimestamp(seconds, tz=dt.UTC)


def _row_jti(client: str | None, jti: str) -> str:
    return jti if client is None else f"{client}:{jti}"


def _watermark(jti: str, mark: int) -> Any:
    """Upsert a watermark sentinel row; a later watermark (another instance's) wins."""
    statement = insert(table).values(
        jti=jti,
        expires_at=_instant(mark + MAX_DEVELOPMENT_TOKEN_SECONDS + LEEWAY_SECONDS),
        revoked_at=_instant(mark),
    )
    return statement.on_conflict_do_update(
        index_elements=[table.c.jti],
        set_={
            "expires_at": sa.func.greatest(table.c.expires_at, statement.excluded.expires_at),
            "revoked_at": sa.func.greatest(table.c.revoked_at, statement.excluded.revoked_at),
        },
    )


def _expired(now: dt.datetime) -> sa.Delete:
    # The verifier accepts a token until exp + leeway, so its row must outlive that too.
    return sa.delete(table).where(table.c.expires_at < now - dt.timedelta(seconds=LEEWAY_SECONDS))


async def revoke_development_token(
    database: Any,
    revocations: TokenRevocations,
    *,
    jti: str,
    expires: int,
    iat: int | None = None,
    client: str | None = None,
) -> None:
    """End one token: refused by this process at once, and recorded for the next one.

    ``iat`` and ``client`` (the token's ``ck``) come from its verified claims; without
    ``client`` the token takes the unpartitioned path exactly as before B12F.
    """
    result = revocations.revoke(jti, expires, iat=iat, client=client)
    revoked_all = result is True
    collapse = result if isinstance(result, Collapse) else None
    now = dt.datetime.now(tz=dt.UTC)
    row = (
        insert(table)
        .values(jti=_row_jti(client, jti), expires_at=_instant(expires), revoked_at=now)
        .on_conflict_do_nothing(index_elements=[table.c.jti])
    )
    try:
        async with database.session() as session:
            if revoked_all:
                assert revocations.revoked_before is not None
                watermark = revocations.revoked_before
                # Rows revoked after the watermark's second are not covered by it: keep them.
                # revoked_at has sub-second precision but iat whole seconds, so a row from
                # within that second is covered (its token's iat <= watermark).
                await session.execute(
                    sa.delete(table).where(table.c.revoked_at < _instant(watermark + 1))
                )
                await session.execute(_watermark(REVOKED_BEFORE_JTI, watermark))
                await session.execute(row)
            else:
                if collapse is not None:
                    # Exactly the rows the identity watermark now covers. Rows another
                    # instance wrote for this identity are not known to cover: they stay.
                    await session.execute(
                        sa.delete(table).where(
                            table.c.jti.in_([_row_jti(collapse.client, j) for j in collapse.jtis])
                        )
                    )
                    await session.execute(
                        _watermark(_row_jti(collapse.client, REVOKED_BEFORE_JTI), collapse.mark)
                    )
                # Absent when the identity watermark covers this token itself.
                if revocations.is_revoked(jti):
                    await session.execute(row)
                await session.execute(_expired(now))
            await session.commit()
    except Exception:
        logger.error(
            "auth.revocations.write_failed",
            extra={
                "jti": jti,
                "revoked_all": revoked_all,
                "consequence": "held in memory only: this revocation will not survive an API "
                "restart, after which the signed-out session is accepted until it expires",
            },
        )
        raise
    if revoked_all:
        logger.warning(
            "auth.revocations.cap_reached",
            extra={
                "revoked_before": revocations.revoked_before,
                "site_wide": True,
                "consequence": "every development session issued so far has ended",
            },
        )
    elif collapse is not None and collapse.evicted:
        logger.warning(
            "auth.revocations.cap_reached",
            extra={
                "evicted_ck": collapse.client,
                "consequence": "the sessions issued to the heaviest client identity have ended",
            },
        )
    elif collapse is not None:
        logger.info(
            "auth.revocations.client_collapsed",
            extra={"ck": collapse.client, "revoked_before": collapse.mark},
        )


async def load_revocations(database: Any, revocations: TokenRevocations) -> None:
    """Read the unexpired revocations into ``revocations``. Never raises.

    If the database cannot be read, every development token issued before this moment is
    refused instead (fail closed): one of them may have been signed out by an earlier process.
    Tokens issued from now on are tracked in memory as usual.
    """
    started = int(time.time())
    try:
        async with database.session() as session:
            await session.execute(_expired(dt.datetime.now(tz=dt.UTC)))
            rows = (
                await session.execute(
                    sa.select(table.c.jti, table.c.expires_at, table.c.revoked_at)
                )
            ).all()
            await session.commit()
    except Exception as exc:  # any failure: the database, the driver, a missing table
        revocations.issued_before_refused = started
        logger.error(
            "auth.revocations.unavailable",
            extra={"error": f"{type(exc).__name__}: {exc}".splitlines()[0]},
        )
        return
    watermark: int | None = None
    plain: list[tuple[str, int]] = []
    partitioned: list[tuple[str, str, int, int]] = []
    client_marks: list[tuple[str, int]] = []
    for jti, expires_at, revoked_at in rows:
        client, separator, rest = jti.partition(":")
        if not separator:
            if jti == REVOKED_BEFORE_JTI:
                watermark = int(revoked_at.timestamp())
            else:
                plain.append((jti, int(expires_at.timestamp())))
        elif rest == REVOKED_BEFORE_JTI:
            client_marks.append((client, int(revoked_at.timestamp())))
        else:
            # The row keeps no iat; revoked_at bounds it from above (a token is revoked after
            # it is issued, on a clock that never steps back), so a later identity watermark
            # still covers this token.
            partitioned.append(
                (client, rest, int(expires_at.timestamp()), int(revoked_at.timestamp()))
            )
    revocations.load(
        plain, revoked_before=watermark, partitioned=partitioned, client_marks=client_marks
    )
    logger.info("auth.revocations.loaded", extra={"count": len(rows), "revoked_before": watermark})
