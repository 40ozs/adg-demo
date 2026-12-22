# B12: ADG demo personas and visitor sessions

Lane `ebm/B12-adg-sessions`, base `ebm/integration` 572378f. Scope: the ADG rows of the coordinator's B12 gap
analysis (`b12/gap-analysis.md` §3, `b12/plan.md` §3) under the accepted decisions STATUS §7 D-9: **E24**
(development sign-out with server-side revocation, declared as C2 `session.terminate`), **D-B12-1** (cookie name
`adg_session` kept), **D-B12-2** (same-origin check on the web tier's writes; release deployments refuse privileged
accounts), **D-B12-3** (no idle timeout is added).

This document is also the sessions definition the gap analysis asks for (T4, T5). `docs/deployment/cloudflare-demo.md`
§8 points here.

**B12 follow-up (lane `ebm/B12F-adg-live-read-only`, design `b12/followup/adg-live-read-only-design.md`, STATUS D-12).**
A deployment that carries a release record is **`LIVE_READ_ONLY`**: every persisting write is refused, a visitor
enters with one click and can start over, and revocations are partitioned per edge-proven client identity. The rows
below marked B12F describe it; T1, T7 and T8 move to MEETS (§5).

## 1. What a session is

| Property | Behaviour |
|---|---|
| Credential | Development sign-in (`ADG_AUTH_MODE=development`): an HS256 JWT issued by `POST /auth/dev/login` for an account in `ADG_DEV_AUTH_USERS`, with no password. The Next.js tier keeps it in the httpOnly cookie `adg_session` (`SameSite=Lax`, `Path=/`, `Secure` when `ADG_WEB_URL` is https) and sends it as a bearer token; the browser never sees it. OIDC mode: the tenant's access token, in the same cookie. |
| Absolute lifetime | `ADG_DEV_AUTH_TOKEN_LIFETIME_MINUTES`, default **480** (8 h), bounds 1 to 1440. The cookie's `Max-Age` is the token's remaining life, so the cookie never outlives the token. |
| Idle timeout | **None** (D-B12-3). A stateless token would need server state per request to measure idleness. A session ends at its absolute expiry, on sign-out, or when the visitor switches accounts. |
| Expiry | After expiry the next page shows **"Your session has expired"** with a Sign in button (`components/SignedOutNotice.tsx`). A token the API refuses for another reason (signed out elsewhere, signed by another process, issued before an upgrade) shows **"Sign in to continue"** with the API's reason, for example "This development session has ended; sign in again at /login." |
| API unreachable | Shown as **"ADG cannot reach its API"** (and "API unavailable" in the header), never as a sign-out: signing in again cannot fix an outage, so the visitor is not sent to the login page (`lib/auth/current.ts`). |
| Recovery | There is no refresh token. Recover by signing in again at `/login`. |
| Restart | Without `ADG_DEV_AUTH_SECRET`, each API process generates its own signing secret, so a restart ends every session. With a fixed secret (the hosted demo sets one), sessions survive a restart, and so do sign-outs: see §2. |
| Sign-out | The header's Sign out button calls the web tier's `POST /api/auth/logout`. For a development session that route calls the API's `POST /auth/dev/logout` with the token (best effort, 3 s deadline), then clears the cookie whatever the API answered. From then on the token is refused on every API route, including a copy of it held elsewhere. An OIDC token cannot be revoked by ADG: sign-out clears the cookie, and the token stays valid at the identity provider until it expires. |
| Switching accounts | Signing in as another account through `/api/auth/dev-login` revokes the token of the cookie it replaces, after the new sign-in succeeds. A failed sign-in keeps the current session. |
| Tabs and reload | Tabs share the one cookie. A sign-out or switch in one tab is seen by every other tab at its next server request (navigation or reload); panels a tab already fetched keep their data until then. Reload keeps the session. The two-tab browser check is the coordinator's K3s recipe (T11). |
| Entry (B12F) | On a release, `/auth/config` names `visitor_account` (the first `ADG_DEV_AUTH_USERS` account; startup refuses it unless it is viewer-level). The login page's first card, **Explore the demo**, posts it to `/api/auth/dev-login`: one click, never a GET. The other accounts follow as optional personas, all read-only on a release. Without a release record the login page is unchanged. |
| Visitor reset | **B12F, on a release: Start over** (header button): clears the tab's recently-viewed list, then signs in again as the visitor through `/api/auth/dev-login`, which revokes the replaced token after the new one is issued (a failed sign-in keeps the session). It is a sign-in, not a route: C13 `reset` stays `null`, as `LIVE_READ_ONLY` requires. A visitor owns no server state to reset, because a release refuses every persisting write (`app.demo_mode.policy.effective_policy`: 403 `demo_only` before authentication; sign-in, sign-out and the simulation preview stay). **Checkouts** keep the database-wide CLI reset (`python -m app.demo_mode reset`), never an HTTP route. |
| Cross-site requests | Every web-tier route handler that signs in, signs out or writes (`api/auth/dev-login`, `api/auth/logout`, `api/simulations` POST, `api/simulations/preview` POST, `api/simulations/[id]` DELETE, `api/simulations/[id]/evaluations` POST, `api/watches` POST, `api/watches/[id]` PATCH and DELETE) refuses with 403 a request whose `Origin` is not the configured `ADG_WEB_URL` origin, or whose `Sec-Fetch-Site` is neither `same-origin` nor `none` (`frontend/lib/auth/origin.ts`). A request with neither header is not a browser form and passes; the API still checks its token. Server Actions keep Next.js's own Origin check. Running the web tier at an address other than `ADG_WEB_URL` (for example `127.0.0.1` when `ADG_WEB_URL` is `localhost`) is refused by this check. |
| Who can sign in on a release | A deployment of an exported demo release (`ADG_DEMO_RELEASE_RECORD` set) refuses to start when `ADG_DEV_AUTH_USERS` offers an account holding `admin` or any role with `collectors:ingest`, naming the account, or (B12F) when its first account can do more than `viewer`. The default list includes `admin`, so a release must set the list explicitly. Checkout runs (no release record) keep the default list. **This refusal does not protect the hosted demo today:** the hosted demo carries no `ADG_DEMO_RELEASE_RECORD` (STATUS §7, B11-R M1), so the check never runs there. It applies only once the hosted deployment carries a release record (B21 / owner decision 8). Until then, keeping `admin` off the hosted demo is configuration only: its `ADG_DEV_AUTH_USERS=viewer,planner` setting and the smoke check. |

