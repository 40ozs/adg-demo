"""Shared-contract adapters (ebm-contracts 1.2.0) over state ADG already holds.

Additive and read-only (architecture.md §3 adapter rule): no existing route, field or code
changes, nothing here writes, and each route uses the authorization of the data it reshapes.

* ``GET /api/v1/demo/info`` -- C1 runtime metadata + C3 dataset provenance + C4 version, in
  every mode, public like ``/runtime`` (OQ-B01-9).
* ``GET /api/v1/demo/capabilities`` -- C2, in every mode; ``collectors:read``, the capability
  ``GET /api/v1/demo`` already requires for the mutation policy (m8).
* ``GET /api/v1/demo/personas`` -- C16, demo mode only, public like ``/auth/config``.
* ``GET /api/v1/demo/scenarios[/{scenario_id}]`` -- C14, demo mode only, ``collectors:read``
  like ``GET /api/v1/demo``; the dataset's guided walkthroughs (1.1.0 ``guide``, B14) follow
  its scenarios.

**A demo release is LIVE_READ_ONLY** (B12F, OD-8, which resolved OQ-B01-1): a deployment of an
exported release (``ADG_DEMO_RELEASE_RECORD``) refuses every persisting write
(:func:`app.demo_mode.policy.effective_policy`), so ``mode: demo`` always declares it. ADG's
demo profile run from a checkout is ``development`` (C1) and keeps its writes.
"""

from __future__ import annotations

import logging
import re
from typing import Any, Final

from fastapi import APIRouter, Depends, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app import OPENAPI_VERSION, __version__, build_info
from app.api.ebm_views import dataset_ref, entity_ref
from app.api.errors import error_response
from app.api.runtime import demo_notice
from app.auth.dependencies import requires
from app.auth.roles import Capability, capabilities_for
from app.config import Settings
from app.contracts import ebm as contracts
from app.demo.estate import EPOCH as _ESTATE_INSTANT
from app.demo.genesee_press import vendor
from app.demo_mode import reference as estate_reference
from app.demo_mode.datasets import (
    CANONICAL_DATASET,
    REFERENCE_DATASET,
    DemoComparison,
    DemoGuide,
    DemoInvestigation,
    DemoScenario,
    ScenarioSubject,
    cached_dataset,
    dataset_comparisons,
    dataset_guides,
    dataset_investigations,
    dataset_scenarios,
)
from app.demo_mode.policy import Treatment, effective_policy
from app.demo_mode.release import load_release

__all__ = [
    "EVERY_MODE_PATHS",
    "c15_dataset",
    "capabilities_document",
    "info_document",
    "persona_list",
    "router",
    "scenario_documents",
    "scenarios_router",
]

logger = logging.getLogger("adg.api")

router = APIRouter(prefix="/api/v1/demo", tags=["demo"])
#: The two shared-contract paths served in every mode (C1, C2), so a client asks every
#: deployment the same question. Every other /api/v1/demo path exists only on a demo.
EVERY_MODE_PATHS: Final = frozenset({"/api/v1/demo/info", "/api/v1/demo/capabilities"})
#: Demo-mode-only routes; included by app.api.build_api_router beside app.api.demo.
scenarios_router = APIRouter(prefix="/api/v1/demo", tags=["demo"])

_VISITOR_DESCRIPTION: Final = (
    "The default visitor: a real viewer-level account that 'Explore the demo' signs you in as. "
    "This public demo is read-only."
)
_PERSONA_DESCRIPTION: Final = (
    "A demo account: signing in as it creates a real session with the roles listed. "
    "This public demo is read-only."
)
PERSONA_NOTICE: Final = (
    "Each demo account signs in with its own roles. Every request is authorized from that "
    "account's own session and roles; naming a persona grants nothing."
)


async def refuse_query(request: Request) -> None:
    """C8: a new route refuses query parameter names it does not accept, and these accept
    none. Declared after the capability check, so an anonymous caller still gets 401."""
    if request.query_params:
        raise RequestValidationError(
            [
                {"type": "extra_forbidden", "loc": ("query", name), "msg": "Unknown parameter"}
                for name in request.query_params
            ]
        )


