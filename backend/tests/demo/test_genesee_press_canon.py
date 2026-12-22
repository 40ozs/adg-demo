r"""The Genesee Press canon: the company is exactly what the documentation says it is.

Every number the manifest quotes and every rule ``docs/demo/genesee-press.md`` states is
asserted here against the canon read from the vendored ``synthetic-enterprise`` projection,
so the documentation cannot drift from the shared world and ADG cannot drift from the
snapshot its lock pins.
"""

from __future__ import annotations

import builtins
import datetime as dt
import io
import itertools
import json
import re
import shutil
from collections import Counter
from pathlib import Path
from typing import Any, ClassVar

import pytest

from app.demo.genesee_press import canon as canon_module
from app.demo.genesee_press import vendor
from app.demo.genesee_press.canon import (
    ACQUISITION_TAG,
    COMPANY,
    DATASET_KEY,
    DEPARTMENTS,
    DOMAIN_DN,
    DOMAIN_DNS,
    DOMAIN_NETBIOS,
    DOMAIN_SID,
    FOUNDED,
    LEGACY_DRAW_SEED,
    MAIL_DOMAIN,
    OKTA_ADOPTED,
    SNAPSHOT,
    STANDARD_ERA_EXCEPTIONS,
    STANDARDS_ADOPTED,
    Canon,
    Category,
    Draws,
    Era,
    Level,
    build_canon,
    draw_key,
    era_of,
    is_standard_name,
    legacy_key,
)
from app.demo.genesee_press.estate import FIRST_SCAN, SERVERS
from app.demo.genesee_press.generations import GENERATIONS_BY_KEY, build_generations
from app.demo.genesee_press.manifest import build_manifest, canon_digests

REPOSITORY = Path(__file__).resolve().parents[3]
MANIFEST_PATH = REPOSITORY / "docs" / "demo" / "genesee-press.manifest.json"

#: The digests of the canon read from the pinned snapshot. A change here is a change to the
#: company: it comes from re-vendoring synthetic-enterprise (a new lock), and the manifest is
#: regenerated with it; never an edit to this constant alone.
PINNED_DIGESTS = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))["digests"]

#: Active employees per department on the snapshot: the ADG v1 sizes, unchanged by the move
#: to the shared world.
DEPARTMENT_SIZES = {
    "engineering": 520,
    "sales": 300,
    "customer-success": 190,
    "data": 110,
    "marketing": 110,
    "operations": 105,
    "product": 95,
    "finance": 90,
    "it": 85,
    "people": 60,
    "design": 55,
    "security": 40,
    "legal": 28,
    "executive": 12,
}


@pytest.fixture(scope="module")
def canon() -> Canon:
    return build_canon()


class TestTheFixedFacts:
    def test_the_company_constants(self) -> None:
        assert COMPANY == "Genesee Press"
        assert DATASET_KEY == "genesee-press-v1"
        assert MAIL_DOMAIN == "geneseepress.example"
        assert DOMAIN_DNS == "corp.geneseepress.example"
        assert DOMAIN_DN == "DC=corp,DC=geneseepress,DC=example"
        assert DOMAIN_NETBIOS == "GPCORP"
        assert dt.date(2026, 10, 1) == SNAPSHOT
        assert dt.date(2016, 10, 1) == FOUNDED
        assert dt.date(2021, 10, 1) == OKTA_ADOPTED
        assert dt.date(2023, 10, 1) == STANDARDS_ADOPTED
        assert (SNAPSHOT.year - FOUNDED.year) == 10

    def test_exactly_1800_active_employees(self, canon: Canon) -> None:
        assert len(canon.active) == 1800
        counts = Counter(person.department for person in canon.active)
        assert counts == DEPARTMENT_SIZES
        assert {department.slug for department in DEPARTMENTS} == set(DEPARTMENT_SIZES)

    def test_every_active_employee_holds_an_enabled_account_on_the_snapshot(
        self, canon: Canon
    ) -> None:
        assert all(person.account_state(SNAPSHOT) == "enabled" for person in canon.active)

    def test_a_historical_population_of_former_employees(self, canon: Canon) -> None:
        former = canon.former
        assert len(former) >= 400
        assert all(
            person.termination_date and person.termination_date <= SNAPSHOT for person in former
        )
        years = {person.termination_date.year for person in former if person.termination_date}
        assert years >= set(range(2018, 2027))