## 2. Revocation (E24)

- `issue_development_token` adds a random `jti` (`secrets.token_urlsafe(16)`). `DevelopmentTokenVerifier` requires
  `jti` and `iat`, and refuses a revoked `jti`.
- `POST /auth/dev/logout` (development auth only, registered beside `/auth/dev/login`; absent from an OIDC
  deployment and its OpenAPI document) needs the bearer token, revokes its `jti` and answers
  `200 {"signed_out": true}`. A second call with the same token is 401: the token is dead.
- C2 `session.terminate` is `{POST, /auth/dev/logout, 200}` in development auth and `null` in OIDC mode.
- **Mechanism: a per-token `jti` denylist, held in memory and written through to PostgreSQL.**
  - In memory (`app.auth.tokens.TokenRevocations`), so verification costs no database round trip. ADG's
    authorization tests require that a request about to be refused never opens a session.
  - Written through to `development_token_revocations` (migration `0020`; one row per revoked `jti` with its
    `expires_at`). Startup loads the unexpired rows, so a signed-out token stays refused across a restart.
    Restarts are routine on the hosted demo: Render's free tier sleeps after 15 minutes idle, well inside the
    8-hour token life. Expired rows are deleted at startup and on every sign-out; past its `exp` a token is
    refused anyway.
  - Fail closed: if startup cannot read the table (database down, table missing), every development token issued
    before that moment is refused ("sign in again"). Tokens issued afterwards are tracked in memory as usual.
  - Startup dependency: in development auth the API now reads this table before it serves. With an unreachable
    database, startup waits for the connect timeout (`ADG_DATABASE_CONNECT_TIMEOUT_SECONDS`, 5 s by default, per address
    tried: about 10 s for `localhost`, which resolves to two) and then fails closed, so on such a cold start `/health/live` answers that much later.
  - Expiry cutoff: an entry, in memory or in the table, is dropped only once the verifier would refuse its token by
    `exp` alone, that is after `exp` plus the verifier's 60 s leeway. A restart therefore never re-accepts a revoked
    token inside the leeway window (B12-R m2; before R1 the table cutoff was `exp`).
  - Rejected: a per-user token epoch. Every visitor who picks `planner` is the same principal `dev:planner`, so one
    visitor's sign-out would end every other visitor's session.
  - Rejected: an in-process set alone, as the plan first proposed. It forgets every revocation at each restart.
  - Limit (stated in code as a `shortcut:`): one API process holds the in-memory set. A deployment running several
    API processes would see another process's revocations only after its own restart. Every ADG deployment runs
    one process (`python -m app`).
