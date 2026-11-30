#!/usr/bin/env python3
"""Diff the public C# API of Gemina.Sdk between a git ref and the working tree.

A release-gate check for C# changes that alter public signatures (0.18.0's
``PurgeReason``, for one): builds ``Gemina.Sdk`` at ``--base`` and in this
working tree, in the .NET 8 SDK image, dumps each assembly's public surface
with ``tools/csharp_api_dump`` (metadata only; nothing in the assembly runs),
and prints every signature removed (``-``) or added (``+``), by member.

With ``--expect FILE`` it exits 1 unless the removed and added signatures are
exactly the file's. Each entry is one line, ``- <signature>`` or
``+ <signature>``, as the diff prints it; a changed member has both lines, and
an addition only its ``+`` line, so an allowlisted new overload can't hide a
removed one. Lines starting with ``#`` are comments.

The builds never touch this checkout: the sources are copied into a new
temporary directory outside it (the working tree's ``sdks/csharp`` and
``tools/csharp_api_dump`` without ``bin/``, ``obj/`` or the two API dumps in
``--workdir``; ``sdks/csharp`` at ``--base`` from ``git archive``), and only
that directory is mounted. The container runs as root, because the .NET CLI's
first-run NuGet migration fails without it on some hosts, and hands that
directory back to the invoking user; it is removed when the run ends. ``--workdir`` receives
only the two API dumps, ``base.api`` and ``current.api``, replacing an earlier
run's.

Usage:
    python tools/csharp_api_diff.py --base v0.17.2 [--expect FILE] [--workdir DIR]
"""

from __future__ import annotations

import argparse
import io
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
DOTNET_IMAGE = "mcr.microsoft.com/dotnet/sdk:8.0"
LIBRARY = "sdks/csharp/src/Gemina.Sdk/Gemina.Sdk.csproj"
DUMPER = "tools/csharp_api_dump/ApiDump.csproj"
# What the builds read from the working tree.
SOURCES = ("sdks/csharp", "tools/csharp_api_dump")
# The API dumps a run writes to --workdir.
DUMPS = ("base.api", "current.api")

# Runs inside the container: /work is the staging directory, holding the
# working tree's sources in current/ and --base's in base/. Each tree's library
# is built with its package references copied next to it, so the dumper can
# resolve them. Everything the container writes is under /work.
CONTAINER_SCRIPT = """
set -e
trap 'chown -R "$OWNER" /work' EXIT
dotnet build "/work/current/$DUMPER" -c Release -nologo -v q -o /work/dumper
for tree in base current; do
  dotnet build "/work/$tree/$LIBRARY" -c Release -nologo -v q -p:CopyLocalLockFileAssemblies=true -o "/work/$tree-bin"
  dotnet /work/dumper/ApiDump.dll "/work/$tree-bin/Gemina.Sdk.dll" "/work/$tree-bin" > "/work/$tree.api"
done
"""


def run(cmd: list[str]) -> None:
    print("+", " ".join(cmd), file=sys.stderr)
    subprocess.run(cmd, check=True)


