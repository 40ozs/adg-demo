#!/usr/bin/env python3
"""Local dependency gate: check an app's package-lock.json against ci/dep-advisories.json.

Why this exists. ADG's and AO's generated CI audit nothing - ADG's frontend dependencies have never been checked by
any EBM gate - and `npm audit` cannot fill the gap, because it POSTs the dependency graph to the registry's audit
endpoint and external audit submission is not authorized. This gate reads the committed lockfile and a committed
advisory record, needs no network at all, and classifies every hit the way the owner's D-02 requires: development /
build-time / optional / shipped runtime.

    python3 dep_audit.py --app csw --lock frontend/package-lock.json [--advisories ci/dep-advisories.json] [--out x.json]

It FAILS CLOSED, which is the whole point of a gate that replaces a scan. A lockfile that is missing, unreadable,
empty or carries no packages is a FAIL, never a clean pass; an advisory file with no advisories is a FAIL; and the
report always states how many packages were actually examined, so "clean" can be told apart from "did not run".

Exit 0 = no vulnerable copy resolved. Exit 1 = at least one, or the gate could not run.
"""
import argparse, io, json, re, sys
from pathlib import Path

VERSION = re.compile(r"^(\d+)\.(\d+)\.(\d+)(?:[-+](.*))?$")


def parse(v):
    """(major, minor, patch, is_release) - shortcut: prerelease identifiers are not ordered among themselves,
    only sorted below their release. Upgrade if an advisory range ever ends at a prerelease."""
    m = VERSION.match(v)
    if not m:
        raise ValueError(f"not a plain semver version: {v!r}")
    return (int(m[1]), int(m[2]), int(m[3]), m[4] is None)


def satisfies(version, constraint):
    op, _, bound = constraint.partition(" ") if " " in constraint else (constraint[:2], "", constraint[2:])
    op = constraint[:2] if constraint[:2] in (">=", "<=", "==") else constraint[:1]
    bound = constraint[len(op):]
    a, b = parse(version), parse(bound)
    # a prerelease of the bound sorts below it: 8.3.0-beta.1 is NOT >= 8.3.0
    cmp = (a[:3] > b[:3]) - (a[:3] < b[:3]) or (a[3] > b[3]) - (a[3] < b[3])
    return {">=": cmp >= 0, "<=": cmp <= 0, ">": cmp > 0, "<": cmp < 0, "==": cmp == 0}[op]


def classify(entry):
    """D-02's classification, from what the lockfile actually records - and only that.

    A lockfile flag is not a statement about what ships. ADG's `semver` is flagged `devOptional` and nevertheless
    appears in its `.next/standalone` output (48 files, measured 2026-12-18), because a Next build traces whatever
    `sharp` needs. So `devOptional` is reported as POSSIBLY SHIPPED rather than as development, and settling it needs
    the built tree, not the lockfile.
    """
    if entry.get("dev"):
        return "development"
    if entry.get("optional"):
        return "optional (survives --omit=dev)"
    if entry.get("devOptional"):
        return "development or optional per the lockfile - MAY STILL SHIP, check the build output"
    return "shipped runtime or build-time"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app", required=True)
    ap.add_argument("--lock", required=True)
    ap.add_argument("--advisories", default=str(Path(__file__).resolve().parents[1] / "dep-advisories.json"))
    ap.add_argument("--out")
    a = ap.parse_args()

    problems, findings, examined = [], [], 0
    try:
        adv = json.loads(io.open(a.advisories, encoding="utf-8").read())["advisories"]
    except Exception as e:
        adv = []
        problems.append(f"the advisory record {a.advisories} could not be read: {e}")
    if not adv:
        problems.append("the advisory record lists no advisories: this gate cannot report clean on an empty record")

    packages = {}
    try:
        packages = json.loads(io.open(a.lock, encoding="utf-8").read()).get("packages") or {}
    except Exception as e:
        problems.append(f"the lockfile {a.lock} could not be read: {e}")
    if not packages:
        problems.append(f"the lockfile {a.lock} resolves no packages: a skipped or empty scan is not a clean scan")

    by_name, third_party = {}, 0
    for path, entry in packages.items():
        name = entry.get("name") or path.rpartition("node_modules/")[2]
        if not name or not entry.get("version"):
            continue
        examined += 1
        if path:                       # "" is the project's own root entry, not a dependency
            third_party += 1
        by_name.setdefault(name, []).append((path, entry))

    for v in adv:
        for path, entry in by_name.get(v["package"], []):
            version = entry["version"]
            try:
                hit = any(all(satisfies(version, c) for c in rng) for rng in v["vulnerable"])
            except ValueError as e:
                problems.append(f"{path}: {e}")
                continue
            if hit:
                findings.append({"advisory": v["id"], "aliases": v.get("aliases", []), "package": v["package"],
                                 "version": version, "path": path, "severity": v["severity"],
                                 "classification": classify(entry), "patched": v["patched"]})

    # Fail closed on a lockfile that parses but yields nothing to examine - a truncated or half-written file, or a
    # schema in which `version` has moved. `packages` being non-empty is not enough: what matters is that versions
    # were read.
    if packages and not examined:
        problems.append(f"the lockfile {a.lock} has {len(packages)} entries but none carries a name and a version: "
                        f"nothing was examined, which is not a clean scan")
    # A lockfile holding only its own root entry examines 1 package and would otherwise read clean (re-review of
    # 2026-12-18). A dependency scan that saw no dependency did not scan.
    elif packages and not third_party:
        problems.append(f"the lockfile {a.lock} resolves no third-party package - only its own root entry - so "
                        f"nothing was scanned")

    report = {"check": "dep-audit", "app": a.app, "lock": a.lock, "advisories": a.advisories,
              "advisories_checked": [v["id"] for v in adv], "packages_examined": examined,
              "third_party_packages": third_party,
              "verdict": "FAIL" if (problems or findings) else "PASS",
              "problems": problems, "findings": sorted(findings, key=lambda f: (f["advisory"], f["path"]))}
    text = json.dumps(report, indent=1) + "\n"
    if a.out:
        Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        io.open(a.out, "w", encoding="utf-8", newline="\n").write(text)
    sys.stdout.write(text)
    return 1 if report["verdict"] == "FAIL" else 0


if __name__ == "__main__":
    sys.exit(main())
