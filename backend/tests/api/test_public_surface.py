"""What a production deployment answers without a token, and that none says where the database is.

The interactive docs and the schema document list every address the API has, so a production
deployment does not serve them; a demo (public, synthetic) still does.
"""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import PUBLIC_PATHS
from app.config import Settings, build_settings
from app.db import ConnectivityResult
from app.main import create_app
from tests.conftest import StubDatabase

PASSWORD = "canary-p4ssw0rd"
HOST = "db.canary.internal"
DOCS = ("/docs", "/docs/oauth2-redirect", "/redoc", "/openapi.json")
#: Anything that would tell a stranger where the database is or why it failed.
LEAKS = (
    PASSWORD,
    HOST,
    ":5432",
    "psycopg",
    "postgresql+",
    "OperationalError",
    "connection refused",
)
DEMO_DB = "postgresql+psycopg://adg:pw@localhost:5432/adg_demo"


def production() -> Settings:
    return build_settings(
        environment="production",
        log_format="text",
        auth_mode="oidc",
        database_url=f"postgresql+psycopg://adg:{PASSWORD}@{HOST}:5432/adg",
        oidc_issuer="https://login.example.test/v2.0",
        oidc_audience="api://adg",
        oidc_jwks_url="https://login.example.test/keys",
    )


def demo() -> Settings:
    return build_settings(
        environment="development",
        log_format="text",
        runtime_mode="demo",
        database_url=DEMO_DB,
    )


async def client_for(settings: Settings) -> AsyncIterator[AsyncClient]:
    app = create_app(settings)
    # Down, with the sort of text a driver gives: it must reach neither body.
    app.state.database = StubDatabase(
        ConnectivityResult(
            ok=False,
            latency_ms=3.0,
            error=f"OperationalError: connection refused postgresql+psycopg://adg:{PASSWORD}@{HOST}:5432/adg",
        )
    )
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        yield c


@pytest.fixture
async def production_client() -> AsyncIterator[AsyncClient]:
    async for client in client_for(production()):
        yield client


@pytest.fixture
async def demo_client() -> AsyncIterator[AsyncClient]:
    async for client in client_for(demo()):
        yield client


@pytest.mark.parametrize("path", DOCS)
async def test_a_production_deployment_serves_no_interactive_docs(
    production_client: AsyncClient, path: str
) -> None:
    response = await production_client.get(path)

    assert response.status_code == 404
    assert response.json()["error"]["code"] == "not_found"  # the usual envelope, not a page


async def test_the_schema_document_is_still_built_for_the_tools() -> None:
    document = create_app(production()).openapi()

    assert "/health/ready" in document["paths"]


@pytest.mark.parametrize("path", ["/docs", "/redoc", "/openapi.json"])
async def test_a_demo_still_serves_them(demo_client: AsyncClient, path: str) -> None:
    assert (await demo_client.get(path)).status_code == 200


async def test_every_address_that_answers_without_a_token_says_nothing_about_the_database(
    production_client: AsyncClient,
) -> None:
    app = production_client._transport.app  # type: ignore[attr-defined]
    # The schema document lists the routes; the docs addresses are not routes of it.
    templates = sorted({*DOCS, *(p for p in app.openapi()["paths"] if "{" not in p)})
    answering: dict[str, str] = {}
    for path in templates:
        response = await production_client.get(path)
        if response.status_code not in (401, 403, 404, 405):
            answering[path] = response.text

    # The documented public routes, and nothing else (no docs, no schema document).
    assert set(answering) == (set(PUBLIC_PATHS) - {"/auth/dev/login"})
    for path, body in answering.items():
        for leak in LEAKS:
            assert leak not in body, (path, leak)