def _response(name: str) -> dict[int | str, dict[str, Any]]:
    return {
        200: {"content": {"application/json": {"schema": {"$ref": f"#/components/schemas/{name}"}}}}
    }


# --- C1 / C3 / C4 ----------------------------------------------------------------------------


#: The reference estate's fixed instant, as app.demo.estate defines it.
_ESTATE_EPOCH: Final = _ESTATE_INSTANT.isoformat()


def _reference_provenance(settings: Settings) -> dict[str, Any] | None:
    """C3 for the reference estate, from ADG's own source records (D-08).

    The estate is not a synthetic-enterprise projection - it is constructed here - so none of
    this comes from the vendored lock. Every field is a genuine record of this build:

    * ``repository`` and the two versions: :mod:`app.demo_mode.reference`, which establishes
      the estate's FIRST version as a new baseline and says so. No version is back-dated.
    * ``commit``: the build's own commit, the same one C4 reports as ``source_revision``.
    * ``contract_version``: the vendored ``EBM_CONTRACTS.lock``, unchanged.
    * ``snapshots[0].manifest_sha256``: a digest over the estate the build actually produces.
    * ``clock``: the estate's own fixed instant, which is also its ``snapshot_date``.

    Returns None when the build commit is not known, which is every working-tree checkout:
    C4 forbids deriving a revision from a tree, ``git`` or the environment at runtime, and the
    contract's ``commit`` admits no null. A deployment built as an image has it; a developer
    running from a checkout does not, and for that case the document still carries a null
    dataset rather than a commit nobody can vouch for.
    """
    commit = build_info.source_revision()
    if commit is None:
        return None
    return {
        "repository": estate_reference.REPOSITORY,
        "commit": commit,
        "contract_version": contracts.lock()["version"],
        "dataset": f"{REFERENCE_DATASET}@{estate_reference.VERSION}",
        "projection": f"adg@{estate_reference.PROJECTION_VERSION}",
        "snapshots": [
            {
                "name": estate_reference.snapshot_name(),
                "manifest_sha256": estate_reference.manifest_sha256(),
            }
        ],
        # The estate is constructed at one instant and defines no later scan, so its anchor
        # and its as-of are the same instant.
        "clock": {"anchor": _ESTATE_EPOCH, "as_of": _ESTATE_EPOCH},
        "app_dataset_key": settings.resolved_demo_dataset,
    }


def _dataset_provenance(settings: Settings) -> dict[str, Any] | None:
    """C3 from the committed lock and the vendored manifest, or - for the reference estate -
    from ADG's own source records. Production has no provenance (null)."""
    if not settings.is_demo:
        return None
    if settings.resolved_demo_dataset == REFERENCE_DATASET:
        return _reference_provenance(settings)
    if settings.resolved_demo_dataset != CANONICAL_DATASET:
        return None
    pinned = vendor.lock()
    manifest = vendor.manifest()
    return {
        "repository": pinned["repository"],
        "commit": pinned["commit"],
        "contract_version": pinned["contract_version"],
        "dataset": pinned["dataset"],
        "projection": pinned["projection"],
        "snapshots": [{"name": pinned["snapshot"], "manifest_sha256": pinned["manifest_sha256"]}],
        "clock": {"anchor": manifest["clock"]["anchor"], "as_of": manifest["clock"]["as_of"]},
        "app_dataset_key": settings.resolved_demo_dataset,
    }


