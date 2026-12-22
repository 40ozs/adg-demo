"""C18 (B17): a comparison read the request deadline cancels is ``timed_out`` in READ, not a 503.

Hermetic: the repository is a stand-in that raises what psycopg raises for SQLSTATE 57014
(``query_canceled``). The PostgreSQL half, a real ``statement_timeout`` cancelling a real
read, is ``tests/db/test_comparison_bounds.py::TestTheRequestDeadline``.
"""

from __future__ import annotations

import datetime as dt
import uuid
from types import SimpleNamespace
from typing import Any

import pytest
from sqlalchemy.exc import OperationalError

from app.api.changes import _comparison_view
from app.changes import service as service_module
from app.changes.service import ChangeService, ComparisonOutcome, ComparisonPhase
from app.contracts.v1.common import ObservationKind
from tests.support.ebm import errors

FROM = dt.datetime(2026, 9, 1, tzinfo=dt.UTC)
TO = dt.datetime(2026, 9, 2, tzinfo=dt.UTC)


class Canceled(Exception):
    """What psycopg raises for a statement ``statement_timeout`` stopped."""

    sqlstate = "57014"


class LockNotAvailable(Exception):
    sqlstate = "55P03"


def _db_error(orig: Exception) -> OperationalError:
    return OperationalError("SELECT ...", {}, orig)


class Session:
    def __init__(self) -> None:
        self.rollbacks = 0

    async def rollback(self) -> None:
        self.rollbacks += 1


class Repository:
    """``present_at`` answers ``first`` once, then raises ``failure``; counts may fail too."""

    def __init__(self, failure: Exception, *, counts_fail: bool = False) -> None:
        self.failure = failure
        self.counts_fail = counts_fail
        self.reads = 0
        self.counted = 0

    async def present_at(self, moment: dt.datetime, **_: Any) -> tuple[tuple[Any, ...], bool]:
        self.reads += 1
        if self.reads == 1:
            return (object(), object()), False
        raise self.failure

    async def present_counts(self, moment: dt.datetime, **_: Any) -> dict[ObservationKind, int]:
        self.counted += 1
        if self.counts_fail:
            raise _db_error(Canceled())
        return {ObservationKind.NTFS_ACE: 3, ObservationKind.SMB_ACE: 4}


def _service(repository: Repository) -> tuple[ChangeService, Session]:
    session = Session()
    service = ChangeService(session)  # type: ignore[arg-type]
    service._repository = repository  # type: ignore[assignment]
    return service, session


async def test_a_cancelled_read_is_timed_out_in_read_with_its_recovery_offer() -> None:
    service, session = _service(Repository(_db_error(Canceled())))

    comparison = await service.compare(FROM, TO)

    assert comparison.outcome is ComparisonOutcome.TIMED_OUT
    assert comparison.stopped_in is ComparisonPhase.READ
    assert comparison.changes == () and comparison.truncated
    assert comparison.compared_through is None
    # What was read before the deadline is reported, never presented as compared.
    assert (comparison.objects_read_from, comparison.objects_read_to) == (2, 0)
    # The aborted transaction is rolled back before the narrower-scope counts run.
    assert session.rollbacks == 1
    assert {scope.kind for scope in comparison.narrower} == {
        ObservationKind.NTFS_ACE,
        ObservationKind.SMB_ACE,
    }


async def test_the_answer_carries_its_operation_view() -> None:
    """C10 (B17 3.5): compare's optional ``operation`` member, here for a timed-out read."""
    service, _ = _service(Repository(_db_error(Canceled())))
    comparison = await service.compare(FROM, TO)
    comparison_id = uuid.uuid4()

    view = _comparison_view(comparison, comparison_id=comparison_id, retry_of=None, kinds=None)

    assert view.operation is not None
    assert not errors("operation-status", view.operation)
    assert view.operation["operation_id"] == str(comparison_id)
    assert (view.operation["state"], view.operation["native_state"]) == ("timed_out", "timed_out")
    assert view.operation["created_at"] is None


async def test_a_read_that_used_the_window_is_answered_without_counting() -> None:
    """Each count may take the whole deadline again; after a read that used the window they
    would outlast the web tier's 10 s, so they are not run and the answer comes back now."""
    repository = Repository(_db_error(Canceled()))
    service, _ = _service(repository)
    ticks = iter([0.0, 5.0])  # started, then 5 s later: past the 4 s window

    comparison = await service.compare(FROM, TO, clock=lambda: next(ticks, 5.0))

    assert comparison.outcome is ComparisonOutcome.TIMED_OUT
    assert comparison.stopped_in is ComparisonPhase.READ
    assert comparison.narrower == ()
    assert repository.counted == 0


