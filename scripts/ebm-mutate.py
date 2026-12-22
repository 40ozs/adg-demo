"""Mutation runner for the B17 lane (review m4): apply one edit, run the named tests, expect a
failure, restore the original bytes.

    backend/.venv/Scripts/python scripts/ebm-mutate.py [list.json] [id-prefix ...]

The list defaults to ``docs/ebm/B17-mutations.json``. Each entry has an ``id``, a ``file``
(relative to the repository root), the ``tests`` to run, and either ``old``/``new`` (the
``old`` text must occur exactly once) or ``json_delete`` (a key path removed from a JSON
file). ``kind`` is ``pytest`` (default, run in ``backend``) or ``vitest`` (run in
``frontend``). With ``"regenerate": true`` the OpenAPI documents are rewritten with
``python -m app.contracts.openapi`` after the edit, as a developer would commit it, so a
declaration mutation cannot be caught by snapshot freshness alone; both documents are
restored afterwards. A mutation is CAUGHT when the tests fail, SURVIVED when they pass. The
process exits non-zero if any mutation survived or had a bad anchor.
"""

from __future__ import annotations

import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
PYTHON = (
    ROOT / "backend" / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")
)
DOCUMENTS = [ROOT / "docs/contracts/v1/openapi.json", ROOT / "docs/contracts/v1/openapi.demo.json"]


def _mutated(path: pathlib.Path, entry: dict) -> str | None:
    text = path.read_bytes().decode("utf-8")
    if "json_delete" in entry:
        document = json.loads(text)
        *parents, last = entry["json_delete"]
        node = document
        for key in parents:
            node = node[key]
        del node[last]
        return json.dumps(document, indent=2, ensure_ascii=False) + "\n"
    return text.replace(entry["old"], entry["new"], 1) if text.count(entry["old"]) == 1 else None


def _run(entry: dict) -> tuple[int, str]:
    if entry.get("kind", "pytest") == "pytest":
        command = [
            str(PYTHON),
            "-m",
            "pytest",
            "-q",
            "-x",
            "-p",
            "no:cacheprovider",
            *entry["tests"],
        ]
        cwd = ROOT / "backend"
    else:
        vitest = (
            ROOT
            / "frontend/node_modules/.bin"
            / ("vitest.cmd" if sys.platform == "win32" else "vitest")
        )
        command = [str(vitest), "run", *entry["tests"]]
        cwd = ROOT / "frontend"
    run = subprocess.run(
        command,
        cwd=cwd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=sys.platform == "win32" and entry.get("kind") == "vitest",
    )
    lines = [
        line
        for line in (run.stdout + run.stderr).splitlines()
        if any(word in line for word in ("failed", "passed", "error", "Tests "))
    ]
    tail = re.sub(r"\x1b?\[[0-9;]*m", "", lines[-1])[:120] if lines else ""
    return run.returncode, tail.encode("ascii", "replace").decode()


def main(arguments: list[str]) -> int:
    listing = ROOT / "docs/ebm/B17-mutations.json"
    if arguments and arguments[0].endswith(".json"):
        listing, arguments = pathlib.Path(arguments[0]), arguments[1:]
    entries = [
        entry
        for entry in json.loads(listing.read_text(encoding="utf-8"))
        if not arguments or any(entry["id"].startswith(prefix) for prefix in arguments)
    ]
    verdicts: dict[str, str] = {}
    for entry in entries:
        path = ROOT / entry["file"]
        saved = {p: p.read_bytes() for p in {path, *(DOCUMENTS if entry.get("regenerate") else [])}}
        mutated = _mutated(path, entry)
        if mutated is None:
            verdicts[entry["id"]] = "BAD-ANCHOR"
            print(entry["id"], "BAD-ANCHOR", flush=True)
            continue
        try:
            path.write_bytes(mutated.encode("utf-8"))
            if entry.get("regenerate"):
                subprocess.run(
                    [str(PYTHON), "-m", "app.contracts.openapi"],
                    cwd=ROOT / "backend",
                    capture_output=True,
                    check=False,
                )
            code, tail = _run(entry)
        finally:
            for saved_path, original in saved.items():
                saved_path.write_bytes(original)
        verdicts[entry["id"]] = "CAUGHT" if code != 0 else "SURVIVED"
        print(entry["id"], verdicts[entry["id"]], "|", tail, flush=True)
    caught = sum(verdict == "CAUGHT" for verdict in verdicts.values())
    print(f"caught {caught} of {len(verdicts)}")
    return 0 if caught == len(verdicts) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