def info_document(settings: Settings) -> dict[str, Any]:
    """The ``ebm.runtime-info/1`` document for this deployment."""
    synthetic = settings.is_demo
    record = settings.demo_release_record.strip()
    release = load_release(record) if synthetic and record else None
    # From the build only, never copied from the release record: startup refuses a release
    # deployment whose build is not the commit the record names (require_release_build).
    source = build_info.source_revision()
    if release is not None:
        mode = "demo"
    elif synthetic:
        mode = "test" if settings.environment == "test" else "development"
    else:
        mode = settings.environment
    metadata = cached_dataset(settings.resolved_demo_dataset).metadata if synthetic else None
    return {
        "contract": "ebm.runtime-info/1",
        "application": {
            "id": "adg",
            "name": settings.app_name,
            "version": __version__,
            "source_revision": source,
            "api_versions": ["v1"],
            "openapi_version": OPENAPI_VERSION,
            "release": None
            if release is None
            else {
                "release_id": release.release_id,
                "exporter": "synthetic-enterprise",
                "exporter_tool_sha256": release.exporter_tool_sha256,
                "canonical_source_revision": release.canonical_source_revision,
                "demo_repo_revision": build_info.demo_repo_revision(),
                "release_record_sha256": release.release_record_sha256,
            },
        },
        "deployment": {
            "mode": mode,
            "native_mode": settings.runtime_mode.value,
            "data_classification": "SYNTHETIC" if synthetic else "PRODUCTION",
            # data_source collectors -> true, synthetic -> false (contracts.md C1 ADG row).
            "live_integrations": settings.runtime_mode.data_source == "collectors",
        },
        "demo": None
        if release is None
        else {
            "runtime_type": "LIVE_READ_ONLY",
            "metadata_source": "live",
            "notice": demo_notice(metadata),
            "capture": None,
        },
        "dataset": _dataset_provenance(settings),
    }


def c15_dataset(settings: Settings) -> dict[str, str] | None:
    """The ``dataset`` of every C15 reference this deployment serves: the synthetic-enterprise
    projection the lock pins, or None when it serves none (C15 1.2.0, CD-B15-9).

    Null for the reference estate, and D-08 did not change that. The estate now has C3
    provenance of its own, but that provenance names no synthetic-enterprise projection -
    the estate is constructed here - so a reference to a canonical entity is still
    ``unavailable_projection`` with a null dataset. This member answers *which synthetic
    dataset the canonical ids come from*, and the honest answer is still "none"."""
    if not settings.is_demo or settings.resolved_demo_dataset != CANONICAL_DATASET:
        return None
    return dataset_ref(vendor.lock())


@router.get(
    "/info",
    response_model=None,
    summary="Runtime metadata, application version and dataset provenance (ebm.runtime-info/1)",
    dependencies=[Depends(refuse_query)],
    responses=_response("EbmRuntimeInfo"),
)
async def demo_info(request: Request) -> JSONResponse:
    return JSONResponse(info_document(request.app.state.settings))


# --- C2 --------------------------------------------------------------------------------------


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.casefold()).strip("-")


def capabilities_document(settings: Settings) -> dict[str, Any]:
    """``ebm.demo-capabilities/1``: one capability per classified unsafe route (the mutation
    policy is exhaustive by test), mapped supported -> available, simulated -> simulated,
    unavailable -> disabled (contracts.md C2 ADG row), over the effective LIVE_READ_ONLY policy.
    Only a release has the long form, and a release stores nothing a visitor does."""
    if info_document(settings)["demo"] is None:
        return {"contract": "ebm.demo-capabilities/1", "demo": None}
    treatment = {
        Treatment.SUPPORTED: "available",
        Treatment.SIMULATED: "simulated",
        Treatment.UNAVAILABLE: "disabled",
    }
    capabilities = []
    policy = effective_policy(settings)
    for (method, path), entry in sorted(policy.items(), key=lambda i: i[0][::-1]):
        capabilities.append(
            {
                "id": _slug(entry.operation),
                "title": entry.operation[:1].upper() + entry.operation[1:],
                "treatment": treatment[entry.treatment],
                "native_class": entry.treatment.value,
                # Sign-in, sign-out and preview store nothing; everything else is refused.
                "persistence": "none",
                "reason": entry.reason,
                "operations": [{"method": method, "path": path}],
            }
        )
    return {
        "contract": "ebm.demo-capabilities/1",
        "runtime_type": "LIVE_READ_ONLY",
        "public_reset_allowed": False,
        "capabilities": capabilities,
        "session": {
            "create": {"method": "POST", "path": "/auth/dev/login", "success_status": 200}
            if settings.is_development_auth
            else None,
            "read": {"method": "GET", "path": "/auth/me", "success_status": 200},
            # B12 E24: development sign-out revokes the token. A tenant (OIDC) token cannot be
            # revoked by ADG, so there is nothing to declare in that mode.
            "terminate": {"method": "POST", "path": "/auth/dev/logout", "success_status": 200}
            if settings.is_development_auth
            else None,
            "reset": None,
        },
        "health": {"live": "/health/live", "ready": "/health/ready"},
    }