class TestItIsDeterministic:
    def test_two_builds_are_equal(self, canon: Canon) -> None:
        rebuilt = build_canon.__wrapped__()
        assert rebuilt == canon

    def test_the_digests_are_pinned(self, canon: Canon) -> None:
        """The canon is v1 on every machine. If this fails, the company changed."""
        assert canon_digests(canon) == PINNED_DIGESTS

    def test_the_committed_manifest_is_current(self) -> None:
        committed = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        assert committed == json.loads(json.dumps(build_manifest(), ensure_ascii=False)), (
            "docs/demo/genesee-press.manifest.json is stale. Regenerate it with "
            "python -m app.demo.genesee_press manifest "
            "--out ../docs/demo/genesee-press.manifest.json"
        )

    def test_draws_follow_the_documented_algorithm(self) -> None:
        """So that a second implementation can reproduce the canon from the docs alone."""
        import hashlib

        draws = Draws("example", 7)
        expected = int.from_bytes(
            hashlib.sha256(f"{LEGACY_DRAW_SEED}|example|7|0".encode()).digest()[:8], "big"
        )
        assert draws.next_int() == expected

    def test_the_draws_do_not_use_the_random_module(self) -> None:
        source = Path(canon_module.__file__).read_text(encoding="utf-8")
        assert "import random" not in source
        assert "datetime.now" not in source and "date.today" not in source


class TestIdentifiers:
    def test_mail_and_upn_are_in_the_canonical_domain(self, canon: Canon) -> None:
        pattern = re.compile(r"^[a-z0-9-]+\.[a-z0-9-]+[0-9]*@geneseepress\.example$")
        for person in canon.employees:
            assert pattern.match(person.email), person.email
            assert person.user_principal_name == person.email

    def test_mail_and_account_names_are_unique(self, canon: Canon) -> None:
        emails = [person.email for person in canon.employees]
        sams = [person.sam_account_name.casefold() for person in canon.employees]
        assert len(set(emails)) == len(emails)
        assert len(set(sams)) == len(sams)
        assert all(len(sam) <= 20 for sam in sams)

    def test_collisions_are_numbered_in_employee_order(self, canon: Canon) -> None:
        holders: dict[str, list[str]] = {}
        for person in sorted(canon.employees, key=lambda item: item.employee_id):
            local = f"{person.given_name}.{person.family_name}".casefold()
            holders.setdefault(re.sub(r"[^a-z0-9.-]", "", local), []).append(person.email)
        collided = {key: value for key, value in holders.items() if len(value) > 1}
        assert collided, "the population should be large enough to collide at least once"
        for local, emails in collided.items():
            assert emails[0] == f"{local}@{MAIL_DOMAIN}"
            for index, email in enumerate(emails[1:], start=2):
                assert email == f"{local}{index}@{MAIL_DOMAIN}"

    def test_sids_are_unique_and_in_the_synthetic_domain(self, canon: Canon) -> None:
        sids = [person.sid for person in canon.employees] + [g.sid for g in canon.groups]
        assert len(set(sids)) == len(sids)
        assert all(sid.startswith(f"{DOMAIN_SID}-") for sid in sids)

    def test_rids_follow_creation_order(self, canon: Canon) -> None:
        created = sorted(
            [(person.hire_date, person.rid) for person in canon.employees]
            + [
                (group.created, group.rid)
                for group in canon.groups
                if group.category is not Category.BUILTIN
            ]
        )
        rids = [rid for _, rid in created]
        assert rids == sorted(rids)
        assert canon.group("Domain Users").rid == 513
        assert canon.group("Domain Admins").rid == 512

    def test_canonical_ids_and_directory_ids_come_from_the_projection(self, canon: Canon) -> None:
        guid = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        for person in canon.employees:
            assert person.canonical_id.startswith("per_")
            assert person.account_canonical_id.startswith("acc_")
            assert guid.match(person.object_guid)
            assert re.fullmatch(r"GP-\d{5}", person.employee_id)
        for group in canon.groups:
            assert group.canonical_id.startswith("grp_")
            assert guid.match(group.object_guid)
        guids = [p.object_guid for p in canon.employees] + [g.object_guid for g in canon.groups]
        assert len(set(guids)) == len(guids)

    def test_the_domain_sid_is_the_directorys(self) -> None:
        """SIDs are opaque directory identifiers: the shared world keeps ADG's, unchanged."""
        (directory,) = vendor.records("directory.jsonl")
        assert directory["domain_sid"] == DOMAIN_SID == "S-1-5-21-3949361974-1583827165-633756269"

    def test_no_identifier_comes_from_outside_the_canon(self, canon: Canon) -> None:
        """Nothing borrowed: not the repository's other fixtures, not a real-looking tenant,
        and no former organization value outside the vendored legacy_* fields."""
        document = json.dumps(
            [list(map(str, (p.email, p.sam_account_name, p.sid, p.title))) for p in canon.employees]
            + [list(map(str, (g.name, g.description, g.sid))) for g in canon.groups]
        )
        for forbidden in (
            "corp.example",
            "example.com",
            "contoso",
            "fabrikam",
            "S-1-5-21-1004336348",
            "S-1-5-21-244598355",
            '.local"',
            "@gmail",
            "@outlook",
            "nullmeridian",
            "Null Meridian",
            "NM-",
            "Lumen",
        ):
            assert forbidden not in document
        domains = set(re.findall(r"@([a-z0-9.-]+)", document))
        assert domains == {MAIL_DOMAIN}


