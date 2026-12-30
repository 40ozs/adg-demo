"""Token verification, including the attacks it exists to stop.

The OIDC verifier is exercised against a locally generated RSA key with its JWKS client
replaced, because a test that reached a tenant would be a test that fails when the network
does. What is *not* replaced is :func:`jwt.decode` and its options — the signature check,
the issuer and audience checks, and the algorithm allow-list are the behavior under test.
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import json
from typing import Any

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

import app.auth.tokens as tokens_module
from app.auth.tokens import (
    DEVELOPMENT_AUDIENCE,
    DEVELOPMENT_ISSUER,
    DevelopmentTokenVerifier,
    OidcTokenVerifier,
    TokenError,
    TokenRevocations,
    build_verifier,
    issue_development_token,
)
from app.config import build_settings

ISSUER = "https://login.microsoftonline.com/tenant/v2.0"
AUDIENCE = "api://adg"
SECRET = "a-development-secret-that-is-long-enough"


# --------------------------------------------------------------------- development mode


class TestTheDevelopmentVerifier:
    def test_it_accepts_a_token_this_process_issued(self) -> None:
        token, expires_at = issue_development_token(
            secret=SECRET,
            subject="dev:admin",
            roles=["admin"],
            display_name="Development Administrator",
            email="admin@development.invalid",
            lifetime=dt.timedelta(minutes=5),
        )

        claims = DevelopmentTokenVerifier(secret=SECRET).verify(token)

        assert claims["sub"] == "dev:admin"
        assert claims["roles"] == ["admin"]
        assert claims["iss"] == DEVELOPMENT_ISSUER
        assert claims["aud"] == DEVELOPMENT_AUDIENCE
        assert expires_at > dt.datetime.now(tz=dt.UTC)

    def test_it_refuses_a_token_signed_with_another_secret(self) -> None:
        token, _ = issue_development_token(
            secret="a-different-secret-entirely-and-long",
            subject="dev:admin",
            roles=["admin"],
            display_name="x",
            email=None,
            lifetime=dt.timedelta(minutes=5),
        )

        with pytest.raises(TokenError, match="could not be verified"):
            DevelopmentTokenVerifier(secret=SECRET).verify(token)

    def test_it_refuses_an_expired_token_and_says_how_to_recover(self) -> None:
        token, _ = issue_development_token(
            secret=SECRET,
            subject="dev:admin",
            roles=["admin"],
            display_name="x",
            email=None,
            lifetime=dt.timedelta(minutes=-120),
        )

        with pytest.raises(TokenError, match="expired"):
            DevelopmentTokenVerifier(secret=SECRET).verify(token)

    def test_it_refuses_a_tenant_token(self) -> None:
        """A real token must not be accepted by the development verifier either: the two
        modes share no trust, in both directions."""
        token = jwt.encode(
            {
                "iss": ISSUER,
                "aud": AUDIENCE,
                "sub": "x",
                "exp": _in(dt.timedelta(minutes=5)),
            },
            SECRET,
            algorithm="HS256",
        )

        with pytest.raises(TokenError):
            DevelopmentTokenVerifier(secret=SECRET).verify(token)

    def test_it_refuses_a_token_with_no_expiry(self) -> None:
        token = jwt.encode(
            {"iss": DEVELOPMENT_ISSUER, "aud": DEVELOPMENT_AUDIENCE, "sub": "x"},
            SECRET,
            algorithm="HS256",
        )

        with pytest.raises(TokenError):
            DevelopmentTokenVerifier(secret=SECRET).verify(token)

    def test_it_cannot_be_built_without_a_secret(self) -> None:
        with pytest.raises(ValueError, match="secret is required"):
            DevelopmentTokenVerifier(secret="")

    def test_it_refuses_a_token_without_a_jti(self) -> None:
        """B12: a token issued before revocation existed cannot be signed out, so it is
        refused rather than left valid until it expires."""
        token = jwt.encode(
            {
                "iss": DEVELOPMENT_ISSUER,
                "aud": DEVELOPMENT_AUDIENCE,
                "sub": "dev:viewer",
                "roles": ["viewer"],
                "iat": _in(dt.timedelta(0)),
                "exp": _in(dt.timedelta(minutes=5)),
            },
            SECRET,
            algorithm="HS256",
        )

        with pytest.raises(TokenError, match="jti"):
            DevelopmentTokenVerifier(secret=SECRET).verify(token)

    def test_each_token_has_its_own_jti(self) -> None:
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        first, second = (verifier.verify(_development_token())["jti"] for _ in range(2))

        assert first and second and first != second

    def test_it_refuses_a_revoked_token_and_only_that_one(self) -> None:
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        revoked, other = _development_token(), _development_token()
        claims = verifier.verify(revoked)

        verifier.revocations.revoke(claims["jti"], claims["exp"])

        with pytest.raises(TokenError, match="session has ended"):
            verifier.verify(revoked)
        assert verifier.verify(other)["sub"] == "dev:viewer"

    def test_after_a_failed_startup_load_older_tokens_are_refused(self) -> None:
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        older = _development_token()
        verifier.revocations.issued_before_refused = _in(dt.timedelta(seconds=30))

        with pytest.raises(TokenError, match="could not be read"):
            verifier.verify(older)

    def test_it_refuses_a_token_signed_with_none(self) -> None:
        """The oldest JWT attack: alg=none. Passing an explicit algorithm list is what
        forecloses it, and this is the test that proves the list is passed."""
        unsigned = jwt.encode(
            {
                "iss": DEVELOPMENT_ISSUER,
                "aud": DEVELOPMENT_AUDIENCE,
                "sub": "dev:admin",
                "roles": ["admin"],
                "exp": _in(dt.timedelta(minutes=5)),
            },
            key="",
            algorithm="none",
        )

        with pytest.raises(TokenError):
            DevelopmentTokenVerifier(secret=SECRET).verify(unsigned)


# ---------------------------------------------------------------------------- OIDC mode


@pytest.fixture(scope="module")
def signing_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def oidc_verifier(
    signing_key: rsa.RSAPrivateKey, monkeypatch: pytest.MonkeyPatch
) -> OidcTokenVerifier:
    """A verifier whose JWKS endpoint is this test's key, and nothing else replaced."""
    verifier = OidcTokenVerifier(
        issuer=ISSUER,
        audience=AUDIENCE,
        jwks_url="https://login.microsoftonline.com/tenant/discovery/v2.0/keys",
    )

    class LocalJwks:
        def get_signing_key_from_jwt(self, token: str) -> Any:
            class Key:
                key = signing_key.public_key()

            return Key()

    monkeypatch.setattr(verifier, "_jwks", LocalJwks())
    return verifier


