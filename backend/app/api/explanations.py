"""``/api/v1/explanations``: C19 ``ebm.explanation/1`` over three ADG answers (B16).

Each route calls the native route it explains -- the same function, so the same
computation, the same failures and the same withholding -- and reshapes the body with
:mod:`app.api.ebm_explanations`. Additive: the native routes are unchanged (CD-B16-1).

Three routers, because each explanation requires its native route's capability, and that is
declared at the include site with every other router (:mod:`app.api`).
"""

from __future__ import annotations

import datetime as dt
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response

from app.access_engine import AccessPath
from app.api import governance as governance_api
from app.api import risks as risks_api
from app.api.access import (
    AssumptionQuery,
    HostQuery,
    IfNoneMatchHeader,
    MaxCausalPathsQuery,
    MaxRemovalTargetsQuery,
    PathQuery,
    PrincipalQuery,
    ResourceExplainQuery,
    _explanation_limits,
    _limit_parameters,
    build_explanation,
)
from app.api.caching import CacheValidator, not_modified, validator_for
from app.api.deps import RequestSettings, Session, TraversalBounds
from app.api.ebm import _response, c15_dataset, refuse_query
from app.api.ebm_explanations import (
    CONTRACT,
    NEWER_BASIS_OF_A_LIVE_ANSWER,
    access_document,
    ambiguous_access_document,
    decide_action,
    governance_document,
    risk_document,
)
from app.api.risks import FindingKeyPath
from app.auth.dependencies import CurrentPrincipal
from app.auth.roles import Capability
from app.domain.coverage import server_of_resource
from app.governance.repository import GovernanceRepository
from app.governance.service import GovernanceService
from app.repositories.basis import CollectionBasisRepository
from app.repositories.risk import RiskReportRepository
from app.services.coverage import collection_coverage

__all__ = ["access_router", "governance_router", "risk_router"]

PREFIX = "/api/v1/explanations"
access_router = APIRouter(prefix=PREFIX, tags=["explanations"])
risk_router = APIRouter(prefix=PREFIX, tags=["explanations"])
governance_router = APIRouter(prefix=PREFIX, tags=["explanations"])

_DOCUMENT = _response("EbmExplanation")

#: The query ``/access/explain`` accepts, which is all this route accepts (C8).
ACCESS_QUERY = frozenset(
    {
        "principal",
        "resource",
        "host",
        "access_path",
        "assumption",
        "max_causal_paths",
        "max_removal_targets",
        "max_depth",
        "max_nodes",
        "max_edges",
        "max_paths",
    }
)


async def refuse_unknown_access_query(request: Request) -> None:
    """C8: a query name ``/access/explain`` does not accept is refused, not ignored."""
    unknown = [name for name in request.query_params if name not in ACCESS_QUERY]
    if unknown:
        raise RequestValidationError(
            [
                {"type": "extra_forbidden", "loc": ("query", name), "msg": "Unknown parameter"}
                for name in unknown
            ]
        )


def explanation_validator(
    validator: CacheValidator, parameters: dict[str, Any], newer_basis: str
) -> CacheValidator:
    """The access explanation's ETag: the native validator's basis, this request, and
    ``newer_basis`` (D-26 ruling 4). Weak, because ``permitted_actions.evaluated_at`` is the
    one member that differs between two documents over the same basis (R13)."""
    strong = validator_for(
        validator.basis,
        route="explanations.access",
        parameters={**parameters, "newer_basis": newer_basis, "contract": CONTRACT},
    )
    return CacheValidator(strong.basis, f"W/{strong.etag}")


def _now() -> dt.datetime:
    return dt.datetime.now(dt.UTC)