class TestTheOrganization:
    def test_department_sizes_differ_substantially(self) -> None:
        sizes = list(DEPARTMENT_SIZES.values())
        assert len(DEPARTMENTS) == 14
        assert max(sizes) / min(sizes) > 10

    def test_every_level_is_represented(self, canon: Canon) -> None:
        levels = Counter(person.level for person in canon.active)
        assert levels[Level.EXECUTIVE] == 10
        assert levels[Level.VP] == 13
        assert levels[Level.DIRECTOR] >= 10
        assert levels[Level.MANAGER] >= 150
        assert levels[Level.IC] >= 1400

    def test_everybody_but_the_ceo_has_a_manager_who_works_here(self, canon: Canon) -> None:
        by_id = canon.employees_by_id
        for person in canon.active:
            if "role:ceo" in person.tags:
                assert person.manager_id is None
                continue
            assert person.manager_id in by_id, person.employee_id
            assert by_id[person.manager_id].is_active

    def test_tenure_spans_the_ten_years(self, canon: Canon) -> None:
        hires = sorted(person.hire_date for person in canon.active)
        assert hires[0] == FOUNDED
        assert hires[-1] >= dt.date(2026, 9, 1)
        assert sum(1 for day in hires if (SNAPSHOT - day).days >= 8 * 365) >= 50
        assert sum(1 for day in hires if (SNAPSHOT - day).days < 90) >= 50

    def test_transfers_and_an_acquisition_exist(self, canon: Canon) -> None:
        transferred = [person for person in canon.active if person.previous_department]
        assert len(transferred) >= 30
        for person in transferred:
            assert person.transfer_date is not None
            assert person.hire_date < person.transfer_date < SNAPSHOT
        assert ACQUISITION_TAG == "acquired:brindlewood-analytics"
        assert len(canon.tagged(ACQUISITION_TAG)) == 15

    def test_nobody_is_hired_before_their_department_exists(self, canon: Canon) -> None:
        founded = {department.slug: department.founded for department in DEPARTMENTS}
        for person in canon.employees:
            assert person.hire_date >= founded[person.department_on(person.hire_date)]


