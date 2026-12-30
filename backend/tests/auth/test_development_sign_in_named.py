"""Development sign-in is served only where ``ADG_ENVIRONMENT=development`` is named.

``ADG_AUTH_MODE`` defaults to development, so a production-mode API started without either
setting must refuse rather than serve a front door that checks nothing. The refusal is made
where an API is created (``create_app``), so commands that serve nothing are unaffected.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from uvicorn.importer import import_from_string

from app import main as main_module
from app.config import Settings, build_settings
from app.main import create_app

BACKEND = Path(__file__).resolve().parents[2]
DEMO = {
    "ADG_RUNTIME_MODE": "demo",
    "ADG_DEMO_DATASET": "genesee-press-v1",
    "ADG_ENVIRONMENT": "development",
    "ADG_AUTH_MODE": "development",
    "ADG_DEV_AUTH_SECRET": "demo-only-secret",
    "ADG_DATABASE_URL": "postgresql+psycopg://adg:pw@localhost:5432/adg_demo",
}
#: Settings that cannot be constructed at all, or that refuse in create_app: everything but
#: "development". (The first column is the ADG_ENVIRONMENT value; None means unset.)
REFUSED = [
    (None, "ADG_ENVIRONMENT is not set"),
    ("test", "ADG_ENVIRONMENT is 'test'"),
    ("", "ADG_ENVIRONMENT is set but blank"),
    ("   ", "ADG_ENVIRONMENT is set but blank"),
    ("staging", "environment"),
    ("production", "ADG_ENVIRONMENT=production"),
]


def _env(monkeypatch: pytest.MonkeyPatch, values: dict[str, str | None]) -> None:
    for name, value in values.items():
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)


@pytest.fixture
def served(monkeypatch: pytest.MonkeyPatch) -> None:
    """``app.main:app`` as uvicorn finds it: built when asked for, from the process environment
    (never a local .env), with nothing cached from another test."""
    monkeypatch.setattr(main_module, "_app", None)
    monkeypatch.setattr(main_module, "get_settings", build_settings)


@pytest.mark.parametrize(("value", "message"), REFUSED)
def test_every_value_but_development_refuses_to_start(
    monkeypatch: pytest.MonkeyPatch, served: None, value: str | None, message: str
) -> None:
    _env(monkeypatch, {"ADG_ENVIRONMENT": value, "ADG_LOG_FORMAT": "text"})

    with pytest.raises(ValueError, match=message):
        create_app(build_settings())
    with pytest.raises(ValueError, match=message):
        import_from_string("app.main:app")


def test_development_named_explicitly_starts(monkeypatch: pytest.MonkeyPatch, served: None) -> None:
    _env(monkeypatch, {"ADG_ENVIRONMENT": "development", "ADG_LOG_FORMAT": "text"})

    assert create_app(build_settings()).state.settings.environment == "development"
    assert import_from_string("app.main:app") is main_module.app


def test_the_refusal_says_what_to_set(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ADG_ENVIRONMENT", raising=False)

    with pytest.raises(ValueError) as caught:
        create_app(build_settings(log_format="text"))

    assert "ADG_ENVIRONMENT=development" in str(caught.value)
    assert "ADG_AUTH_MODE=oidc" in str(caught.value)


def test_the_hosted_demo_settings_start(monkeypatch: pytest.MonkeyPatch, served: None) -> None:
    _env(monkeypatch, {**DEMO, "ADG_LOG_FORMAT": "text"})

    assert create_app(build_settings()).state.settings.is_demo
    assert import_from_string("app.main:app") is main_module.app


def test_a_demo_command_that_names_no_environment_still_runs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """cloudflare-staging.yml runs the demo CLI and alembic with no ADG_ENVIRONMENT."""
    _env(monkeypatch, {**DEMO, "ADG_ENVIRONMENT": None, "ADG_LOG_FORMAT": "text"})

    assert build_settings().is_demo
    assert create_app(build_settings()).state.settings.is_demo


def test_commands_that_serve_nothing_need_no_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ADG_ENVIRONMENT", raising=False)

    assert "environment" not in Settings(_env_file=None).model_fields_set  # type: ignore[call-arg]


def test_a_production_oidc_deployment_is_unaffected() -> None:
    settings = build_settings(
        environment="production",
        log_format="text",
        auth_mode="oidc",
        database_url="postgresql+psycopg://adg:secret@db.internal:5432/adg",
        oidc_issuer="https://login.example.test/v2.0",
        oidc_audience="api://adg",
        oidc_jwks_url="https://login.example.test/keys",
    )

    assert create_app(settings).state.settings.environment == "production"


def test_importing_the_application_module_builds_nothing() -> None:
    program = "import app.main\nprint(app.main._app)\n"
    env = {k: v for k, v in os.environ.items() if not k.startswith("ADG_")}
    env["PYTHONPATH"] = str(BACKEND)
    completed = subprocess.run(
        [sys.executable, "-c", program],
        cwd=BACKEND,
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )

    assert completed.returncode == 0, completed.stderr[-2000:]
    assert completed.stdout.strip() == "None"


def test_asking_for_a_name_the_module_does_not_have_is_an_attribute_error() -> None:
    with pytest.raises(AttributeError):
        main_module.nothing_here  # noqa: B018


def test_an_attribute_error_inside_create_app_is_not_read_as_a_missing_app(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """uvicorn turns an AttributeError from getattr into 'Attribute "app" not found'."""

    def broken() -> None:
        raise AttributeError("'Settings' object has no attribute 'nothing'")

    monkeypatch.setattr(main_module, "_app", None)
    monkeypatch.setattr(main_module, "create_app", broken)

    with pytest.raises(RuntimeError, match=r"could not be created.*nothing") as caught:
        import_from_string("app.main:app")

    assert isinstance(caught.value.__cause__, AttributeError)