@access_router.get(
    "/access",
    response_model=None,
    summary="Why one principal has the access it has, as an ebm.explanation/1 document",
    dependencies=[Depends(refuse_unknown_access_query)],
    responses={
        **_DOCUMENT,
        304: {"description": "Nothing has been collected since the ETag was issued."},
        404: {"description": "Nothing is stored about this principal."},
        422: {"description": "The principal is not a SID, or the resource is not a UNC path."},
    },
)
async def access_explanation(
    session: Session,
    caller: CurrentPrincipal,
    settings: RequestSettings,
    limits: TraversalBounds,
    principal: PrincipalQuery,
    resource: ResourceExplainQuery,
    host: HostQuery = None,
    access_path: PathQuery = AccessPath.REMOTE_SMB,
    assumption: AssumptionQuery = None,
    max_causal_paths: MaxCausalPathsQuery = None,
    max_removal_targets: MaxRemovalTargetsQuery = None,
    if_none_match: IfNoneMatchHeader = None,
) -> Response:
    """``GET /api/v1/access/explain`` as ``adg.access_explanation``, over the same query.

    A bare SID several hosts share answers 200 here, an ``ambiguous`` subject listing the
    candidates, where the native route answers 409: this explains the ambiguity rather than
    refusing it. Coverage scopes and evidence freshness come from collection status, so a
    caller without ``collectors:read`` gets neither and coverage ``unknown``.

    Conditional GET as on the native route, with a weak ETag that also covers whether the
    caller may read collection status and ``basis.newer_basis``.
    """
    readable = caller.can(Capability.COLLECTORS_READ)
    explanation_limits = _explanation_limits(limits, max_causal_paths, max_removal_targets)
    basis = await CollectionBasisRepository(session).current()
    parameters = {
        "principal": principal,
        "resource": resource,
        "host": host,
        "access_path": access_path,
        "assumption": assumption,
        "collectors_read": readable,
        **_limit_parameters(limits, explanation_limits),
    }
    validator = explanation_validator(
        CacheValidator(basis, ""), parameters, NEWER_BASIS_OF_A_LIVE_ANSWER
    )
    if validator.matches(if_none_match):
        return not_modified(validator)
    try:
        answer = await build_explanation(
            session,
            basis,
            principal=principal,
            resource=resource,
            host=host,
            access_path=access_path,
            assumption=assumption,
            limits=limits,
            explanation_limits=explanation_limits,
        )
    except HTTPException as exc:
        if exc.status_code != status.HTTP_409_CONFLICT or not isinstance(exc.detail, dict):
            raise
        document = ambiguous_access_document(
            principal,
            exc.detail["candidates"],
            token=basis.token,
            as_of=basis.latest_activity_at,
            evaluated_at=_now(),
            dataset=c15_dataset(settings),
        )
    else:
        relevant = None
        if readable:
            collected = await collection_coverage(session, settings)
            # A scan landing between the two reads: these scopes describe a newer basis than
            # the answer's, so none is claimed (coverage unknown) rather than a mismatched one.
            if collected.basis.token == basis.token:
                relevant = collected.report.for_server(server_of_resource(resource))
        document = access_document(
            answer,
            coverage=relevant,
            newer_basis=NEWER_BASIS_OF_A_LIVE_ANSWER,
            evaluated_at=_now(),
            dataset=c15_dataset(settings),
        )
    response = JSONResponse(document)
    validator.apply(response)
    return response


@risk_router.get(
    "/risk-findings/{key}",
    response_model=None,
    summary="One risk finding, as an ebm.explanation/1 document",
    dependencies=[Depends(refuse_query)],
    responses={**_DOCUMENT, 404: {"description": "No such finding."}},
)
async def risk_finding_explanation(
    key: FindingKeyPath,
    session: Session,
    settings: risks_api.SettingsDep,
    deployment: RequestSettings,
) -> JSONResponse:
    """``GET /api/v1/risks/findings/{key}`` as ``adg.risk_finding``.

    The basis is the evaluation that last decided the finding; ``newer_basis`` says whether
    a collector has written since. No ETag, as the native route has none.
    """
    detail = await risks_api.risk_finding(key, session, settings)
    evaluation = None
    if detail.events:
        evaluation = await RiskReportRepository(session).evaluation_basis(
            detail.events[-1].evaluation_id
        )
    current = await CollectionBasisRepository(session).current()
    return JSONResponse(
        risk_document(
            detail,
            evaluation,
            current_token=current.token,
            evaluated_at=_now(),
            # The deployment's own settings, as C3 reads them (deps.request_settings).
            dataset=c15_dataset(deployment),
        )
    )


@governance_router.get(
    "/governance-items/{item_id}",
    response_model=None,
    summary="One review item and its decisions, as an ebm.explanation/1 document",
    dependencies=[Depends(refuse_query)],
    responses={**_DOCUMENT, 404: {"description": "No such item."}},
)
async def governance_item_explanation(
    item_id: governance_api.ItemIdPath,
    session: Session,
    caller: CurrentPrincipal,
    settings: RequestSettings,
) -> JSONResponse:
    """``GET /api/v1/governance/items/{item_id}`` as ``adg.governance_item``.

    ``permitted_actions`` lists ``decide`` as the decide command would answer this caller
    now: the demo guard, ``governance:review``, an active campaign and the assignment, each
    by the command's own check. No ETag, as the native route has none.
    """
    detail = await governance_api.get_item(item_id, session)
    service = GovernanceService(session)
    item = await service.get_item(item_id)
    campaign = await service.get_campaign(item.campaign_id)
    decide = decide_action(
        settings,
        caller,
        campaign,
        item_id,
        await service.answer_refusal(item, caller.subject),
    )
    audit = await GovernanceRepository(session).decision_events(
        item_id, [decision.decision_id for decision in detail.decisions]
    )
    return JSONResponse(
        governance_document(
            detail,
            decide=decide,
            audit=audit,
            evaluated_at=_now(),
            dataset=c15_dataset(settings),
        )
    )
