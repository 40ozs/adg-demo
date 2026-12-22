"""ADG backend application package."""

__version__ = "0.1.0"
#: The HTTP API document's own version (OpenAPI ``info.version``; C4 ``openapi_version``),
#: semver per ebm-contracts versioning-policy §3: a minor for additive changes. 0.2.0 = the
#: B08 shared-contract routes and error envelope, additive over 0.1.0 (c4d6a67). 0.3.0 = B17:
#: x-ebm-query, the scan-run operation route, compare's operation member, remediation cursors.
OPENAPI_VERSION = "0.3.0"
