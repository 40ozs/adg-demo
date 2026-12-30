"""Bearer-token verification for the two supported authentication modes.

Verification is where a mistake is fatal and invisible, so the two modes share no code
paths and no defaults:

* :class:`OidcTokenVerifier` accepts only asymmetric signatures, only from the configured
  issuer, only for the configured audience, and only with a key it fetched from the
  tenant's JWKS endpoint.
* :class:`DevelopmentTokenVerifier` accepts only HS256 tokens this process itself issued,
  under a distinctive issuer that no real tenant can produce.

The algorithm allow-lists are explicit in both. A verifier that accepts ``alg`` from the
token is the classic JWT vulnerability, and passing ``algorithms=`` is what forecloses it.

Neither verifier is ever selected by anything but :func:`build_verifier`, which reads the
mode from settings — and :class:`app.config.Settings` refuses to start a production process
in development mode. There is no code path in which a development token is accepted by a
production deployment.
"""

from __future__ import annotations

import datetime as dt
import logging
import secrets
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any, Protocol

import jwt
from jwt import PyJWKClient

from app.auth.principal import AuthSource

__all__ = [
    "DEVELOPMENT_AUDIENCE",
    "DEVELOPMENT_ISSUER",
    "LEEWAY_SECONDS",
    "MAX_DEVELOPMENT_TOKEN_SECONDS",
    "REVOCATION_CAP",
    "REVOCATION_CLIENT_CAP",
    "Collapse",
    "DevelopmentTokenVerifier",
    "OidcTokenVerifier",
    "TokenError",
    "TokenRevocations",
    "TokenVerifier",
    "build_verifier",
    "issue_development_token",
]

logger = logging.getLogger("adg.auth")

#: Deliberately not a URL. A development token cannot be mistaken for a tenant's token by
#: anything reading logs, and cannot collide with a real issuer value.
DEVELOPMENT_ISSUER = "adg-development-only"
DEVELOPMENT_AUDIENCE = "adg-api"

_OIDC_ALGORITHMS = ["RS256", "RS384", "RS512", "ES256", "ES384"]
_DEVELOPMENT_ALGORITHM = "HS256"

#: Tolerance for clock skew between ADG and the identity provider.
LEEWAY_SECONDS = 60

#: The longest development-token lifetime Settings accepts (dev_auth_token_lifetime_minutes).
MAX_DEVELOPMENT_TOKEN_SECONDS = 1440 * 60

#: Most per-token revocations held (B12-R M1). A sign-out past it revokes every token issued
#: so far instead (:attr:`TokenRevocations.revoked_before`); the per-token set keeps only the
#: crossing sign-out's own entry.
REVOCATION_CAP = 10_000

#: Most per-token revocations one client identity (a token's ``ck`` claim) holds (B12F, remedy
#: (a')). One more collapses them into that identity's watermark, which refuses only its own
#: tokens. An identity holds at most P + 1 records, so nothing global happens while
#: k * (P + 1) + H < C: with C = 10 000, P = 16 and H <= 500 honest records, about 560 distinct
#: identities must hold live records before any other identity can be touched, and a site-wide
#: watermark needs at least C / 2 = 5 000 identities.
REVOCATION_CLIENT_CAP = 16

#: Expired revocations are swept at most this often, so a sign-out is O(1) on average.
_PRUNE_INTERVAL_SECONDS = 60


class TokenError(Exception):
    """A bearer token could not be verified.

    The message is written for the operator reading the API log and is safe to return to
    the caller: it names the failure class and never echoes the token or its claims.
    """


class TokenVerifier(Protocol):
    """Verifies a bearer token and returns its claims."""

    source: AuthSource

    def verify(self, token: str) -> Mapping[str, Any]:
        """Return verified claims, or raise :class:`TokenError`."""