@router.get(
    "/capabilities",
    response_model=None,
    summary="What this deployment does with each capability (ebm.demo-capabilities/1)",
    dependencies=[Depends(requires(Capability.COLLECTORS_READ)), Depends(refuse_query)],
    responses=_response("EbmDemoCapabilities"),
)
async def demo_capabilities(request: Request) -> JSONResponse:
    return JSONResponse(capabilities_document(request.app.state.settings))


# --- C16 -------------------------------------------------------------------------------------


def persona_list(settings: Settings) -> dict[str, Any]:
    """The configured development accounts. Listing creates no session; the sign-in route
    still validates whatever a client sends. Without development sign-in there are none."""
    users = settings.development_users if settings.is_development_auth else ()
    visitor = settings.visitor_account
    items = [
        {
            "id": user.username,
            "display_name": user.display_name,
            "description": None
            if visitor is None
            else _VISITOR_DESCRIPTION
            if user.username == visitor
            else _PERSONA_DESCRIPTION,
            "roles": sorted(role.value for role in user.roles),
            "presentation_only": True,
            "sign_in": "passwordless_demo",
        }
        for user in users
    ]
    page = {
        "limit": max(1, len(items)),
        "next_cursor": None,
        "has_more": False,
        "total": len(items),
    }
    return {"items": items, "page": page, "notice": PERSONA_NOTICE}


@scenarios_router.get(
    "/personas",
    response_model=None,
    summary="Demo accounts and their roles (ebm.persona/1)",
    dependencies=[Depends(refuse_query)],
    responses=_response("EbmPersonaList"),
)
async def demo_personas(request: Request) -> JSONResponse:
    return JSONResponse(persona_list(request.app.state.settings))


# --- C14 -------------------------------------------------------------------------------------

_FOLDER_REASON: Final = (
    "ADG's file estate (shares, folders, ACLs) is ADG-owned; the synthetic-enterprise "
    "projection carries no file-system objects."
)


def _subject_ref(dataset: dict[str, str] | None, subject: ScenarioSubject) -> dict[str, Any]:
    return entity_ref(
        dataset,
        app_type=f"{subject.kind}_sid",
        app_id=subject.sid,
        kind="account" if subject.kind == "person" else "group",
        canonical_id=subject.canonical_id or None,
    )


def _folder_ref(dataset: dict[str, str] | None, path: str) -> dict[str, Any]:
    return entity_ref(dataset, app_type="ntfs_resource", app_id=path, reason=_FOLDER_REASON)


def _scenario(
    dataset: dict[str, str] | None, item: DemoScenario, scenario_id: str | None
) -> dict[str, Any]:
    return {
        "id": item.key,
        "application": "adg",
        "title": item.title,
        "summary": item.summary,
        "kind": "investigation",
        "native_kind": "scenario",
        "canonical_scenario_id": scenario_id,
        "entities": [
            _folder_ref(dataset, item.resource),
            *(_subject_ref(dataset, subject) for subject in item.subjects),
        ],
        "start": [{"rel": "acl", "method": "GET", "path": "/api/v1/resources/{resource}/acl"}],
        "native": {
            "key": item.key,
            "resource": item.resource,
            "related_resources": list(item.related_resources),
            "subjects": [{"kind": s.kind, "name": s.name, "sid": s.sid} for s in item.subjects],
        },
    }