def rs256(signing_key: rsa.RSAPrivateKey, **overrides: Any) -> str:
    claims: dict[str, Any] = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": "00000000-0000-0000-0000-000000000001",
        "roles": ["viewer"],
        "exp": _in(dt.timedelta(minutes=10)),
    }
    claims.update(overrides)
    return jwt.encode(claims, signing_key, algorithm="RS256")


class TestTheOidcVerifier:
    def test_it_accepts_a_correctly_issued_token(
        self, oidc_verifier: OidcTokenVerifier, signing_key: rsa.RSAPrivateKey
    ) -> None:
        claims = oidc_verifier.verify(rs256(signing_key))

        assert claims["sub"] == "00000000-0000-0000-0000-000000000001"
        assert claims["roles"] == ["viewer"]

    def test_it_refuses_a_token_for_another_audience(
        self, oidc_verifier: OidcTokenVerifier, signing_key: rsa.RSAPrivateKey
    ) -> None:
        with pytest.raises(TokenError, match="different audience"):
            oidc_verifier.verify(rs256(signing_key, aud="api://something-else"))

    def test_it_refuses_a_token_from_another_issuer(
        self, oidc_verifier: OidcTokenVerifier, signing_key: rsa.RSAPrivateKey
    ) -> None:
        """A token from another tenant is signed by a key ADG never fetched, but the issuer
        check has to bite on its own: a multi-tenant JWKS would otherwise validate it."""
        with pytest.raises(TokenError, match="different issuer"):
            oidc_verifier.verify(
                rs256(signing_key, iss="https://login.microsoftonline.com/other/v2.0")
            )

    def test_it_refuses_an_expired_token(
        self, oidc_verifier: OidcTokenVerifier, signing_key: rsa.RSAPrivateKey
    ) -> None:
        with pytest.raises(TokenError, match="expired"):
            oidc_verifier.verify(rs256(signing_key, exp=_in(dt.timedelta(minutes=-10))))

    def test_it_refuses_a_token_with_no_subject(
        self, oidc_verifier: OidcTokenVerifier, signing_key: rsa.RSAPrivateKey
    ) -> None:
        token = jwt.encode(
            {"iss": ISSUER, "aud": AUDIENCE, "exp": _in(dt.timedelta(minutes=5))},
            signing_key,
            algorithm="RS256",
        )

        with pytest.raises(TokenError):
            oidc_verifier.verify(token)

    def test_it_refuses_a_symmetric_token_signed_with_the_public_key(
        self, oidc_verifier: OidcTokenVerifier, signing_key: rsa.RSAPrivateKey
    ) -> None:
        """Algorithm confusion, the attack that makes asymmetric verification worth having.

        The public key is public. If the verifier accepted HS256, anyone could sign a token
        with the published key material and be believed. The allow-list is what stops it.
        """
        public_pem = signing_key.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        # Assembled by hand rather than with jwt.encode, which refuses to sign an HMAC
        # token with PEM key material. An attacker has no such scruples, so the test does
        # not either: this is the wire format a forgery would arrive in.
        forged = _hs256_by_hand(
            {"alg": "HS256", "typ": "JWT"},
            {
                "iss": ISSUER,
                "aud": AUDIENCE,
                "sub": "attacker",
                "roles": ["admin"],
                "exp": _in(dt.timedelta(minutes=10)),
            },
            key=public_pem,
        )

        with pytest.raises(TokenError):
            oidc_verifier.verify(forged)

    def test_it_refuses_an_unsigned_token(
        self, oidc_verifier: OidcTokenVerifier, signing_key: rsa.RSAPrivateKey
    ) -> None:
        unsigned = jwt.encode(
            {
                "iss": ISSUER,
                "aud": AUDIENCE,
                "sub": "attacker",
                "roles": ["admin"],
                "exp": _in(dt.timedelta(minutes=10)),
            },
            key="",
            algorithm="none",
        )

        with pytest.raises(TokenError):
            oidc_verifier.verify(unsigned)

    def test_a_malformed_token_fails_as_a_token_problem(
        self, oidc_verifier: OidcTokenVerifier
    ) -> None:
        with pytest.raises(TokenError):
            oidc_verifier.verify("not-a-jwt")