class OidcTokenVerifier:
    """Verifies tokens issued by an OIDC provider (Microsoft Entra ID in production).

    Signing keys come from the tenant's JWKS endpoint and are cached by
    :class:`jwt.PyJWKClient` across requests. The fetch is blocking, which is why callers
    run :meth:`verify` in a worker thread rather than on the event loop.
    """

    source: AuthSource = "oidc"

    def __init__(
        self,
        *,
        issuer: str,
        audience: str,
        jwks_url: str,
        jwks_cache_seconds: int = 600,
    ) -> None:
        self._issuer = issuer
        self._audience = audience
        self._jwks = PyJWKClient(jwks_url, cache_keys=True, lifespan=jwks_cache_seconds)

    def verify(self, token: str) -> Mapping[str, Any]:
        try:
            signing_key = self._jwks.get_signing_key_from_jwt(token)
        except jwt.PyJWKClientError as exc:
            # The text of a failed fetch names the address and the network error, so it goes to
            # the log (message too: the text format prints only the message), not to a caller.
            # The library also puts the caller's own `kid` in it: cut to a fixed length, and
            # %r so a newline or escape in a kid cannot start a line of its own.
            detail = str(exc)[:500]
            logger.warning(
                "auth.jwks.key_not_retrieved error=%r",
                detail,
                extra={"error": detail},
            )
            raise TokenError(
                "The signing key for this token could not be retrieved from the identity "
                "provider; the API's log has the detail."
            ) from exc
        except jwt.exceptions.InvalidTokenError as exc:
            raise TokenError(f"This is not a well-formed JWT: {exc}") from exc

        try:
            claims = jwt.decode(
                token,
                signing_key.key,
                algorithms=_OIDC_ALGORITHMS,
                audience=self._audience,
                issuer=self._issuer,
                leeway=LEEWAY_SECONDS,
                options={"require": ["exp", "iss", "aud", "sub"]},
            )
        except jwt.ExpiredSignatureError as exc:
            raise TokenError("This token has expired; sign in again.") from exc
        except jwt.InvalidAudienceError as exc:
            raise TokenError(
                "This token was issued for a different audience. Check that the client "
                "requests a token for ADG's application ID URI."
            ) from exc
        except jwt.InvalidIssuerError as exc:
            raise TokenError(
                "This token was issued by a different issuer than ADG_OIDC_ISSUER."
            ) from exc
        except jwt.exceptions.InvalidTokenError as exc:
            raise TokenError(f"This token could not be verified: {exc}") from exc

        return claims


@dataclass(frozen=True, slots=True)
class Collapse:
    """One client identity's per-token revocations replaced by its watermark (B12F)."""

    client: str
    #: The newest ``iat`` among the tokens it covers: every one of them has ``iat <= mark``,
    #: and a token the identity was issued afterwards (a switch's new token) is not refused.
    mark: int
    #: The per-token entries the watermark replaced.
    jtis: tuple[str, ...]
    #: True when the global cap chose this identity (the heaviest) rather than its own cap.
    evicted: bool


