"""Who a development sign-in comes from, as far as revocation partitions need (B12F, D-12).

A sign-in is identified only when this deployment trusts a client address
(``ADG_CLIENT_IP_TRUST``) **and** the request proves it passed the hosting edge: it carries
``X-ADG-Edge-Secret`` equal to ``ADG_CLIENT_IP_EDGE_SECRET``, compared in constant time. Only then
is ``X-ADG-Client-IP`` read. A visitor's own ``X-ADG-Client-IP`` or ``X-Forwarded-For`` never
counts, and neither does ``request.client``: uvicorn rewrites it from ``X-Forwarded-For`` sent
by loopback, which is the origin gate relaying whatever the visitor sent.

The identity is an IPv4 address or an IPv6 /56 (one household's delegation), reduced to ``ck``:
64 bits of an HMAC under the development signing secret. Neither the address, the header value
nor the secret is stored or logged; ``ck`` cannot be turned back into the address.

Anything short of a trusted, valid address yields None, and the token carries no partition
claim: the client is never pooled with other unidentified clients (D-12 condition 1).
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import logging
from collections.abc import Mapping

from app.config import Settings

__all__ = ["CLIENT_IP_HEADER", "EDGE_SECRET_HEADER", "client_key"]

logger = logging.getLogger("adg.auth")

CLIENT_IP_HEADER = "x-adg-client-ip"
EDGE_SECRET_HEADER = "x-adg-edge-secret"
_IPV6_PREFIX = 56


def client_key(headers: Mapping[str, str], settings: Settings) -> str | None:
    """The ``ck`` claim for a sign-in with these headers, or None when it is unidentified."""
    if not settings.client_ip_trust:
        return None
    presented = headers.get(EDGE_SECRET_HEADER)
    expected = settings.client_ip_edge_secret.strip()
    if (
        presented is None
        or not expected
        or not hmac.compare_digest(presented.encode(), expected.encode())
    ):
        logger.info("auth.client_identity.unidentified", extra={"reason": "edge_unproven"})
        return None
    try:
        address = ipaddress.ip_address(headers.get(CLIENT_IP_HEADER, "").strip())
    except ValueError:
        logger.info("auth.client_identity.unidentified", extra={"reason": "invalid_address"})
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    if isinstance(address, ipaddress.IPv6Address):
        # The integer form drops any zone id, so fe80::1%eth0 and fe80::1 are one network.
        network = ipaddress.IPv6Network((int(address), _IPV6_PREFIX), strict=False).compressed
    else:
        network = f"{address}/32"
    digest = hmac.new(
        settings.resolved_dev_auth_secret.encode(),
        b"adg-client-key/1:" + network.encode(),
        hashlib.sha256,
    )
    return digest.hexdigest()[:16]