class TestChoosingTheVerifier:
    def test_development_settings_select_the_development_verifier(self) -> None:
        verifier = build_verifier(build_settings(environment="development"))

        assert isinstance(verifier, DevelopmentTokenVerifier)
        assert verifier.source == "development"

    def test_oidc_settings_select_the_oidc_verifier(self) -> None:
        verifier = build_verifier(
            build_settings(
                environment="production",
                database_url="postgresql+psycopg://adg:secret@db.internal:5432/adg",
                auth_mode="oidc",
                oidc_issuer=ISSUER,
                oidc_audience=AUDIENCE,
                oidc_jwks_url="https://login.microsoftonline.com/tenant/discovery/v2.0/keys",
            )
        )

        assert isinstance(verifier, OidcTokenVerifier)
        assert verifier.source == "oidc"


def _hs256_by_hand(header: dict[str, Any], payload: dict[str, Any], *, key: bytes) -> str:
    signing_input = b".".join(_segment(header) for header in (header, payload))
    signature = hmac.new(key, signing_input, hashlib.sha256).digest()
    return b".".join([signing_input, base64.urlsafe_b64encode(signature).rstrip(b"=")]).decode(
        "ascii"
    )


def _segment(payload: dict[str, Any]) -> bytes:
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).rstrip(b"=")


def _in(delta: dt.timedelta) -> int:
    return int((dt.datetime.now(tz=dt.UTC) + delta).timestamp())


def _development_token() -> str:
    token, _ = issue_development_token(
        secret=SECRET,
        subject="dev:viewer",
        roles=["viewer"],
        display_name="x",
        email=None,
        lifetime=dt.timedelta(minutes=5),
    )
    return token