def _investigation(
    dataset: dict[str, str] | None, item: DemoInvestigation, scenario_id: str | None
) -> dict[str, Any]:
    principal = item.principal
    return {
        "id": item.key,
        "application": "adg",
        "title": item.title,
        "summary": item.summary or item.question,
        "kind": "investigation",
        "native_kind": "investigation",
        "canonical_scenario_id": scenario_id,
        "entities": [_folder_ref(dataset, item.resource), _subject_ref(dataset, principal)],
        "start": [{"rel": "explain", "method": "GET", "path": "/api/v1/access/explain"}],
        "native": {
            "key": item.key,
            "question": item.question,
            "principal": {"kind": principal.kind, "name": principal.name, "sid": principal.sid},
            "resource": item.resource,
            "access_path": item.access_path,
            "scenarios": list(item.scenarios),
        },
    }


def _comparison(item: DemoComparison) -> dict[str, Any]:
    return {
        "id": item.key,
        "application": "adg",
        "title": item.title,
        "summary": item.summary or item.question,
        "kind": "comparison",
        "native_kind": "comparison",
        "canonical_scenario_id": None,
        "entities": [],
        "start": [{"rel": "compare", "method": "GET", "path": "/api/v1/changes/compare"}],
        "native": {
            "key": item.key,
            "question": item.question,
            "at_from": item.at_from.isoformat(),
            "at_to": item.at_to.isoformat(),
            "drill_window_ms": item.drill_window_ms,
        },
    }


#: C14: a mutating step is never offered under these runtime types, and a guide that has one
#: is not served there.
_NO_WRITES: Final = frozenset({"LIVE_READ_ONLY", "STATIC_REPLAY", "NON_CONFORMING"})


def _organization_ref(dataset: dict[str, str] | None) -> dict[str, Any]:
    [organization] = vendor.records("organization.jsonl")
    return entity_ref(
        dataset,
        app_type="organization",
        app_id=organization["name"],
        kind="organization",
        canonical_id=organization["canonical_id"],
    )


def _guide(
    settings: Settings, ref: dict[str, str] | None, item: DemoGuide, c2: dict[str, Any]
) -> dict[str, Any] | None:
    """One guide as an ``ebm.scenario/1`` item for this deployment, or None when it cannot be
    offered here: no listed persona may call its routes, or it writes where nothing may."""
    # The short form (a checkout: development) has no runtime_type and keeps its writes.
    if c2.get("runtime_type") in _NO_WRITES and any(step["mutates"] for step in item.steps):
        return None
    needs = {Capability(name) for name in item.capabilities}
    users = settings.development_users if settings.is_development_auth else ()
    # In C16 order, so a release's visitor account is the default persona.
    personas = [u.username for u in users if needs <= capabilities_for(u.roles)]
    if not personas:
        return None
    covering = {
        (operation["method"], operation["path"]): capability["id"]
        for capability in c2.get("capabilities", ())
        for operation in capability["operations"]
    }
    pinned = vendor.lock()
    return {
        "id": item.key,
        "application": "adg",
        "title": item.title,
        "summary": item.summary,
        "kind": "walkthrough",
        "native_kind": "guide",
        "canonical_scenario_id": None,
        "entities": [
            *(_folder_ref(ref, resource) for resource in item.resources),
            *(_subject_ref(ref, subject) for subject in item.subjects),
            *(
                entity_ref(ref, app_type="server", app_id=name, kind="host", canonical_id=host)
                for name, host in item.hosts
            ),
            _organization_ref(ref),
        ],
        "start": [{"rel": "first_step", "method": item.routes[0][0], "path": item.routes[0][1]}],
        "guide": {
            "objective": item.objective,
            "personas": personas,
            "estimated_minutes": item.estimated_minutes,
            "starting_context": {
                "persona": personas[0],
                "snapshot": None,
                "ui_path": item.ui_path,
                "preconditions": list(item.preconditions),
            },
            "investigation_steps": [dict(step) for step in item.steps],
            "expected_outcomes": [dict(outcome) for outcome in item.outcomes],
            "required_capabilities": [
                {"method": method, "path": path, "c2_capability": covering.get((method, path))}
                for method, path in item.routes
            ],
            "evidence_links": [dict(link) for link in item.evidence_links],
            "limitations": [dict(limitation) for limitation in item.limitations],
            "dataset_requirements": {
                "dataset": pinned["dataset"],
                "contract_version": pinned["contract_version"],
                "projection": pinned["projection"],
                "snapshots": [pinned["snapshot"]],
                "se_scenario_keys": list(item.se_scenario_keys),
            },
            "presentation": {"source": "live", "capture_source_revision": None},
        },
    }