class TestGroupNamingHistory:
    def test_every_group_is_named_for_its_era(self, canon: Canon) -> None:
        for group in canon.groups:
            assert group.era is era_of(group.created)
            if group.created >= STANDARDS_ADOPTED:
                assert is_standard_name(group.name) or group.name in STANDARD_ERA_EXCEPTIONS, (
                    group.name
                )
            else:
                assert not group.name.startswith("sec-"), group.name
            assert not re.match(r"(?i)^(sg|dg)[-_ ]", group.name), group.name
            if re.match(r"^(sec|di)-", group.name):
                assert group.name == group.name.lower(), group.name

    def test_the_standard_predominates_after_2023_10_01(self, canon: Canon) -> None:
        modern = [group for group in canon.groups if group.created >= STANDARDS_ADOPTED]
        conforming = [group for group in modern if is_standard_name(group.name)]
        assert len(modern) >= 50
        assert len(conforming) / len(modern) >= 0.9
        names = {group.name for group in modern}
        for name in (
            "sec-okta-github-developer",
            "sec-okta-github-admin",
            "sec-okta-salesforce-user",
            "sec-okta-workday-user",
            "sec-share-finance-read-only",
            "sec-share-finance-write",
            "sec-share-engineering-read-only",
            "sec-share-engineering-write",
        ):
            assert name in names

    def test_older_groups_vary_in_convention(self, canon: Canon) -> None:
        older = [
            group.name
            for group in canon.groups
            if group.created < STANDARDS_ADOPTED and group.category is not Category.BUILTIN
        ]
        styles = {
            "hyphenated": any(re.fullmatch(r"[A-Za-z]+-[A-Z]+", name) for name in older),
            "underscored": any(re.fullmatch(r"[A-Za-z]+_[A-Za-z]+", name) for name in older),
            "GG_ prefix": any(name.startswith("GG_") for name in older),
            "FS- prefix": any(name.startswith("FS-") for name in older),
            "APP- prefix": any(name.startswith("APP-") for name in older),
            "Okta prefix": any(name.casefold().startswith("okta") for name in older),
            "spaces": any(" " in name for name in older),
            "Share_ prefix": any(name.startswith("Share_") for name in older),
        }
        assert all(styles.values()), styles
        for name in (
            "Finance-RW",
            "Finance_Read",
            "GG_Finance_RW",
            "FS-Finance-R",
            "Share_Engineering_Modify",
            "Engineering-FS",
            "APP-GitHub-Users",
            "Okta_GitHub_Admin",
            "GG_App_Workday",
            "Salesforce-Sales",
        ):
            assert canon.group(name).created < STANDARDS_ADOPTED

    def test_okta_appears_only_after_okta_was_adopted(self, canon: Canon) -> None:
        for group in canon.groups:
            if "okta" in group.name.casefold():
                assert group.created >= OKTA_ADOPTED, group.name
        transitional = [g for g in canon.groups if g.era is Era.TRANSITIONAL]
        assert any("okta" in g.name.casefold() for g in transitional)
        assert any("okta" not in g.name.casefold() for g in transitional), (
            "the transitional era had AD conventions beside Okta's"
        )

    def test_legacy_application_groups_survive_beside_their_replacements(
        self, canon: Canon
    ) -> None:
        on_snapshot = {group.name for group in canon.groups if group.exists_on(SNAPSHOT)}
        for legacy, modern in (
            ("APP-GitHub-Users", "sec-okta-github-developer"),
            ("GG_App_Workday", "sec-okta-workday-user"),
            ("Salesforce-Sales", "sec-okta-salesforce-user"),
            ("Finance-RW", "sec-share-finance-write"),
        ):
            assert {legacy, modern} <= on_snapshot


class TestTheHierarchy:
    def test_nested_membership_exists_and_has_no_cycle(self, canon: Canon) -> None:
        depths = canon.nesting_depths(SNAPSHOT)  # raises on a cycle
        assert sum(1 for depth in depths.values() if depth >= 3) >= 20
        assert max(depths.values()) <= 7, "the risk engine walks at most eight levels"

    def test_the_six_level_chain(self, canon: Canon) -> None:
        person = canon.one("golden:deep-chain")
        chain = [
            "ENG-Payments-Oncall",
            "ENG-Payments",
            "Engineering-Backend",
            "Engineering",
            "Engineering-FS",
            "Share_Engineering_Modify",
        ]
        edges = set(canon.memberships_on(SNAPSHOT))
        assert (chain[0], person.employee_id) in edges
        for member, parent in itertools.pairwise(chain):
            assert (parent, member) in edges, (parent, member)

    def test_duplicate_routes_to_one_group(self, canon: Canon) -> None:
        """An accountant in FIN-Close-Team reaches GG_Finance_RW twice."""
        edges = set(canon.memberships_on(SNAPSHOT))
        closers = [member for group, member in edges if group == "FIN-Close-Team"]
        assert closers
        assert ("GG_Finance_RW", "FIN-Close-Team") in edges
        assert ("GG_Finance_RW", "Finance-RW") in edges
        assert ("Finance-RW", "Finance-Team") in edges
        assert ("Finance-Team", "FIN-Accounting") in edges

    def test_ownerless_and_orphaned_owner_groups_exist(self, canon: Canon) -> None:
        legacy = [
            g
            for g in canon.groups
            if g.era in (Era.LEGACY, Era.TEAM) and g.category is not Category.BUILTIN
        ]
        assert any(group.owner_id is None for group in legacy)
        by_id = canon.employees_by_id
        assert any(group.owner_id and not by_id[group.owner_id].is_active for group in legacy)
        standard = [g for g in canon.groups if g.era is Era.STANDARD]
        assert all(group.owner_id and by_id[group.owner_id].is_active for group in standard)

    def test_the_empty_project_group_stays_empty(self, canon: Canon) -> None:
        for day in (dt.date(2026, 9, 3), dt.date(2026, 9, 17), SNAPSHOT):
            assert not [edge for edge in canon.memberships_on(day) if edge[0] == "Proj-Zephyr-RW"]