class TestTheRevocationSet:
    def test_a_revoked_token_stays_refused_until_its_expiry(self) -> None:
        revocations = TokenRevocations()
        revocations.revoke("a", expires=1_000, now=900)
        revocations.revoke("b", expires=5_000, now=1_000 + 59)  # within the leeway

        assert revocations.is_revoked("a")
        assert revocations.is_revoked("b")

    def test_entries_past_their_expiry_are_pruned(self) -> None:
        revocations = TokenRevocations()
        revocations.revoke("a", expires=1_000, now=900)

        revocations.revoke("b", expires=5_000, now=1_000 + 61)

        assert not revocations.is_revoked("a")
        assert revocations.is_revoked("b")
        assert len(revocations) == 1

    def test_loading_adds_to_what_this_process_revoked(self) -> None:
        revocations = TokenRevocations()
        revocations.revoke("mine", expires=2**40)

        revocations.load([("earlier", 2**40)])

        assert revocations.is_revoked("mine") and revocations.is_revoked("earlier")

    def test_a_sign_out_does_not_sweep_until_the_interval_passes(self) -> None:
        """B12-R M1: the write is O(1); expired entries go at most once a minute."""
        revocations = TokenRevocations()
        revocations.revoke("a", expires=1_000, now=1_100)  # sweeps first; the next is due 1_160

        revocations.revoke("b", expires=5_000, now=1_159)
        assert revocations.is_revoked("a")  # long expired, but no sweep was due

        revocations.revoke("c", expires=5_000, now=1_160)
        assert not revocations.is_revoked("a")
        assert revocations.is_revoked("b") and revocations.is_revoked("c")


def _issued_at(moment: dt.datetime) -> str:
    token, _ = issue_development_token(
        secret=SECRET,
        subject="dev:viewer",
        roles=["viewer"],
        display_name="x",
        email=None,
        lifetime=dt.timedelta(hours=1),
        now=moment,
    )
    return token


class TestTheRevocationCap:
    """B12-R M1: past the cap, sign-out revokes every token issued so far (a watermark)."""

    def test_overflow_sets_the_watermark_and_refuses_every_older_token(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 2)
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        now = dt.datetime.now(tz=dt.UTC)
        old = [_issued_at(now - dt.timedelta(minutes=10)) for _ in range(4)]
        claims = [verifier.verify(token) for token in old]
        watermark = int((now - dt.timedelta(minutes=5)).timestamp())

        assert not verifier.revocations.revoke(claims[0]["jti"], claims[0]["exp"], now=watermark)
        assert not verifier.revocations.revoke(claims[1]["jti"], claims[1]["exp"], now=watermark)
        assert verifier.revocations.revoke(claims[2]["jti"], claims[2]["exp"], now=watermark)

        assert verifier.revocations.revoked_before == watermark
        # Only the sign-out that crossed the cap is kept (B12-R-C N-2).
        assert len(verifier.revocations) == 1
        assert verifier.revocations.is_revoked(claims[2]["jti"])
        for token in old:  # including the one never signed out
            with pytest.raises(TokenError, match="session has ended"):
                verifier.verify(token)

    def test_a_token_issued_after_the_watermark_is_accepted(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 0)
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        now = dt.datetime.now(tz=dt.UTC)
        watermark = int((now - dt.timedelta(minutes=5)).timestamp())
        verifier.revocations.revoke("any", expires=watermark + 3600, now=watermark)
        same_second = _issued_at(dt.datetime.fromtimestamp(watermark, tz=dt.UTC))
        later = _issued_at(dt.datetime.fromtimestamp(watermark + 1, tz=dt.UTC))

        with pytest.raises(TokenError, match="session has ended"):
            verifier.verify(same_second)  # iat has whole-second resolution: at = refused
        assert verifier.verify(later)["sub"] == "dev:viewer"

    def test_the_sign_out_that_crosses_the_cap_holds_even_if_the_clock_stepped_back(self) -> None:
        """B12-R-C N-2: a watermark older than the token's iat must not drop its revocation."""
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        now = dt.datetime.now(tz=dt.UTC)
        token = _issued_at(now)
        claims = verifier.verify(token)
        for index in range(tokens_module.REVOCATION_CAP):
            verifier.revocations.revoke(f"filler-{index}", claims["exp"], now=now.timestamp())

        stepped_back = (now - dt.timedelta(minutes=5)).timestamp()
        assert verifier.revocations.revoke(claims["jti"], claims["exp"], now=stepped_back)

        assert verifier.revocations.revoked_before is not None
        assert verifier.revocations.revoked_before < claims["iat"]
        with pytest.raises(TokenError, match="session has ended"):
            verifier.verify(token)

    def test_a_request_racing_the_cap_crossing_is_still_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """B12-R-C N-1: the cap is crossed between the verifier's two reads."""
        monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 1)
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        token = _issued_at(dt.datetime.now(tz=dt.UTC) - dt.timedelta(minutes=10))
        claims = verifier.verify(token)
        revocations = verifier.revocations
        revocations.revoke(claims["jti"], claims["exp"])
        real_is_revoked = revocations.is_revoked

        def cap_crossed_by_another_sign_out(jti: str) -> bool:
            if revocations.revoked_before is None:
                revocations.revoke("another", claims["exp"])  # sets the watermark, clears the set
            return real_is_revoked(jti)

        monkeypatch.setattr(revocations, "is_revoked", cap_crossed_by_another_sign_out)

        with pytest.raises(TokenError, match="session has ended"):
            verifier.verify(token)

    def test_the_cap_is_ten_thousand_and_a_later_watermark_wins(self) -> None:
        assert tokens_module.REVOCATION_CAP == 10_000
        revocations = TokenRevocations()
        revocations.load([], revoked_before=2_000)
        revocations.load([], revoked_before=1_000)
        assert revocations.revoked_before == 2_000


