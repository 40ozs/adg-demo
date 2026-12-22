r"""The reference estate in :mod:`app.demo`, presented through the demo dataset contract.

An adapter and nothing more. Every principal, SID, path, timestamp and run id comes from
:func:`app.demo.estate.build_estate` and :func:`app.demo.transcripts.build_transcripts`
unchanged; the probes below name objects by the estate's own exported constants, so a
renumbering there moves them here too. If this module ever needs to *construct* an object
rather than point at one, the thing to change is the estate, not this file.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
from collections.abc import Sequence
from dataclasses import dataclass
from functools import cached_property
from typing import Final

from app.demo import estate as reference
from app.demo.transcripts import build_transcripts
from app.demo_mode.datasets import (
    REFERENCE_DATASET,
    CanonicalProbe,
    DemoDatasetMetadata,
    ScanGeneration,
)

__all__ = [
    "PROJECTION_VERSION",
    "REPOSITORY",
    "VERSION",
    "ReferenceEstateDataset",
    "manifest_sha256",
    "snapshot_name",
    "synthetic_dataset",
]

#: The profile Demo Mode installs. The feature set is the same in every profile; this is the
#: one the runbook and the end-to-end walkthrough describe.
PROFILE = "standard"

#: The reference estate's own version, established 2026-12-18 as a NEW baseline (D-08).
#:
#: It is deliberately not the application version and not the vendored contract version: the
#: estate is a separate artifact, constructed here rather than sampled from
#: synthetic-enterprise, and before this it had no version at all. 1.0.0 is therefore the
#: first version it has ever had, and it claims nothing about the estate's history - every
#: earlier build of it was unversioned, and no version is back-dated onto one.
#:
#: Bump MINOR when the estate gains, loses or changes an object; MAJOR when a consumer's
#: expectations break. :func:`manifest_sha256` is what makes a stale version visible:
#: ``test_the_estate_version_is_bound_to_the_estate_it_names`` binds the two, so a change
#: to the estate that leaves this constant alone fails the contract suite rather than
#: shipping a version that is no longer true.
VERSION: Final = "1.0.0"

#: ADG's own projection of its own estate, versioned on the same footing and for the same
#: reason. There is no synthetic-enterprise projection here to inherit a version from.
PROJECTION_VERSION: Final = "1.0.0"

#: The repository that produces the estate, as its own release report records it
#: (``docs/demo/reports/ADG-DEMO-01-report.md``). The estate is built from this source and
#: from nothing else.
REPOSITORY: Final = "40ozs/adg"


def snapshot_name(profile: str = PROFILE) -> str:
    """The snapshot this estate build is, named as the vendored lineage names its own."""
    return f"{profile}-baseline-{VERSION}"


def manifest_sha256(profile: str = PROFILE) -> str:
    """A digest over everything the reference estate serves, for the given profile.

    The estate has no manifest file to digest - it is constructed, not vendored - so the digest
    is taken over the construction's own output: every principal, edge, server, share, ACE,
    directory and collector transcript, **and** the eight canonical probes and the dataset
    metadata a consumer actually reads, serialised canonically. It is recomputable from the
    source alone, needs no database, and changes whenever any of that changes, which is what
    makes :data:`VERSION` checkable rather than decorative.

    The probes and the metadata are in it because of independent review D08R-3: without them,
    removing every canonical probe left the digest unchanged, so ``VERSION`` could go stale
    against the dataset the deployment serves - which is the one guarantee ``VERSION`` is sold
    on. ``profile`` is in the payload too, but it is not what makes the digest move: that is
    asserted by ``test_the_estate_digest_changes_when_the_estate_does``, which mutates the
    estate rather than relabelling it (D08R-2).

    Each generation's ``evaluated_at`` is in it too, found by the independent review of this
    lane's review-closing commit (same D08R-3 failure shape, one surface further out): it is a
    real, served field (``app/api/demo.py``'s ``risk_evaluated_at``, already covered this way for
    the sibling genesee-press dataset) that this estate's one generation happens to leave
    ``None`` today - inert now, but a future generation that dates it would otherwise ship under
    a stale ``VERSION``.
    """
    dataset = ReferenceEstateDataset(profile=profile)
    built = dataset._estate
    metadata = dataset.metadata
    payload = {
        "profile": profile,
        "estate": dataclasses.asdict(built),
        "transcripts": [dataclasses.asdict(t) for t in build_transcripts(built)],
        "probes": [dataclasses.asdict(p) for p in dataset.probes()],
        "generations": [
            {
                "name": g.name,
                "description": g.description,
                "transcripts": len(g.transcripts),
                "evaluated_at": g.evaluated_at,
            }
            for g in dataset.generations()
        ],
        "metadata": {
            "key": metadata.key,
            "company_name": metadata.company_name,
            "domain": metadata.domain,
            "snapshot_date": metadata.snapshot_date,
            "seed": metadata.seed,
            "description": metadata.description,
            "facts": metadata.facts,
        },
    }
    canonical = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ReferenceEstateDataset:
    """The :mod:`app.demo` estate as a :class:`~app.demo_mode.datasets.SyntheticDataset`."""

    profile: str = PROFILE

    @property
    def metadata(self) -> DemoDatasetMetadata:
        built = self._estate
        return DemoDatasetMetadata(
            key=REFERENCE_DATASET,
            company_name="ADG reference estate",
            domain=reference.DOMAIN_DNS,
            snapshot_date=reference.EPOCH.date(),
            # The estate has no random seed: it is constructed, not sampled. The profile is
            # the only input, so it is what identifies one build of it.
            seed=f"profile:{self.profile}",
            description=(
                "A small, deliberately awkward AD + SMB + NTFS estate: nested groups, a cycle, "
                "a winning deny, broken inheritance, an orphaned SID, a partial scan and a "
                "failed one."
            ),
            facts={
                "principals": str(len(built.principals)),
                "shares": str(len(built.shares)),
                "directories": str(len(built.directories)),
            },
        )

    def generations(self) -> Sequence[ScanGeneration]:
        return self._generations

    @cached_property
    def _generations(self) -> tuple[ScanGeneration, ...]:
        # One generation: the estate as its collectors reported it, partial and failed runs
        # included. The estate defines no later scan, so Demo Mode offers none. Built once per
        # instance: the demo overview asks for the generations on every request.
        return (
            ScanGeneration(
                name="baseline",
                description="Every collector's first run against the reference estate.",
                transcripts=build_transcripts(self._estate),
            ),
        )

    def probes(self) -> Sequence[CanonicalProbe]:
        sid = reference.sid
        finance = r"\\FS01\Finance"
        return (
            CanonicalProbe("principal", "Alice, a user", {"sid": sid(reference.ALICE)}),
            CanonicalProbe("principal", "Finance-RW, a group", {"sid": sid(reference.FINANCE_RW)}),
            CanonicalProbe(
                "membership",
                "Alice is a direct member of Finance-Team",
                {"group_sid": sid(reference.FINANCE_TEAM), "member_sid": sid(reference.ALICE)},
            ),
            CanonicalProbe(
                "membership",
                "Finance-Team is nested in Finance-RW",
                {
                    "group_sid": sid(reference.FINANCE_RW),
                    "member_sid": sid(reference.FINANCE_TEAM),
                },
            ),
            CanonicalProbe("share", "the Finance share", {"server": "FS01", "share": "Finance"}),
            CanonicalProbe(
                "share_ace",
                "Everyone on the Finance share ACL",
                {"server": "FS01", "share": "Finance", "trustee_sid": reference.EVERYONE},
            ),
            CanonicalProbe("ntfs_resource", "the Finance share root", {"path": finance}),
            CanonicalProbe(
                "ntfs_ace",
                "Finance-RW granted modify on the Finance root",
                {"path": finance, "trustee_sid": sid(reference.FINANCE_RW)},
            ),
        )

    @cached_property
    def _estate(self) -> reference.DemoEstate:
        return reference.build_estate(self.profile)


def synthetic_dataset() -> ReferenceEstateDataset:
    """The registry's loader for :data:`~app.demo_mode.datasets.REFERENCE_DATASET`."""
    return ReferenceEstateDataset()