class TestTheSharedWorld:
    """The canon is the pinned ``synthetic-enterprise`` projection, read locally and verified."""

    def test_the_lock_pins_one_snapshot_and_projection(self) -> None:
        lock = vendor.lock()
        assert lock["repository"] == "40ozs/synthetic-enterprise"
        assert re.fullmatch(r"[0-9a-f]{40}", lock["commit"])
        assert lock["projection"] == "adg@0.4.0"
        assert lock["contract_version"] == "0.2.0"
        assert lock["dataset"] == "synthetic-enterprise-world@2.2.0"  # B18, OQ-B01-12
        vendor.verify()

    def test_an_edited_projection_file_is_refused(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        copy = tmp_path / "synthetic-enterprise"
        shutil.copytree(vendor.VENDOR_DIR, copy)
        monkeypatch.setattr(vendor, "VENDOR_DIR", copy)
        monkeypatch.setattr(vendor, "LOCK_PATH", copy / "SYNTHETIC_ENTERPRISE.lock")
        for cached in (vendor.lock, vendor.verify, vendor.records):
            cached.cache_clear()
        try:
            vendor.verify()  # the untouched copy verifies
            vendor.verify.cache_clear()
            target = copy / vendor.lock()["snapshot"] / "projections" / "adg" / "hosts.jsonl"
            target.write_text(target.read_text(encoding="utf-8") + "\n", encoding="utf-8")
            with pytest.raises(vendor.VendorError, match=r"hosts\.jsonl"):
                vendor.verify()
        finally:
            for cached in (vendor.lock, vendor.verify, vendor.records):
                cached.cache_clear()

    def test_reading_the_canon_needs_no_network(self) -> None:
        for module in (canon_module, vendor):
            source = Path(str(module.__file__)).read_text(encoding="utf-8")
            for forbidden in ("urllib", "http", "socket", "requests", "github.com/"):
                assert forbidden not in source.replace("https://", ""), (module, forbidden)

    def test_the_estate_is_adgs_directory_catalogue(self, canon: Canon) -> None:
        groups = vendor.records("groups.jsonl")
        # 521 -> 509 at dataset 2.1.0: OGWA's 12 case-only duplicates of ADG groups are those
        # groups (SYNTH-CROSSAPP-01, D-XA-01); ADG's catalogue below is unchanged.
        assert len(groups) == 509
        assert len(canon.groups) == sum(1 for g in groups if g["legacy_name"]) == 206
        assert len(canon.employees) == len(vendor.records("employees.jsonl")) == 2440
        assert len(canon.nesting) == 192
        assert len(canon.memberships_on(SNAPSHOT)) == 4273

    def test_legacy_spellings_are_draw_keys_only(self, canon: Canon) -> None:
        assert legacy_key("GP-00874") == "NM-00874"
        assert legacy_key("sec-share-finance-write") == "sg-share-finance-write"
        assert legacy_key("GP-ENG-FS01") == "NM-ENG-FS01"
        assert legacy_key("Finance-RW") == "Finance-RW"
        assert draw_key(r"\\GP-ACQ-FS01\Brindlewood-Analytics") == r"\\NM-ACQ-FS01\Lumen-Analytics"
        assert draw_key("Brindlewood-Models/Archive") == "Lumen-Models/Archive"
        manifest = MANIFEST_PATH.read_text(encoding="utf-8")
        for legacy in ("NM-", "sg-share-", "sg-okta-", "nullmeridian", "Lumen", "NULLMERIDIAN"):
            assert legacy not in manifest, legacy


# --- B15: shared synthetic-enterprise interoperability (plan §2 ADG steps 5-7) --------------

#: The instant both SE's header and ADG's generation g3 record (design §6.1 item 2).
SHARED_SCAN_AT = "2026-10-01T02:00:00Z"


def _kind(canonical_id: str) -> str:
    return canonical_id.split("_", 1)[0]


class TestB15HeldSet:
    """Design §3.2 (CD-B15-2): what ADG's loader keeps equals the held rule over the files."""

    def test_what_adg_loads_is_the_held_rule(self, canon: Canon) -> None:
        loaded = {
            canon_module._ORGANIZATION["canonical_id"],
            canon_module._DIRECTORY["canonical_id"],
            *(person.canonical_id for person in canon.employees),
            *(person.account_canonical_id for person in canon.employees),
            *(group.canonical_id for group in canon.groups),
            *(edge.canonical_id for edge in canon.nesting),
            *(link.canonical_id for link in canon.links),
            *(department.canonical_id for department in DEPARTMENTS),
            *(team.canonical_id for department in DEPARTMENTS for team in department.teams),
        }
        host_id = {host["name"]: host["canonical_id"] for host in vendor.records("hosts.jsonl")}
        loaded |= {host_id[server.name] for server in SERVERS}

        # The index rule, written over the raw vendored records (design §3.2, ADG row).
        [organization] = vendor.records("organization.jsonl")
        [directory] = vendor.records("directory.jsonl")
        catalogue = {g["canonical_id"] for g in vendor.records("groups.jsonl") if g["legacy_name"]}
        units = vendor.records("org_units.jsonl")
        departments = {u["canonical_id"] for u in units if u["unit_type"] == "department"}
        rule = {organization["canonical_id"], directory["canonical_id"], *catalogue, *departments}
        rule |= {u["canonical_id"] for u in units if u["parent_canonical_id"] in departments}
        for person in vendor.records("employees.jsonl"):
            rule |= {person["canonical_id"], person["account_canonical_id"]}
        rule |= {
            h["canonical_id"] for h in vendor.records("hosts.jsonl") if h["role"] == "file_server"
        }
        rule |= {
            m["canonical_id"]
            for m in vendor.records("memberships.jsonl")
            if m["member_kind"] == "group"
            and m["group_canonical_id"] in catalogue
            and m["member_canonical_id"] in catalogue
        }

        # B18 (adg@0.4.0): every links.jsonl record is held as a rel_ record (both ends kept;
        # the far end is referenced, not held, so it is not added to the set).
        rule |= {link["canonical_id"] for link in vendor.records("links.jsonl")}

        assert loaded == rule
        assert len(rule) == 5390
        assert Counter(_kind(i) for i in rule) == {
            "per": 2440,
            "acc": 2440,
            "grp": 206,
            "ou": 75,
            "hst": 33,
            "rel": 194,
            "sys": 1,
            "org": 1,
        }

    def test_the_pair_index_covers_only_held_records(self, canon: Canon) -> None:
        pairs = canon_module.recorded_pairs()
        paired = {cid for found in pairs.values() for _, cid in found}
        accounts = {person.account_canonical_id for person in canon.employees}
        groups = {group.canonical_id for group in canon.groups}
        hosts = {
            h["canonical_id"] for h in vendor.records("hosts.jsonl") if h["role"] == "file_server"
        }
        assert paired == accounts | groups | hosts
        assert all(len(found) == 1 for found in pairs.values())  # 0 ambiguous pairs on 2.1.0
        assert all(value for _, value in pairs)  # no null SID: the 303 sid-null groups are out
        domain_controller = next(
            h for h in vendor.records("hosts.jsonl") if h["role"] != "file_server"
        )
        assert ("host", domain_controller["name"]) not in pairs


class TestB18Links:
    """B18 (adg@0.4.0): ``links.jsonl`` is held as ``rel_`` records, far end referenced only."""

    JOURNEY: ClassVar[dict[str, tuple[str, str, str, str]]] = {
        "rel_82PHTQ2PNSD6": ("ownership", "per_5D61066400NP", "acc_QKTDGTPJ50NB", "account"),
        "rel_3QQS4HDX0MK5": (
            "access_assignment",
            "acc_W0BMJ2RAXYAS",
            "app_7GQ9216MQ7X2",
            "application",
        ),
    }

    @staticmethod
    def _held(canon: Canon) -> set[str]:
        return {
            *(p.canonical_id for p in canon.employees),
            *(p.account_canonical_id for p in canon.employees),
            *(g.canonical_id for g in canon.groups),
        }

    def test_the_two_journey_links_are_held_with_both_ends(self, canon: Canon) -> None:
        assert {
            link.canonical_id: (link.kind, link.from_id, link.to_id, link.to_kind)
            for link in canon.links
        } == self.JOURNEY
        held = self._held(canon)
        assert all(link.from_id in held and link.to_id not in held for link in canon.links)

    def test_the_far_end_is_referenced_never_held(self, canon: Canon) -> None:
        pairs = canon_module.recorded_pairs()
        paired = {cid for found in pairs.values() for _, cid in found}
        far = {link.to_id for link in canon.links}
        assert far and not far & paired
        # No held projection record names a far end: only links.jsonl does.
        for name in ("employees", "groups", "hosts", "memberships", "org_units"):
            text = (vendor.projection_dir() / f"{name}.jsonl").read_text(encoding="utf-8")
            assert not any(end in text for end in far), name

    @pytest.mark.parametrize(
        ("change", "message"),
        [
            ({"to_canonical_id": "acc_W0BMJ2RAXYAS"}, "to end not"),  # far end is held
            ({"from_canonical_id": "acc_QKTDGTPJ50NB"}, "from end must be held"),  # not held
            ({"canonical_id": "grp_AAAAAAAAAAAA"}, "from end must be held"),  # not a rel_
        ],
    )
    def test_a_link_that_breaks_the_rule_is_refused(
        self, monkeypatch: pytest.MonkeyPatch, change: dict[str, str], message: str
    ) -> None:
        real = vendor.records

        def records(name: str) -> tuple[dict[str, Any], ...]:
            rows = real(name)
            if name == "links.jsonl":
                return ({**rows[0], **change}, *rows[1:])
            return rows

        monkeypatch.setattr(vendor, "records", records)
        with pytest.raises(vendor.VendorError, match=message):
            build_canon.__wrapped__()


class TestB15Clock:
    """Design §6.1 item 2 (CD-B15-12): the scan instants SE's header and ADG both model."""

    @staticmethod
    def _observed() -> list[tuple[str, str, str, str]]:
        names = {host["canonical_id"]: host["name"] for host in vendor.records("hosts.jsonl")}
        return sorted(
            (item["at"], names[host], item["behaviour"], item["reason"])
            for item in vendor.header()["observations"]
            if item["scenario"] == "gp-adg-scan-history"
            for host in item["scope"]
        )

    def test_the_two_shared_observations_are_generation_g3(self) -> None:
        shared = [row for row in self._observed() if row[0] == SHARED_SCAN_AT]
        assert shared == [
            (SHARED_SCAN_AT, "GP-FS-03", "failed", "host_unreachable"),
            (SHARED_SCAN_AT, "GP-MIG-FS01", "partial", "access_denied on a restricted folder"),
        ]
        g3 = GENERATIONS_BY_KEY["g3"]
        assert g3.started_at == dt.datetime.fromisoformat(SHARED_SCAN_AT)
        transcripts = next(
            runs for generation, runs in build_generations() if generation.key == "g3"
        )
        incomplete = {
            run.collector_host: (run.status, {error["code"] for error in run.completion["errors"]})
            for run in transcripts
            if run.collector == "ntfs" and run.status != "succeeded"
        }
        # Exactly the hosts SE observes at that instant, with the same outcome and reason.
        assert incomplete == {
            "GP-FS-03": ("failed", {"host_unreachable"}),
            "GP-MIG-FS01": ("partial", {"access_denied"}),
        }

    def test_the_g1_difference_is_pinned_as_the_t8_limitation(self) -> None:
        """SE observes GP-SEC-FS01 failing on 09-02; ADG's g1 models it on 09-03. No date moves
        (D-30 R9): a change on either side fails here and is noticed."""
        [early] = [row for row in self._observed() if row[0] != SHARED_SCAN_AT]
        assert early == ("2026-09-02T02:00:00Z", "GP-SEC-FS01", "failed", "access_denied")
        g1 = GENERATIONS_BY_KEY["g1"]
        assert set(g1.ntfs_failed) == {"GP-SEC-FS01"}
        assert g1.ntfs_failed["GP-SEC-FS01"].code == "access_denied"
        assert FIRST_SCAN == g1.day == dt.date(2026, 9, 3)
        assert g1.started_at - dt.datetime.fromisoformat(early[0]) == dt.timedelta(days=1)


class TestB15Lock:
    """Design §8 (CD-B15-11): the in-app lock assertions."""

    def test_commit_holds_the_bytes_and_manifest_source_commit_is_the_generator(self) -> None:
        lock = vendor.lock()
        assert lock["commit"] == "f010f1a9863fa3e67b1b393f5020b609f85692aa"  # SE integration
        assert lock["manifest_source_commit"] == vendor.manifest()["source"]["commit"]
        assert lock["manifest_source_commit"] == "0042aa477bd43189eb9aed3fecbf7b695571399b"
        assert lock["commit"] != lock["manifest_source_commit"]

    @pytest.mark.parametrize(
        ("field", "value", "message"),
        [
            ("commit", "E279D384E0B3D2A63C1BAC816760B01CB1564049", "40 lowercase hex"),
            ("commit", "e279d38", "40 lowercase hex"),
            ("commit", None, "40 lowercase hex"),
            ("manifest_source_commit", "e279d384e0b3d2a63c1bac816760b01cb1564049", "source.commit"),
            ("manifest_source_commit", None, "source.commit"),
        ],
    )
    def test_a_wrong_lock_is_refused(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
        field: str,
        value: str | None,
        message: str,
    ) -> None:
        copy = tmp_path / "synthetic-enterprise"
        shutil.copytree(vendor.VENDOR_DIR, copy)
        lock_path = copy / "SYNTHETIC_ENTERPRISE.lock"
        document = json.loads(lock_path.read_text(encoding="utf-8"))
        if value is None:
            del document[field]
        else:
            document[field] = value
        lock_path.write_text(json.dumps(document), encoding="utf-8")
        monkeypatch.setattr(vendor, "VENDOR_DIR", copy)
        monkeypatch.setattr(vendor, "LOCK_PATH", lock_path)
        for cached in (vendor.lock, vendor.verify, vendor.records):
            cached.cache_clear()
        try:
            with pytest.raises(vendor.VendorError, match=message):
                vendor.verify()
        finally:
            for cached in (vendor.lock, vendor.verify, vendor.records):
                cached.cache_clear()

    def test_the_vendor_script_writes_the_committed_lock_with_lf_only(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """Review F5: re-running the script over the same snapshot reproduces the committed lock
        byte for byte, LF only, on every platform."""
        import importlib.util

        path = REPOSITORY / "scripts" / "vendor-synthetic-enterprise.py"
        spec = importlib.util.spec_from_file_location("vendor_script", path)
        assert spec is not None and spec.loader is not None
        script = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(script)
        lock = vendor.lock()
        source = tmp_path / "synthetic-enterprise"
        shutil.copytree(vendor.snapshot_dir(), source / "snapshots" / lock["snapshot"])
        # A clean checkout at the pinned commit, without running git.
        answers = {"status": "", "rev-parse": lock["commit"]}
        monkeypatch.setattr(script, "_git", lambda _source, command, *_: answers[command])
        monkeypatch.setattr(script, "VENDOR_DIR", tmp_path / "out")
        # Review cda594e-1: a text write that leaves the newline to the platform writes CRLF on
        # Windows but LF on Linux, so give it Windows' default here and the test fails anywhere.
        real_open = io.open

        def crlf_by_default(
            file: Any,
            mode: str = "r",
            buffering: int = -1,
            encoding: str | None = None,
            errors: str | None = None,
            newline: str | None = None,
            closefd: bool = True,
            opener: Any = None,
        ) -> Any:
            if newline is None and "b" not in mode and any(flag in mode for flag in "wax+"):
                newline = "\r\n"
            return real_open(file, mode, buffering, encoding, errors, newline, closefd, opener)

        monkeypatch.setattr(io, "open", crlf_by_default)  # pathlib's write_text and open
        monkeypatch.setattr(builtins, "open", crlf_by_default)

        script.vendor(source, lock["snapshot"])

        written = (tmp_path / "out" / "SYNTHETIC_ENTERPRISE.lock").read_bytes()
        assert b"\r" not in written
        assert written == vendor.LOCK_PATH.read_bytes()