class TokenRevocations:
    """The ``jti`` of every development token signed out before it expired (B12, E24).

    Checked on every verification without a database round trip: a request that is going to
    be refused must not cost a connection (``tests/api/test_authorization.py``). The
    ``/auth/dev/logout`` route also writes each revocation to the database, and the API loads
    the unexpired ones at startup (:mod:`app.auth.revocations`), so a restart does not bring a
    signed-out token back.

    Bounded (B12-R M1): at most :data:`REVOCATION_CAP` records. A sign-out that would pass the
    cap revokes every token issued up to that second instead (:attr:`revoked_before`), and the
    per-token set is emptied except for the crossing sign-out's own entry: every visitor signs in
    again.

    Partitioned by client identity (B12F, remedy (a')): a token carrying ``ck`` (issued only
    behind a trusted, edge-proven client address) is counted against its identity. Past
    :data:`REVOCATION_CLIENT_CAP` that identity's entries collapse into its own watermark. At
    the global cap the identity holding the most entries (at least two) collapses instead, and
    the site-wide watermark fires only when no identity holds two. Tokens without ``ck`` (every
    unidentified client, and every B12 token) are never pooled: they take exactly the path
    above. Known edge, kept as accepted: a switch whose sign-out crosses the site-wide cap
    refuses the new token at once, because that watermark is "now".

    shortcut: one API process holds the set; a deployment running several API processes needs
    a shared lookup instead. Every ADG deployment today runs one (``python -m app``).
    """

    def __init__(self) -> None:
        self._expiry: dict[str, int] = {}
        #: ck -> {jti: iat} for the per-token entries that carry an identity.
        self._members: dict[str, dict[str, int]] = {}
        #: ck -> (mark, until): tokens of that identity with iat <= mark are revoked; the entry
        #: is dropped once every such token has expired anyway (until).
        self._client_mark: dict[str, tuple[int, int]] = {}
        self._next_prune = 0
        #: Set when the startup load failed: tokens issued before this instant could have
        #: been revoked by an earlier process, so they are refused rather than trusted.
        self.issued_before_refused: int | None = None
        #: Set when the cap was reached: every token issued at or before this instant is
        #: revoked. Persisted, so a restart keeps it (app.auth.revocations).
        self.revoked_before: int | None = None

    def revoke(
        self,
        jti: str,
        expires: int,
        *,
        iat: int | None = None,
        client: str | None = None,
        now: float | None = None,
    ) -> bool | Collapse:
        """Revoke one token.

        Returns True when the cap turned it into :attr:`revoked_before`, a :class:`Collapse`
        when an identity's entries became its watermark, and False when it was recorded alone.
        ``client`` and ``iat`` come from the verified claims; without ``client`` the token
        takes the unpartitioned path.
        """
        current = int(now if now is not None else time.time())
        if current >= self._next_prune:
            self.prune(current)
        if jti in self._expiry:
            self._expiry[jti] = expires
            return False
        if client is not None:
            # iat <= the revocation instant: the safe stand-in if a caller has none.
            iat = current if iat is None else iat
            if len(self._members.get(client, ())) >= REVOCATION_CLIENT_CAP:
                return self._collapse(client, iat, evicted=False)
        if len(self._expiry) + len(self._client_mark) >= REVOCATION_CAP:
            heaviest = max(self._members, key=lambda c: len(self._members[c]), default=None)
            if heaviest is not None and len(self._members[heaviest]) >= 2:
                if heaviest == client:
                    return self._collapse(client, iat, evicted=True)
                collapse = self._collapse(heaviest, None, evicted=True)
                self._add(jti, expires, iat, client)
                return collapse
            # Same-second tokens are covered too: iat has whole-second resolution.
            self.revoked_before = max(current, self.revoked_before or current)
            # Kept: if the clock stepped back past this token's iat, the watermark misses it.
            self._expiry = {jti: expires}
            self._members = {} if client is None or iat is None else {client: {jti: iat}}
            # The site-wide watermark covers every identity watermark at or before it.
            self._client_mark = {
                c: mark for c, mark in self._client_mark.items() if mark[0] > self.revoked_before
            }
            return True
        self._add(jti, expires, iat, client)
        return False

    def _add(self, jti: str, expires: int, iat: int | None, client: str | None) -> None:
        self._expiry[jti] = expires
        if client is not None and iat is not None:
            self._members.setdefault(client, {})[jti] = iat

    def _collapse(self, client: str, iat: int | None, *, evicted: bool) -> Collapse:
        members = self._members.get(client, {})
        previous = self._client_mark.get(client)
        mark = max(
            [*members.values(), *([] if iat is None else [iat]), *(previous or ())[:1]],
            default=0,
        )
        # The watermark before the entries go, as revoke() does for the site-wide one: a
        # verification between the two reads is still refused (B12-R-C N-1).
        self._client_mark[client] = (
            mark,
            mark + MAX_DEVELOPMENT_TOKEN_SECONDS + LEEWAY_SECONDS,
        )
        self._expiry = {key: exp for key, exp in self._expiry.items() if key not in members}
        self._members = {c: m for c, m in self._members.items() if c != client}
        return Collapse(client=client, mark=mark, jtis=tuple(members), evicted=evicted)

    def prune(self, now: int) -> None:
        """Drop entries whose token the verifier refuses by ``exp`` alone (exp + leeway)."""
        # Rebuilt and swapped, never mutated in a loop: verification threads read the dict.
        cutoff = now - LEEWAY_SECONDS
        self._expiry = {key: exp for key, exp in self._expiry.items() if exp >= cutoff}
        members = {
            client: {jti: iat for jti, iat in entries.items() if jti in self._expiry}
            for client, entries in self._members.items()
        }
        self._members = {client: entries for client, entries in members.items() if entries}
        self._client_mark = {
            client: mark for client, mark in self._client_mark.items() if mark[1] >= now
        }
        self._next_prune = now + _PRUNE_INTERVAL_SECONDS

    def load(
        self,
        revoked: Iterable[tuple[str, int]],
        *,
        revoked_before: int | None = None,
        partitioned: Iterable[tuple[str, str, int, int]] = (),
        client_marks: Iterable[tuple[str, int]] = (),
    ) -> None:
        """Add what an earlier process recorded. ``partitioned`` is (ck, jti, exp, iat bound)
        and ``client_marks`` is (ck, mark)."""
        self._expiry = {**self._expiry, **dict(revoked)}
        if revoked_before is not None:
            self.revoked_before = max(revoked_before, self.revoked_before or revoked_before)
        for client, jti, expires, iat in partitioned:
            self._add(jti, expires, iat, client)
        for client, mark in client_marks:
            previous = self._client_mark.get(client)
            mark = max(mark, previous[0]) if previous else mark
            self._client_mark[client] = (
                mark,
                mark + MAX_DEVELOPMENT_TOKEN_SECONDS + LEEWAY_SECONDS,
            )

    def is_revoked(self, jti: str) -> bool:
        return jti in self._expiry

    def client_revoked_before(self, client: object) -> int | None:
        """The identity watermark for ``client`` (a token's ``ck``), or None."""
        mark = self._client_mark.get(client) if isinstance(client, str) else None
        return None if mark is None else mark[0]

    @property
    def records(self) -> int:
        """Per-token entries plus identity watermarks: what :data:`REVOCATION_CAP` bounds."""
        return len(self._expiry) + len(self._client_mark)

    def __len__(self) -> int:
        return len(self._expiry)