def stage_sources(repo: Path, base: str, build: Path, workdir: Path) -> None:
    """Copy the build inputs into ``build``: ``repo``'s working-tree
    ``SOURCES`` (without ``bin/`` and ``obj/``) into ``current/``, and
    ``sdks/csharp`` at ``base`` into ``base/``.

    ``workdir`` may lie inside a source (``--workdir sdks/csharp/.api-diff``,
    or a source directory itself), so the copy skips an earlier run's
    ``DUMPS`` there and nothing else: whatever else ``workdir`` holds is
    staged like any other source.
    """
    workdir = workdir.resolve()

    def skipped(directory: str, names: list[str]) -> set[str]:
        in_workdir = Path(directory).resolve() == workdir
        return {name for name in names if name in ("bin", "obj") or (in_workdir and name in DUMPS)}

    for source in SOURCES:
        shutil.copytree(repo / source, build / "current" / source, ignore=skipped)
    archive = subprocess.run(
        ["git", "-C", str(repo), "archive", "--format=tar", base, "sdks/csharp"],
        check=True,
        stdout=subprocess.PIPE,
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        tar.extractall(build / "base", filter="data")


def build_and_dump(base: str, workdir: Path) -> tuple[Path, Path]:
    """Return the API dumps of ``base`` and of the working tree, copied into
    ``workdir`` from a build in a new temporary directory, which is removed."""
    build = Path(tempfile.mkdtemp(prefix="csharp-api-build-"))
    try:
        stage_sources(REPO_ROOT, base, build, workdir)
        run([
            "docker", "run", "--rm", "-u", "0",
            "-e", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "-e", "DOTNET_NOLOGO=1",
            "-e", f"OWNER={os.getuid()}:{os.getgid()}",
            "-e", f"LIBRARY={LIBRARY}", "-e", f"DUMPER={DUMPER}",
            "-v", f"{build}:/work",
            DOTNET_IMAGE, "sh", "-c", CONTAINER_SCRIPT,
        ])
        for dump in DUMPS:
            shutil.copyfile(build / dump, workdir / dump)
    finally:
        shutil.rmtree(build)
    return workdir / "base.api", workdir / "current.api"


def read_dump(path: Path) -> dict[str, set[str]]:
    """Signatures by member key (overloads share a key)."""
    members: dict[str, set[str]] = {}
    for line in path.read_text().splitlines():
        key, signature = line.split("\t", 1)
        members.setdefault(key, set()).add(signature)
    return members


def diff(base: dict[str, set[str]], current: dict[str, set[str]]) -> dict[str, tuple[set[str], set[str]]]:
    """Removed and added signatures, by key, for every key whose signatures differ."""
    changes = {}
    for key in sorted(base.keys() | current.keys()):
        removed = base.get(key, set()) - current.get(key, set())
        added = current.get(key, set()) - base.get(key, set())
        if removed or added:
            changes[key] = (removed, added)
    return changes


def entries(changes: dict[str, tuple[set[str], set[str]]]) -> set[str]:
    """Every removed (``- <signature>``) and added (``+ <signature>``) signature."""
    found = set()
    for removed, added in changes.values():
        found.update(f"- {signature}" for signature in removed)
        found.update(f"+ {signature}" for signature in added)
    return found


def read_expected(path: Path) -> set[str]:
    """The allowlist's entries; a line that is not a comment or an entry is an error."""
    expected = set()
    for number, line in enumerate(path.read_text().splitlines(), start=1):
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if not line.startswith(("- ", "+ ")):
            raise ValueError(f"{path}:{number}: expected '- <signature>' or '+ <signature>', got {line!r}")
        expected.add(line)
    return expected


def mismatches(
    changes: dict[str, tuple[set[str], set[str]]], expected: set[str]
) -> tuple[list[str], list[str]]:
    """The entries that differ but aren't allowed, and those allowed that don't differ."""
    found = entries(changes)
    return sorted(found - expected), sorted(expected - found)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", required=True, help="git ref to compare against, e.g. v0.17.2")
    parser.add_argument("--expect", type=Path, help="allowlist: the signatures that must differ, and no others")
    parser.add_argument("--workdir", type=Path, help="where the two API dumps go (default: a new temporary directory)")
    args = parser.parse_args()

    expected = read_expected(args.expect) if args.expect is not None else None
    workdir = (args.workdir or Path(tempfile.mkdtemp(prefix="csharp-api-diff-"))).resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    base_dump, current_dump = build_and_dump(args.base, workdir)
    changes = diff(read_dump(base_dump), read_dump(current_dump))

    print(f"public C# API, {args.base} -> working tree: {len(changes)} member(s) differ")
    for key, (removed, added) in changes.items():
        kind = "changed" if removed and added else "removed" if removed else "added"
        print(f"\n{kind}: {key}")
        for signature in sorted(removed):
            print(f"  - {signature}")
        for signature in sorted(added):
            print(f"  + {signature}")

    if expected is None:
        return 0
    unexpected, missing = mismatches(changes, expected)
    for entry in unexpected:
        print(f"NOT ALLOWED: {entry}", file=sys.stderr)
    for entry in missing:
        print(f"EXPECTED BUT UNCHANGED: {entry}", file=sys.stderr)
    if unexpected or missing:
        return 1
    print(f"\nmatches the allowlist {args.expect} exactly")
    return 0


if __name__ == "__main__":
    sys.exit(main())
