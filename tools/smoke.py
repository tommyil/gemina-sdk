#!/usr/bin/env python3
"""Per-language build + live smoke checks.

Driven by ``config/smoke.json``: each language lists ordered steps; each step
is a command run inside the language's package directory, either natively or
inside a pinned Docker image (so contributors don't need every toolchain
installed). The final step of every language runs that SDK's ``smoke``
program, which calls ``GET /v1/retrieval/status`` against ``GEMINA_BASE_URL``
with ``GEMINA_API_KEY`` and asserts a 200-shaped, typed response.

Opt-in paid scenarios upload a document and spend credits, so they never run
unless their flag is set to exactly ``1`` (use a staging key with credits). Leave
a flag unset (or empty) to skip its scenario; any other value, ``0`` and
``false`` included, is an error before any step runs. A language runs the
scenarios its ``config/smoke.json`` entry lists under ``scenarios``:

    GEMINA_SMOKE_ADD_ON=1          add-on           upload, then add a second type to it
    GEMINA_SMOKE_TWO_TYPES=1       two-types        one file, invoice_headers + invoice_line_items
    GEMINA_SMOKE_URL_UPLOAD=1      url-upload       the sample invoice by its public URL
    GEMINA_SMOKE_MODEL_TYPE=1      model-type       one file with model type velox
    GEMINA_SMOKE_HEBREW_FILENAME=1 hebrew-filename  the sample under a Hebrew name, through
                                                    processDocument and FileTag; the stored
                                                    filename must be that name exactly
    GEMINA_SMOKE_SUBMIT_ONLY=1     submit-only      submitDocument, then the generated result read
    GEMINA_SMOKE_RESUME_NO_FILE=1  resume-no-file   the generated resume call with no file

``resume-no-file`` also needs an accepted sample tutorial attempt bound to the
key: its id in ``GEMINA_SMOKE_RESUME_ATTEMPT`` and the correlation id its
first submit returned in ``GEMINA_SMOKE_RESUME_CORRELATION``. The resume must
return exactly that correlation id. Without both, the run stops before any
step. Resuming a completed attempt changes nothing, so one seed serves every
run.

The file scenarios upload ``testdata/sample-invoice-1.png`` (the backend's
versioned invoice sample); each smoke checks its SHA-256 before using it. A
scenario that ran prints ``scenario <name>: OK``; a language whose output
lacks that line for a requested scenario fails, so a run that skipped one is
never reported green. A requested scenario that no selected language offers
stops the run before any step.

Variables are forwarded into Docker steps by name only (``-e NAME``), so the
API key never appears in a printed command.

Usage:
    export GEMINA_BASE_URL=... GEMINA_API_KEY=...
    python tools/smoke.py                  # all languages
    python tools/smoke.py --lang python    # one language
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
CONFIG = REPO_ROOT / "config" / "smoke.json"

# Opt-in scenario flag -> the scenario name its smoke reports when it ran.
SCENARIO_FLAGS = {
    "GEMINA_SMOKE_ADD_ON": "add-on",
    "GEMINA_SMOKE_TWO_TYPES": "two-types",
    "GEMINA_SMOKE_URL_UPLOAD": "url-upload",
    "GEMINA_SMOKE_MODEL_TYPE": "model-type",
    "GEMINA_SMOKE_HEBREW_FILENAME": "hebrew-filename",
    "GEMINA_SMOKE_SUBMIT_ONLY": "submit-only",
    "GEMINA_SMOKE_RESUME_NO_FILE": "resume-no-file",
}

# The seeded attempt resume-no-file resumes; both must be set to run it.
RESUME_INPUTS = ("GEMINA_SMOKE_RESUME_ATTEMPT", "GEMINA_SMOKE_RESUME_CORRELATION")

# Environment forwarded into smoke programs (and Docker steps).
FORWARDED_ENV = ("GEMINA_BASE_URL", "GEMINA_API_KEY", *SCENARIO_FLAGS, *RESUME_INPUTS)

# The line a smoke prints once a scenario's assertions have all passed.
SCENARIO_OK_LINE = re.compile(r"^scenario ([a-z-]+): OK$", re.MULTILINE)


class StepFailed(Exception):
    """A smoke step exited non-zero. Carries no command line (it may be logged)."""


def build_step_command(step: dict, cwd: Path) -> tuple[list[str], Path]:
    """Return the argv and working directory for ``step``.

    Docker steps forward each set variable as a bare ``-e NAME``: Docker reads
    the value from its own environment (inherited from this process), so no
    value is ever part of the argv that ``run_step`` prints.
    """
    cmd = step["cmd"]
    if not step.get("docker_image"):
        return cmd, cwd
    docker_cmd = [
        "docker", "run", "--rm",
        "--user", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{REPO_ROOT}:/work", "-w", f"/work/{cwd.relative_to(REPO_ROOT)}",
    ]
    # Toolchains write caches to HOME; give them a writable one.
    docker_cmd += ["-e", "HOME=/tmp"]
    for var in FORWARDED_ENV:
        if os.environ.get(var):
            docker_cmd += ["-e", var]
    return docker_cmd + [step["docker_image"]] + cmd, REPO_ROOT


def run_step(lang: str, step: dict, cwd: Path) -> str:
    """Run one step, streaming its output, and return that output."""
    cmd, run_cwd = build_step_command(step, cwd)
    print(f"[{lang}] +", shlex.join(cmd), flush=True)
    output = []
    with subprocess.Popen(
        cmd, cwd=run_cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, encoding="utf-8", errors="replace",
    ) as proc:
        for line in proc.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
            output.append(line)
    if proc.returncode != 0:
        raise StepFailed(f"step exited with status {proc.returncode}")
    return "".join(output)


def requested_scenarios() -> list[str]:
    """Scenario names whose opt-in flag is exactly ``1``, in ``SCENARIO_FLAGS`` order."""
    return [name for flag, name in SCENARIO_FLAGS.items() if os.environ.get(flag) == "1"]


def invalid_scenario_flags() -> list[str]:
    """Scenario flags set to a value other than ``1`` (``0`` and ``false`` included)."""
    return [flag for flag in SCENARIO_FLAGS if os.environ.get(flag, "") not in ("", "1")]


def missing_resume_inputs(requested: list[str]) -> list[str]:
    """The unset ``RESUME_INPUTS`` when ``resume-no-file`` is requested."""
    if "resume-no-file" not in requested:
        return []
    return [var for var in RESUME_INPUTS if not os.environ.get(var)]


def missing_scenarios(output: str, expected: list[str]) -> list[str]:
    """The expected scenarios that ``output`` never reported as OK."""
    ran = set(SCENARIO_OK_LINE.findall(output))
    return [name for name in expected if name not in ran]


def unoffered_scenarios(requested: list[str], entries: list[dict]) -> list[str]:
    """The requested scenarios that none of the given language entries list."""
    offered = {name for entry in entries for name in entry.get("scenarios", [])}
    return [name for name in requested if name not in offered]


def load_config() -> dict:
    cfg = json.loads(CONFIG.read_text())
    known = set(SCENARIO_FLAGS.values())
    for lang, entry in cfg.items():
        unknown = set(entry.get("scenarios", [])) - known
        if unknown:
            sys.exit(f"{CONFIG}: {lang} lists unknown scenario(s) {', '.join(sorted(unknown))}; "
                     f"known: {', '.join(sorted(known))}")
    return cfg


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--lang", action="append", help="limit to specific language(s)")
    args = parser.parse_args()

    if not os.environ.get("GEMINA_BASE_URL") or not os.environ.get("GEMINA_API_KEY"):
        sys.exit("set GEMINA_BASE_URL and GEMINA_API_KEY (the live smoke call needs them)")

    cfg = load_config()
    selected = args.lang or list(cfg)
    unknown = [lang for lang in selected if lang not in cfg]
    if unknown:
        sys.exit(f"unknown language(s) {', '.join(map(repr, unknown))}; known: {', '.join(cfg)}")
    invalid = invalid_scenario_flags()
    if invalid:
        # Name the flags, never their values: a mistyped value could be a secret.
        sys.exit(f"scenario flags take exactly 1 to enable (unset to disable): {', '.join(invalid)}")
    requested = requested_scenarios()
    missing_inputs = missing_resume_inputs(requested)
    if missing_inputs:
        # Names only, like the flags above.
        sys.exit(f"resume-no-file needs the seeded attempt; set {', '.join(missing_inputs)}")
    unoffered = unoffered_scenarios(requested, [cfg[lang] for lang in selected])
    if unoffered:
        sys.exit(f"requested scenario(s) {', '.join(unoffered)} not in the smoke of any selected "
                 f"language ({', '.join(selected)}); nothing would run them")
    failures = []
    for lang in selected:
        cwd = REPO_ROOT / cfg[lang]["cwd"]
        declared = cfg[lang].get("scenarios", [])
        expected = [name for name in requested if name in declared]
        not_offered = [name for name in requested if name not in declared]
        if not_offered:
            print(f"[{lang}] not in this language's smoke: {', '.join(not_offered)}")
        try:
            output = "".join(run_step(lang, step, cwd) for step in cfg[lang]["steps"])
        except StepFailed as exc:
            print(f"[{lang}] FAILED: {exc}", file=sys.stderr)
            failures.append(lang)
            continue
        missing = missing_scenarios(output, expected)
        if missing:
            print(f"[{lang}] FAILED: requested scenario(s) did not report OK: {', '.join(missing)}",
                  file=sys.stderr)
            failures.append(lang)
            continue
        ran = f" (scenarios: {', '.join(expected)})" if expected else ""
        print(f"[{lang}] OK{ran}")

    if failures:
        print(f"\nsmoke failures: {', '.join(failures)}", file=sys.stderr)
        return 1
    print("\nall smokes green")
    return 0


if __name__ == "__main__":
    sys.exit(main())