class DevelopmentTokenVerifier:
    """Verifies the short-lived tokens the development login endpoint issues.

    Symmetric, because this verifier and the issuer are the same process. That is exactly
    why it must never run in production, and :class:`app.config.Settings` enforces it.
    """

    source: AuthSource = "development"

    def __init__(self, *, secret: str) -> None:
        if not secret:
            raise ValueError("A development token secret is required.")
        self._secret = secret
        self.revocations = TokenRevocations()

    def verify(self, token: str) -> Mapping[str, Any]:
        try:
            claims = jwt.decode(
                token,
                self._secret,
                algorithms=[_DEVELOPMENT_ALGORITHM],
                audience=DEVELOPMENT_AUDIENCE,
                issuer=DEVELOPMENT_ISSUER,
                leeway=LEEWAY_SECONDS,
                # 'jti' since B12: a token issued before revocation existed cannot be signed
                # out, so it is refused rather than left valid until it expires.
                options={"require": ["exp", "iss", "aud", "sub", "iat", "jti"]},
            )
        except jwt.ExpiredSignatureError as exc:
            raise TokenError(
                "This development session has expired; sign in again at /login."
            ) from exc
        except jwt.exceptions.InvalidTokenError as exc:
            raise TokenError(f"This development token could not be verified: {exc}") from exc
        # The set before the watermarks: revoke() sets a watermark before it clears the set,
        # so a sign-out that crosses a cap between the reads is still refused.
        revoked = self.revocations.is_revoked(str(claims["jti"]))
        client_mark = self.revocations.client_revoked_before(claims.get("ck"))
        revoked_before = self.revocations.revoked_before
        iat = int(claims["iat"])
        if (
            revoked
            or (client_mark is not None and iat <= client_mark)
            or (revoked_before is not None and iat <= revoked_before)
        ):
            raise TokenError("This development session has ended; sign in again at /login.")
        refused_before = self.revocations.issued_before_refused
        if refused_before is not None and int(claims["iat"]) < refused_before:
            raise TokenError(
                "This development session began before the API restarted, and the sessions "
                "signed out earlier could not be read from the database; sign in again at /login."
            )
        return claims


def issue_development_token(
    *,
    secret: str,
    subject: str,
    roles: list[str],
    display_name: str,
    email: str | None,
    lifetime: dt.timedelta,
    now: dt.datetime | None = None,
    client_key: str | None = None,
) -> tuple[str, dt.datetime]:
    """Sign a development token. Returns the token and the instant it expires.

    ``client_key`` is the keyed hash of a trusted client address (B12F); it becomes the ``ck``
    claim that partitions revocations. None for an unidentified client: no claim at all.
    """
    issued_at = now or dt.datetime.now(tz=dt.UTC)
    expires_at = issued_at + lifetime
    payload: dict[str, Any] = {
        "iss": DEVELOPMENT_ISSUER,
        "aud": DEVELOPMENT_AUDIENCE,
        "sub": subject,
        "name": display_name,
        "roles": roles,
        "iat": int(issued_at.timestamp()),
        "exp": int(expires_at.timestamp()),
        # Names this token, so /auth/dev/logout can end it alone (B12, E24).
        "jti": secrets.token_urlsafe(16),
    }
    if email:
        payload["email"] = email
    if client_key is not None:
        payload["ck"] = client_key
    return jwt.encode(payload, secret, algorithm=_DEVELOPMENT_ALGORITHM), expires_at


def build_verifier(settings: Any) -> TokenVerifier:
    """The verifier for the configured mode.

    Typed loosely against ``Settings`` to keep :mod:`app.config` free of a dependency on
    the auth package; the attributes read here are validated there.
    """
    if settings.auth_mode == "oidc":
        logger.info(
            "auth.mode.oidc",
            extra={"issuer": settings.oidc_issuer, "audience": settings.oidc_audience},
        )
        if settings.client_ip_trust:
            logger.info("auth.client_identity.ignored", extra={"reason": "not development auth"})
        return OidcTokenVerifier(
            issuer=settings.oidc_issuer,
            audience=settings.oidc_audience,
            jwks_url=settings.oidc_jwks_url,
        )
    # Loud, and at WARNING: an operator who lands here in a shared environment has
    # misconfigured something that matters.
    logger.warning(
        "auth.mode.development",
        extra={"environment": settings.environment},
    )
    if settings.is_demo_release and not settings.client_ip_trust:
        logger.warning(
            "auth.revocations.unpartitioned",
            extra={"consequence": "revocations are not partitioned by client (B12F)"},
        )
    return DevelopmentTokenVerifier(secret=settings.resolved_dev_auth_secret)
