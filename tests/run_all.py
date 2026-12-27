"""Run every Home Organizer test suite and print one line per suite.

    python tests/run_all.py            # all suites
    python tests/run_all.py cards db   # only suites whose name contains a word

Each test_*.mjs runs under Node against a jsdom page (tests/node_modules) and
each test_*.py under this Python. A suite passes when it exits 0 and prints no
FAIL line. Exit status: 0 all passed, 1 a suite failed, 2 a prerequisite is
missing (see tests/README.md).

[ADDED v2026.12.27 | 2026-12-27] Purpose: the regression suites live in the
repository, so they are not lost with a temporary folder. They are not in
the release zip: release.yml packs custom_components/home_organizer only.
"""
import os
import pathlib
import shutil
import subprocess
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent


def find_node():
    for candidate in (os.environ.get("NODE"), shutil.which("node"),
                      r"C:\Program Files\nodejs\node.exe"):
        if candidate and pathlib.Path(candidate).is_file():
            return candidate
    return None


def main(words):
    suites = sorted(HERE.glob("test_*.mjs")) + sorted(HERE.glob("test_*.py"))
    if words:
        suites = [s for s in suites if any(w in s.stem for w in words)]
    node = find_node()
    if any(s.suffix == ".mjs" for s in suites):
        if not node:
            print("Node.js not found: install it, or set NODE to node's full path.")
            return 2
        if not (HERE / "node_modules" / "jsdom" / "package.json").is_file():
            print("jsdom missing: run  npm install --prefix tests")
            return 2
    pylib = str(HERE / ".pylib")
    env = dict(os.environ, PYTHONIOENCODING="utf-8",
               PYTHONPATH=os.pathsep.join(
                   p for p in (pylib, os.environ.get("PYTHONPATH")) if p),
               # Importing database.py must not leave __pycache__ inside the
               # integration: the project gate reports that as a shipped
               # development artifact.
               PYTHONDONTWRITEBYTECODE="1")
    failed = 0
    for s in suites:
        cmd = [node, s.name] if s.suffix == ".mjs" else [sys.executable, s.name]
        start = time.monotonic()
        try:
            r = subprocess.run(cmd, cwd=HERE, env=env, capture_output=True,
                               text=True, encoding="utf-8", errors="replace",
                               timeout=600)
            out, code = r.stdout + r.stderr, r.returncode
        except subprocess.TimeoutExpired:
            out, code = "timed out after 600 s", -1
        lines = out.splitlines()
        passes = sum(1 for x in lines if x.startswith("PASS"))
        fails = [x for x in lines if x.startswith("FAIL")]
        ok = code == 0 and not fails
        failed += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {s.stem:<28} {passes:>3} passed, "
              f"{len(fails)} failed  ({time.monotonic() - start:.1f} s)")
        if not ok:
            for x in (fails or lines[-15:]):
                print("       " + x)
    print(f"{len(suites)} suites, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