async def test_counts_the_deadline_also_cancels_leave_the_offer_without_them() -> None:
    service, session = _service(Repository(_db_error(Canceled()), counts_fail=True))

    comparison = await service.compare(FROM, TO)

    assert comparison.outcome is ComparisonOutcome.TIMED_OUT
    assert comparison.narrower == ()
    assert session.rollbacks == 2


async def test_any_other_database_error_still_raises() -> None:
    service, session = _service(Repository(_db_error(LockNotAvailable())))

    with pytest.raises(OperationalError):
        await service.compare(FROM, TO)
    assert session.rollbacks == 0


# --- review m1: every read and every exit, not only the two present_at reads -------------------


SHARE = SimpleNamespace(
    kind=ObservationKind.SMB_SHARE,
    key="fs01|finance",
    is_present=True,
    is_tombstone=False,
    state_hash="h",
)


class Readable(Repository):
    """Both reads answer (``cut`` says whether they were cut short); counts may fail."""

    def __init__(self, *, cut: bool = False, counts_fail: bool = True) -> None:
        super().__init__(_db_error(Canceled()), counts_fail=counts_fail)
        self.cut = cut

    async def present_at(self, moment: dt.datetime, **_: Any) -> tuple[tuple[Any, ...], bool]:
        return (SHARE,), self.cut


def _classifying(
    monkeypatch: pytest.MonkeyPatch, service: ChangeService, *, fail_in: str | None
) -> None:
    async def fine(*_: Any, **__: Any) -> dict[Any, Any]:
        return {}

    async def cancelled(*_: Any, **__: Any) -> dict[Any, Any]:
        raise _db_error(Canceled())

    monkeypatch.setattr(
        service, "_container_coverage", cancelled if fail_in == "coverage" else fine
    )
    monkeypatch.setattr(service, "_container_confirmations", fine)
    monkeypatch.setattr(
        service_module, "ordering_materiality", cancelled if fail_in == "ordering" else fine
    )


@pytest.mark.parametrize(
    ("fail_in", "phase"),
    [("coverage", ComparisonPhase.CLASSIFY), ("ordering", ComparisonPhase.ORDERING)],
)
async def test_a_cancelled_classify_or_ordering_read_is_timed_out_in_its_phase(
    monkeypatch: pytest.MonkeyPatch, fail_in: str, phase: ComparisonPhase
) -> None:
    service, session = _service(Readable(counts_fail=False))
    _classifying(monkeypatch, service, fail_in=fail_in)

    comparison = await service.compare(FROM, TO)

    assert comparison.outcome is ComparisonOutcome.TIMED_OUT
    assert comparison.stopped_in is phase
    assert session.rollbacks == 1
    assert {scope.kind for scope in comparison.narrower} == {
        ObservationKind.NTFS_ACE,
        ObservationKind.SMB_ACE,
    }


async def test_a_window_timeout_whose_counts_are_cancelled_is_offered_without_them(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, session = _service(Readable())
    _classifying(monkeypatch, service, fail_in=None)
    ticks = iter([0.0, 5.0])  # the READ checkpoint finds the 4 s window spent

    comparison = await service.compare(FROM, TO, clock=lambda: next(ticks, 5.0))

    assert (comparison.outcome, comparison.stopped_in) == (
        ComparisonOutcome.TIMED_OUT,
        ComparisonPhase.READ,
    )
    assert comparison.narrower == ()
    assert session.rollbacks == 1


async def test_an_incomplete_comparison_whose_counts_are_cancelled_is_offered_without_them(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, session = _service(Readable(cut=True))
    _classifying(monkeypatch, service, fail_in=None)

    comparison = await service.compare(FROM, TO)

    assert comparison.outcome is ComparisonOutcome.INCOMPLETE
    assert comparison.narrower == ()
    assert session.rollbacks == 1


async def test_a_classify_interrupted_by_the_window_is_offered_without_cancelled_counts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service, session = _service(Readable())
    _classifying(monkeypatch, service, fail_in=None)
    ticks = iter([0.0, 1.0, 5.0])  # READ passes, the CLASSIFY checkpoint finds it spent

    comparison = await service.compare(FROM, TO, clock=lambda: next(ticks, 5.0))

    assert comparison.stopped_in is ComparisonPhase.CLASSIFY
    assert comparison.narrower == ()
    assert session.rollbacks == 1