- **Bound (B12-R M1).** Sign-in is passwordless, so anyone can loop sign-in and sign-out. The set is bounded:
  - A sign-out inserts one entry in place (O(1)). Expired entries are swept at most once a minute: one pass over the
    set, swapped in whole.
  - Hard cap `REVOCATION_CAP` = **10 000** entries (`app/auth/tokens.py`). A sign-out that would pass it switches to a
    **revoke-all watermark**: `revoked_before` is set to that second, and every development token whose `iat` is at
    or before it is refused with the same 401 and message as a revoked token ("This development session has ended;
    sign in again at /login."). The per-token set is then cleared, keeping only the sign-out that crossed the cap
    (in case the clock stepped back past its `iat`), and the table rows revoked in or before the watermark's second are
    deleted. **Every visitor signs in again**, which is acceptable for a synthetic demo. `iat` has whole-second resolution, so a token issued in the
    watermark's own second is refused too.
  - Clock steps (RETRO-ADG-2f817c3-1): only the sign-out that crosses the cap is protected against the system clock
    stepping back. Every other entry is dropped on the assumption that its token's `iat` is at or before the
    watermark, and the row delete uses `revoked_at` as the stand-in for `iat`; both hold only while the clock never
    steps back. If it does, a token issued before the step (`iat` later than the watermark) and signed out after it
    is dropped from the set, is not refused by the watermark, and loses its row. That sign-out is lost: the token is
    accepted again until it expires, in this process and after a restart. Reproduction:
    `b20/reviews/retro-scripts/clockstep.py` in the coordinator repository. This is the single-clock assumption of
    B12-R N4; ADG does not claim clock-step safety beyond the crossing sign-out.
  - The watermark survives a restart: in the same transaction as that delete it writes one reserved row,
    `jti = '*revoked-before*'`
    (a real `jti` is URL-safe base64 and never contains `*`), whose `revoked_at` is the watermark and whose
    `expires_at` is the watermark plus the longest token lifetime (1440 min) plus the leeway. Startup loads it with
    the other rows. If another instance already wrote a later watermark, the later one is kept (`GREATEST`). Rows
    whose `revoked_at` is after the watermark's second, for example from an overlapping instance, are not deleted.
    On one clock that never steps back such a row's token is not covered by the watermark; see the clock-step limit
    above for when that proxy fails. No new migration.
  - The verifier checks the per-token set before it reads the watermark. `revoke` sets the watermark before it
    clears the set, so a request racing the sign-out that crosses the cap is still refused (B12-R-C N-1).
  - What follows: at most 10 000 entries in memory (about 1.4 MB; the review measured 13.7 MB at 100 000) and at
    most about 10 000 rows plus the reserved row in the table. A sweep costs one pass over at most 10 000 entries, at
    most once a minute.
  - What remains: a script can still force a watermark every 10 000 sign-outs (about every 100 s at 100 pairs a
    second), signing every visitor out each time. That is a nuisance, not exhaustion. A per-IP limit at Cloudflare
    is the hosting fix (owner decision OD-B12-2).
- **Partitions per client identity (B12F, remedy (a′), STATUS D-12).** The site-wide watermark above stays as the
  last resort; before it, revocations are partitioned by client identity.
  - Identity: only when `ADG_CLIENT_IP_TRUST=true` **and** the request carries `X-ADG-Edge-Secret` equal to
    `ADG_CLIENT_IP_EDGE_SECRET` (`hmac.compare_digest`) is `X-ADG-Client-IP` read (`app/auth/client_identity.py`).
    Startup refuses trust without a secret of at least 32 characters; the secret has no default. The hosted Worker
    writes both headers from its own `CF-Connecting-IP` and its own secret, after dropping any visitor-sent copy
    (`frontend/cloudflare/routing.ts`). The address is validated, IPv4-mapped IPv6 counts as IPv4, IPv6 is reduced to
    its /56, and the token gains `ck` = the first 64 bits of HMAC-SHA256(dev signing secret, network). The address,
    the header value and the secret are never stored or logged.
  - **Unidentified clients are never pooled.** Trust off, edge secret missing or wrong, address missing or invalid:
    the token carries no `ck` and takes exactly the path above (cap 10 000, then the site-wide watermark). Pooling
    them under one partition would let 16 sign-outs end every unidentified session.
  - `X-Forwarded-For` and `request.client` are never read: uvicorn rewrites `request.client` from `X-Forwarded-For`
    sent by loopback, which is the origin gate relaying whatever the visitor sent. Nothing in the API reads either;
    the request log carries no client address.
  - Per identity at most `REVOCATION_CLIENT_CAP` = **16** per-token entries. The 17th sign-out collapses them into an
    identity watermark: the newest revoked `iat`, not "now", so a switch's new token survives it. It refuses only
    that identity's older tokens. At the global cap (10 000 records, entries plus identity watermarks) the identity
    holding the most entries (at least two) collapses; the site-wide watermark fires only when none holds two.
  - Rows share `development_token_revocations` (no migration): `<ck>:<jti>` and `<ck>:*revoked-before*`. A collapse
    deletes exactly the rows it collapsed and upserts the identity sentinel with `GREATEST`; rows another instance
    wrote for the identity stay. A reloaded entry's `iat` is bounded by its `revoked_at` only while the clock never
    steps back: after a step back, a reloaded entry whose token was issued before the step can be dropped by a later
    identity collapse that its watermark does not cover, the same limit as the site-wide path above (B20 review
    B20-adg-2 N1).
  - **Bound** (C = 10 000, P = 16, H honest live records): one identity can end only sessions issued to itself until
    about ⌈(C − H)/(P + 1)⌉ ≈ 560 identities (H ≤ 500) hold live records within one token lifetime; beyond that each
    eviction ends exactly one identity's sessions; a site-wide sign-out needs at least C/2 = 5 000 identities.
    Visitors sharing an address (NAT, CGNAT, one IPv6 /56) share fate.
  - Kept as accepted: a switch whose sign-out crosses the **site-wide** cap refuses the new token at once (that
    watermark is "now"). It needs the 10 000-record cap and no identity holding two entries.
- **Gaps (B12-R m2).**
  - A failed database write leaves the revocation in memory only. The token stays refused by the running process, but
    after the next restart it is accepted again until it expires. The route logs `auth.revocations.write_failed` at
    ERROR with the `jti` (never the token) and says so, then answers 500 as before; the web tier still clears the
    cookie (best effort), so the visitor sees "signed out".
  - The leeway window, fixed in R1 (the expiry cutoff above).
  - Overlapping instances: while a Render deploy runs the old and new instances side by side, a sign-out handled by
    the old instance after the new one loaded its set is unknown to the new instance until its next restart. This is
    the one-process `shortcut:` above, showing during a deploy.
- The demo reset (`python -m app.demo_mode reset`) truncates every ADG table except the marker, this one included.
  A token revoked before a reset is still refused by the running API, but would be accepted again after the next
  restart, until it expires. The reset is an operator's action, and the public accounts need no password anyway.

## 3. Changes on the wire (additive)

- New route `POST /auth/dev/logout` (development only), schema `DevelopmentLogoutResponse`; `docs/contracts/v1/openapi.json`
  regenerated (development superset). No existing path, method, status or field changed.
- C2 capabilities document: `session.terminate` declared (was `null`); a new capability entry
  `development-sign-out` (treatment `available`, persistence `none`) because every unsafe route is in exactly one
  capability. `persistence: none` departs from the frozen C2 ADG mapping (supported maps to `shared_demo_store`):
  the revocation row is session-security state, not data a visitor can see. The coordinator records the exception
  beside E24.
- **Development tokens issued by an earlier build are refused** (no `jti`): after the upgrade, visitors sign in
  again. OIDC tokens are unaffected.
- Web tier: the nine write handlers above can answer 403 to a cross-site request; nothing else changes. Cookie name and
  flags unchanged (D-B12-1).

## 4. Deploying

- Migration `0020_dev_token_revocations` adds one empty table and an index. Nothing else is touched.
  The previous build never reads the table, so it keeps serving on the migrated schema. It reports not ready, as any
  build does while the schema is ahead of it. `EXPECTED_SCHEMA_REVISION` is `0020_dev_token_revocations`.
- A release deployment must set `ADG_DEV_AUTH_USERS` to its public accounts (see §1). The hosted demo is not a
  release deployment (no `ADG_DEMO_RELEASE_RECORD`), so the startup refusal does not apply to it: it offers only
  `viewer` and `planner` by configuration, and nothing refuses `admin` if an operator adds it.
- Redeploying the hosted demo with this lane is owner decision OD-B12-2. Until then the hosted demo keeps today's
  behaviour.

## 5. Disposition of the ADG rows (`b12/gap-analysis.md` §3)

| # | Task | Before | Now | Change and evidence |
|---|---|---|---|---|
| T1 | Anonymous visitor and public accounts | GAP (owner) | **MEETS** (B12F, OD-8) | A release is `LIVE_READ_ONLY` (C1/C2); one-click **Explore the demo** as the viewer-level visitor account; `planner` optional and read-only. Tests: `tests/auth/test_auth_settings.py` (visitor above viewer refused), `tests/api/test_authorization.py::TestTheAuthConfigEndpoint`, `tests/contracts/test_ebm_contracts.py::TestLiveReadOnly`/`TestPersonas`, `frontend/tests/visitor-entry.test.tsx` |
| T2 | Persona sign-in | MEETS | MEETS | Unchanged |
| T3 | Server-side authorization | MEETS | MEETS | Unchanged. `POST /auth/dev/logout` is in the capability audit as authenticated-only (`tests/api/test_authorization.py` `ROUTE_CAPABILITIES`) |
| T4 | Expiry definition | GAP (doc) | **CLOSED** | §1 of this document; pointer from `docs/deployment/cloudflare-demo.md` §8 |
| T5 | Recovery | GAP (doc) | **CLOSED** | §1 of this document |
| T6 | Server-side terminate | GAP (code) | **CLOSED** (E24), pending `pg-qual-adg` and the B11 probe (`c13.terminated_refused`) | §2. Tests: `tests/api/test_authorization.py::TestTheDevelopmentLogoutRoute` (401 on `/auth/me`, a data route and ingestion after logout; logout twice 401; another session of the same account unaffected; needs a token; absent in OIDC mode; token without `jti` refused); `tests/auth/test_tokens.py` (jti per token, revoked refused, fail-closed startup, prune, the prune interval, the cap's watermark refusing older tokens and accepting later ones); `tests/auth/test_revocations.py` (the leeway cutoff on both deletes, the watermark row round-tripping through the startup load, a failed write logged as memory-only); `tests/contracts/test_ebm_contracts.py::TestCapabilities` (terminate declared and exercised, null in OIDC); `frontend/tests/session-routes.test.ts` (logout calls the API and clears the cookie even when the API fails; switching revokes the replaced token); smoke DB `tests/db/test_development_sessions.py` (row written; a restarted app refuses the token; expired rows removed; the watermark survives a restart; `alembic check`). The B11 probe's ADG profile change is the coordinator's |
| T7 | Visitor reset | GAP (owner) | **MEETS** (B12F) | **Start over** = one sign-in that revokes the old token and clears client state; C13 `reset` stays `null`. Tests: `frontend/tests/visitor-entry.test.tsx` |
| T8 | Cross-visitor isolation | GAP (owner) | **MEETS** (B12F), pending K3s | No visitor write path: `tests/demo_mode/test_boundary.py::TestLiveReadOnly` (every persisting route × anonymous/viewer/planner: 403 `demo_only`, no database session opened); smoke `tests/db/test_live_read_only.py` (two visitors, whole-database digest unchanged); revocation partitions (§2). The two-context browser rows are the coordinator's |
| T9 | Identity from the verified token only | MEETS | MEETS | The previous token surviving a switch was T6 and is now closed |
| T10 | CSRF / cross-site | GAP (code) | **CLOSED** (D-B12-2) | §1 "Cross-site requests". Tests: `frontend/tests/session-routes.test.ts` (each of the nine handlers answers 403 to a cross-site `Origin` and to `Sec-Fetch-Site: cross-site`, and passes a same-origin request; `isSameOrigin` unit cases) |
| T11 | Two tabs, reload | GAP (test) | **OPEN**: coordinator K3s browser recipe | Behaviour documented in §1; ADG CI has no browser runner, and the coordinator owns the two-page check |
| T12 | No privileged account on a release | GAP (code) | **CLOSED** (D-B12-2) | `Settings._validate_runtime_mode`. Tests: `tests/auth/test_auth_settings.py::TestAReleaseDeploymentOffersNoPrivilegedAccount` (default list and explicit `admin` refused, a role with `collectors:ingest` refused, `viewer,planner` accepted, a checkout demo keeps the default list). The release fixture in `tests/contracts/test_ebm_contracts.py` now uses the hosted account list. **Caveat:** the refusal applies only to a deployment with a release record; the hosted demo has none today, so there `admin` exclusion is still configuration and the smoke check (§1, §4) |
| T13 | Disclosure | MEETS | MEETS | Unchanged |
| T14 | No HTTP reset | MEETS | MEETS | Unchanged. Sign-out writes only its revocation row and reaches no reset entry point (`test_no_route_reaches_a_reset_entry_point` covers the new route) |

## 6. Verified here, and not

- Local, hermetic, at R1 (Windows, lane venv, no cache): `ruff check .` and `ruff format --check .` clean;
  `mypy app tests` clean (433 files); `pytest -m "not smoke"` over `tests/auth tests/api/test_authorization.py
  tests/test_health_api.py tests/contracts tests/test_schema_revision.py`: 1051 passed, 1 skipped, 2 xfailed; over
  `tests/demo_mode tests/demo`: 284 passed; whole suite: 6330 passed, 10 skipped, 2 xfailed. The frontend is
  unchanged by R1; the review ran `vitest run tests/session-routes.test.ts` (36 passed).
- Not run here (no PostgreSQL on the workstation): the smoke DB tests, including `alembic check`, the restart
  test and the watermark restart test. The coordinator runs them on K3s (`gha`, `pg-qual-adg`).
- Not run: any browser, the hosted deployment, the B11 probe.
- B12F counts are in the lane report; its smoke tests (`tests/db/test_live_read_only.py`, the two identity tests in
  `tests/db/test_development_sessions.py`) also run only on K3s.