A, B, C, D = "a" * 16, "b" * 16, "c" * 16, "d" * 16
NOW = dt.datetime.now(tz=dt.UTC).replace(microsecond=0)


def _for(client: str | None, minutes_ago: int = 10) -> str:
    """A development token issued to ``client`` (its ``ck``), or to no identity at all."""
    token, _ = issue_development_token(
        secret=SECRET,
        subject="dev:viewer",
        roles=["viewer"],
        display_name="x",
        email=None,
        lifetime=dt.timedelta(hours=1),
        now=NOW - dt.timedelta(minutes=minutes_ago),
        client_key=client,
    )
    return token


def _sign_out(verifier: DevelopmentTokenVerifier, token: str) -> Any:
    """What /auth/dev/logout does in memory: revoke the verified token, with its claims."""
    claims = verifier.verify(token)
    return verifier.revocations.revoke(
        claims["jti"], claims["exp"], iat=claims["iat"], client=claims.get("ck")
    )


def _accepted(verifier: DevelopmentTokenVerifier, token: str) -> bool:
    try:
        verifier.verify(token)
    except TokenError:
        return False
    return True


class TestTheRevocationPartitions:
    """B12F remedy (a'): one client identity can sign out only sessions issued to itself."""

    def test_one_identity_past_its_cap_signs_out_only_itself(self) -> None:
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        bystander_a = _for(A, minutes_ago=20)  # A's, never signed out
        others = [_for(B), _for(None)]
        for _ in range(tokens_module.REVOCATION_CLIENT_CAP):
            assert _sign_out(verifier, _for(A)) is False

        collapse = _sign_out(verifier, _for(A))

        assert isinstance(collapse, tokens_module.Collapse)
        assert (collapse.client, collapse.evicted) == (A, False)
        assert len(collapse.jtis) == tokens_module.REVOCATION_CLIENT_CAP
        assert verifier.revocations.records == 1  # the identity watermark alone
        assert verifier.revocations.revoked_before is None
        assert not _accepted(verifier, bystander_a)
        assert all(_accepted(verifier, token) for token in others)

    def test_an_identity_watermark_refuses_older_same_identity_tokens_and_accepts_newer(
        self,
    ) -> None:
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        older, newer = _for(A, minutes_ago=30), _for(A, minutes_ago=1)
        for _ in range(tokens_module.REVOCATION_CLIENT_CAP + 1):
            _sign_out(verifier, _for(A, minutes_ago=10))

        assert verifier.revocations.client_revoked_before(A) == int(
            (NOW - dt.timedelta(minutes=10)).timestamp()
        )
        assert not _accepted(verifier, older)
        assert _accepted(verifier, newer)

    def test_a_switch_that_crosses_the_identity_cap_keeps_the_new_session(self) -> None:
        """dev-login issues the new token before it revokes the old one (design §5.1)."""
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        for _ in range(tokens_module.REVOCATION_CLIENT_CAP):
            _sign_out(verifier, _for(A, minutes_ago=10))
        old, new = _for(A, minutes_ago=5), _for(A, minutes_ago=0)

        assert isinstance(_sign_out(verifier, old), tokens_module.Collapse)

        assert not _accepted(verifier, old)
        assert _accepted(verifier, new)

    def test_global_overflow_evicts_the_heaviest_identity_only(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 6)
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        kept = {client: _for(client, minutes_ago=20) for client in (A, B, C, D)}
        for client, count in ((B, 2), (A, 3), (C, 1)):  # A is the heaviest, not the first
            for _ in range(count):
                assert _sign_out(verifier, _for(client)) is False
        d_token = _for(D)

        collapse = _sign_out(verifier, d_token)

        assert isinstance(collapse, tokens_module.Collapse)
        assert (collapse.client, collapse.evicted) == (A, True)
        assert verifier.revocations.revoked_before is None
        assert verifier.revocations.records <= 6
        assert not _accepted(verifier, kept[A])
        assert all(_accepted(verifier, kept[c]) for c in (B, C, D))
        assert not _accepted(verifier, d_token)

    def test_site_wide_watermark_only_when_no_identity_holds_two(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 3)
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        for client in (A, B, C):
            _sign_out(verifier, _for(client))

        assert _sign_out(verifier, _for(D)) is True

        assert verifier.revocations.revoked_before is not None
        assert not _accepted(verifier, _for(None, minutes_ago=20))

    def test_records_never_exceed_the_cap(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Random interleavings of sign-outs across identities (and none) and forward clock
        steps: the cap holds, and every token signed out stays refused. Backward steps are not
        covered (docs/ebm/B12-sessions.md, clock steps)."""
        import random

        monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 40)
        monkeypatch.setattr(tokens_module, "REVOCATION_CLIENT_CAP", 4)
        for seed in range(20):
            rng = random.Random(seed)
            revocations = TokenRevocations()
            clients = [f"{i:016x}" for i in range(12)] + [None]
            signed_out: list[tuple[str, int, str | None]] = []
            clock = 1_000_000
            for step in range(400):
                clock += rng.choice((0, 0, 1, 7))
                client = rng.choice(clients)
                iat = clock - rng.randrange(0, 600)
                jti = f"t{seed}-{step}"
                revocations.revoke(jti, clock + 3_600, iat=iat, client=client, now=clock)
                signed_out.append((jti, iat, client))
                assert revocations.records <= 40
                for done, done_iat, done_client in signed_out:
                    mark = revocations.client_revoked_before(done_client)
                    assert (
                        revocations.is_revoked(done)
                        or (mark is not None and done_iat <= mark)
                        or (
                            revocations.revoked_before is not None
                            and done_iat <= revocations.revoked_before
                        )
                    ), (seed, step, done)

    def test_prune_drops_expired_identity_marks_and_recounts(self) -> None:
        revocations = TokenRevocations()
        for index in range(tokens_module.REVOCATION_CLIENT_CAP + 1):
            revocations.revoke(f"a{index}", 2_000, iat=1_000, client=A, now=1_000)
        revocations.revoke("b0", 1_100, iat=1_000, client=B, now=1_000)
        revocations.revoke("b1", 10**9, iat=1_000, client=B, now=1_000)
        assert revocations.client_revoked_before(A) == 1_000

        revocations.prune(1_100 + tokens_module.LEEWAY_SECONDS + 1)
        assert not revocations.is_revoked("b0") and revocations.is_revoked("b1")
        assert revocations.client_revoked_before(A) == 1_000  # until = mark + max + leeway

        limit = 1_000 + tokens_module.MAX_DEVELOPMENT_TOKEN_SECONDS + tokens_module.LEEWAY_SECONDS
        revocations.prune(limit + 1)
        assert revocations.client_revoked_before(A) is None
        assert revocations.records == 1  # b1 alone, counted once for B
        for index in range(tokens_module.REVOCATION_CLIENT_CAP - 1):
            assert revocations.revoke(f"b-more{index}", 99_999, iat=1, client=B, now=limit) is False

    def test_a_request_racing_an_identity_collapse_is_still_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """B12-R-C N-1 per identity: the collapse lands between the verifier's two reads."""
        monkeypatch.setattr(tokens_module, "REVOCATION_CLIENT_CAP", 1)
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        token = _for(A, minutes_ago=10)
        _sign_out(verifier, token)
        revocations = verifier.revocations
        real_is_revoked = revocations.is_revoked

        def collapsed_by_another_sign_out(jti: str) -> bool:
            if revocations.client_revoked_before(A) is None:
                revocations.revoke("another", 2**40, iat=1, client=A)  # sets the mark, clears
            return real_is_revoked(jti)

        monkeypatch.setattr(revocations, "is_revoked", collapsed_by_another_sign_out)

        with pytest.raises(TokenError, match="session has ended"):
            verifier.verify(token)

    def test_tokens_without_ck_follow_the_accepted_path(self) -> None:
        """Unidentified clients are never pooled (D-12 condition 1): far past the identity cap,
        nothing collapses and every other unidentified session stays valid."""
        verifier = DevelopmentTokenVerifier(secret=SECRET)
        bystander = _for(None, minutes_ago=20)
        for _ in range(tokens_module.REVOCATION_CLIENT_CAP * 3):
            assert _sign_out(verifier, _for(None)) is False

        assert "ck" not in jwt.decode(bystander, options={"verify_signature": False})
        assert verifier.revocations.records == tokens_module.REVOCATION_CLIENT_CAP * 3
        assert verifier.revocations.revoked_before is None
        assert _accepted(verifier, bystander)

    def test_an_identity_collapse_sets_the_mark_before_it_clears_the_entries(self) -> None:
        """N-1 inside one collapse: a verification thread switching in between the two writes
        must still see the token revoked, so the mark lands while the entries remain."""
        revocations = TokenRevocations()
        collapsing = [f"a{index}" for index in range(tokens_module.REVOCATION_CLIENT_CAP)]
        for jti in collapsing:
            revocations.revoke(jti, 10**9, iat=1_000, client=A, now=1_000)
        entries_when_marked: list[bool] = []

        class Observed(dict[str, tuple[int, int]]):
            def __setitem__(self, key: str, value: tuple[int, int]) -> None:
                entries_when_marked.append(all(revocations.is_revoked(j) for j in collapsing))
                super().__setitem__(key, value)

        revocations._client_mark = Observed(revocations._client_mark)  # test-only seam

        assert isinstance(
            revocations.revoke("a-last", 10**9, iat=1_000, client=A, now=1_000),
            tokens_module.Collapse,
        )
        assert entries_when_marked == [True]
        assert not any(revocations.is_revoked(jti) for jti in collapsing)

    def test_the_site_wide_watermark_drops_the_identity_marks_it_covers(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Otherwise a store made mostly of identity marks stays at the cap, and every later
        sign-out fires another site-wide sign-out until the marks age out."""
        monkeypatch.setattr(tokens_module, "REVOCATION_CAP", 4)
        monkeypatch.setattr(tokens_module, "REVOCATION_CLIENT_CAP", 1)
        revocations = TokenRevocations()
        for client, iat in ((A, 900), (B, 950), (C, 1_005)):  # C's iat: a clock stepped back
            revocations.revoke(f"{client}-0", 10**9, iat=iat, client=client, now=1_000)
            assert isinstance(
                revocations.revoke(f"{client}-1", 10**9, iat=iat, client=client, now=1_000),
                tokens_module.Collapse,
            )
        revocations.revoke("d0", 10**9, iat=990, client=D, now=1_000)
        assert revocations.records == 4

        assert revocations.revoke("e0", 10**9, iat=990, client="e" * 16, now=1_000) is True

        assert revocations.revoked_before == 1_000
        assert revocations.client_revoked_before(A) is None
        assert revocations.client_revoked_before(B) is None
        assert revocations.client_revoked_before(C) == 1_005  # newer than the watermark: kept
        assert revocations.records == 2  # e0 and C's mark
        assert revocations.revoke("f0", 10**9, iat=995, client="f" * 16, now=1_000) is False
        assert revocations.revoked_before == 1_000


class TestAKeyFetchFailureIsNotShownToTheCaller:
    CANARY = "canary-idp.internal"

    @pytest.mark.parametrize("log_format", ["json", "text"])
    async def test_the_401_has_fixed_text_and_the_log_has_the_detail(
        self, capsys: pytest.CaptureFixture[str], log_format: str
    ) -> None:
        from httpx import ASGITransport, AsyncClient

        from app.main import create_app

        app = create_app(
            build_settings(
                environment="production",
                log_format=log_format,
                database_url="postgresql+psycopg://adg:secret@db.internal:5432/adg",
                auth_mode="oidc",
                oidc_issuer=ISSUER,
                oidc_audience=AUDIENCE,
                oidc_jwks_url=f"https://{self.CANARY}/keys",
            )
        )

        canary = self.CANARY

        class Unreachable:
            def get_signing_key_from_jwt(self, token: str) -> Any:
                raise jwt.PyJWKClientError(
                    'Fail to fetch data from the url, err: "<urlopen error [Errno -2] Name or '
                    f'service not known>" https://{canary}/keys'
                )

        app.state.token_verifier._jwks = Unreachable()
        token = jwt.encode({"sub": "x"}, "k" * 32, algorithm="HS256", headers={"kid": "k1"})
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
            response = await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})

        assert response.status_code == 401
        assert response.headers["www-authenticate"].lower().startswith("bearer")
        assert self.CANARY not in response.text and "urlopen" not in response.text
        assert "could not be retrieved" in response.text
        logged = capsys.readouterr().out
        assert (
            "auth.jwks.key_not_retrieved" in logged
            and self.CANARY in logged
            and "urlopen" in logged
        )

    @pytest.mark.parametrize("log_format", ["json", "text"])
    async def test_a_hostile_kid_makes_one_short_log_line(
        self, capsys: pytest.CaptureFixture[str], log_format: str
    ) -> None:
        from httpx import ASGITransport, AsyncClient

        from app.main import create_app

        app = create_app(
            build_settings(
                environment="production",
                log_format=log_format,
                database_url="postgresql+psycopg://adg:secret@db.internal:5432/adg",
                auth_mode="oidc",
                oidc_issuer=ISSUER,
                oidc_audience=AUDIENCE,
                oidc_jwks_url=f"https://{self.CANARY}/keys",
            )
        )
        kid = "k\nFORGED auth.jwks.key_not_retrieved\x1b[31m" + "A" * 50_000

        class Unreachable:
            def get_signing_key_from_jwt(self, token: str) -> Any:
                raise jwt.PyJWKClientError(f'Unable to find a signing key that matches: "{kid}"')

        app.state.token_verifier._jwks = Unreachable()
        token = jwt.encode({"sub": "x"}, "k" * 32, algorithm="HS256", headers={"kid": "k1"})
        capsys.readouterr()
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
            response = await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})

        assert response.status_code == 401
        assert "could not be retrieved" in response.text and "FORGED" not in response.text
        lines = [
            line for line in capsys.readouterr().out.splitlines() if "key_not_retrieved" in line
        ]
        assert len(lines) == 1, lines
        assert "\x1b" not in lines[0] and "FORGED" in lines[0]
        assert all(ch.isprintable() for ch in lines[0])
        assert len(lines[0]) < 2_000

    @pytest.mark.parametrize("log_format", ["json", "text"])
    async def test_a_password_and_client_secret_in_the_key_address_stay_hidden(
        self, capsys: pytest.CaptureFixture[str], log_format: str
    ) -> None:
        from httpx import ASGITransport, AsyncClient

        from app.main import create_app

        address = (
            f"https://u:hunter2pw@{self.CANARY}/keys?client_secret=s3cretvalue&password=pw0rd99"
        )
        app = create_app(
            build_settings(
                environment="production",
                log_format=log_format,
                database_url="postgresql+psycopg://adg:secret@db.internal:5432/adg",
                auth_mode="oidc",
                oidc_issuer=ISSUER,
                oidc_audience=AUDIENCE,
                oidc_jwks_url=address,
            )
        )

        class Unreachable:
            def get_signing_key_from_jwt(self, token: str) -> Any:
                raise jwt.PyJWKClientError(f'Fail to fetch data from the url, err: "{address}"')

        app.state.token_verifier._jwks = Unreachable()
        token = jwt.encode({"sub": "x"}, "k" * 32, algorithm="HS256", headers={"kid": "k1"})
        capsys.readouterr()
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
            await client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})

        logged = capsys.readouterr().out
        assert "key_not_retrieved" in logged and self.CANARY in logged
        for secret in ("hunter2pw", "s3cretvalue", "pw0rd99"):
            assert secret not in logged