def _scenario_ids(settings: Settings) -> dict[str, str]:
    """Item key -> ``canonical_scenario_id`` for the recorded mappings (C14 1.2.0, CD-B15-8):
    read from the vendored manifest's ``scenario_refs``; none where C3 is null."""
    if _dataset_provenance(settings) is None:
        return {}
    # Imported here: only the canonical dataset loads the Genesee Press estate.
    from app.demo.genesee_press.scenarios import SE_SCENARIO_KEYS

    refs = vendor.manifest()["scenario_refs"]
    return {item: refs[key]["id"] for item, key in SE_SCENARIO_KEYS.items()}


def scenario_documents(settings: Settings) -> list[dict[str, Any]]:
    """Every scenario, investigation seed and comparison seed the dataset defines, then its
    guided walkthroughs, as ``ebm.scenario/1`` items. The dataset's definitions only: nothing
    computed at request time. A guide that fails to shape is withheld alone and logged."""
    dataset = cached_dataset(settings.resolved_demo_dataset)
    ref = c15_dataset(settings)
    ids = _scenario_ids(settings)
    offered: list[dict[str, Any]] = []
    c2: dict[str, Any] | None = None
    for item in dataset_guides(dataset):
        try:
            c2 = capabilities_document(settings) if c2 is None else c2
            shaped = _guide(settings, ref, item, c2)
        except Exception as failure:  # withholds this guide only; the catalogue still answers
            logger.warning(
                "demo.guide.withheld",
                extra={"guide": item.key, "error": type(failure).__name__, "why": str(failure)},
            )
            continue
        if shaped is not None:
            offered.append(shaped)
    return [
        *(_scenario(ref, item, ids.get(item.key)) for item in dataset_scenarios(dataset)),
        *(_investigation(ref, item, ids.get(item.key)) for item in dataset_investigations(dataset)),
        *(_comparison(item) for item in dataset_comparisons(dataset)),
        *offered,
    ]


@scenarios_router.get(
    "/scenarios",
    response_model=None,
    summary="Demo scenarios: where to start and what each is about (ebm.scenario/1)",
    dependencies=[Depends(requires(Capability.COLLECTORS_READ)), Depends(refuse_query)],
    responses=_response("EbmScenarioList"),
)
async def demo_scenarios(request: Request) -> JSONResponse:
    items = scenario_documents(request.app.state.settings)
    page = {
        "limit": max(1, len(items)),
        "next_cursor": None,
        "has_more": False,
        "total": len(items),
    }
    return JSONResponse({"items": items, "page": page})


@scenarios_router.get(
    "/scenarios/{scenario_id}",
    response_model=None,
    summary="One demo scenario (ebm.scenario/1)",
    dependencies=[Depends(requires(Capability.COLLECTORS_READ)), Depends(refuse_query)],
    responses={**_response("EbmScenario"), 404: {"description": "No such scenario."}},
)
async def demo_scenario(scenario_id: str, request: Request) -> JSONResponse:
    for item in scenario_documents(request.app.state.settings):
        if item["id"] == scenario_id:
            return JSONResponse(item)
    return error_response(request, 404, {"detail": "No such demo scenario."})
