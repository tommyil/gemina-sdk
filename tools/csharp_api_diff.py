#!/usr/bin/env python3
"""Diff the public C# API of Gemina.Sdk between a git ref and the working tree.

A release-gate check for C# changes that alter public signatures (0.18.0's
``PurgeReason``, for one): builds ``Gemina.Sdk`` at ``--base`` (in a temporary
``git worktree``) and in this working tree, in the .NET 8 SDK image, dumps each
assembly's public surface with ``tools/csharp_api_dump`` (metadata only;
nothing in the assembly runs), and prints every member whose signature was
removed, added or changed.

With ``--expect FILE`` (one member key per line, e.g.
``Gemina.Sdk.Model.ExtractionMetaOutDTO::get_PurgeReason``; ``#`` starts a
comment) it exits 1 unless the differing members are exactly those.

The container runs as root, because the .NET CLI's first-run NuGet migration
fails without it on some hosts, and hands every file it wrote back to the
invoking user.

Usage:
    python tools/csharp_api_diff.py --base v0.17.2 [--expect FILE] [--workdir DIR]
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
DOTNET_IMAGE = "mcr.microsoft.com/dotnet/sdk:8.0"
LIBRARY = "sdks/csharp/src/Gemina.Sdk/Gemina.Sdk.csproj"
DUMPER = "tools/csharp_api_dump/ApiDump.csproj"

# Runs inside the container: /src is this working tree, /base the worktree at
# --base, /work the output directory. Each tree's library is built with its
# package references copied next to it, so the dumper can resolve them.
CONTAINER_SCRIPT = """
set -e
trap 'chown -R "$OWNER" /src/sdks/csharp /src/tools/csharp_api_dump /base/sdks/csharp /work' EXIT
dotnet build "/src/$DUMPER" -c Release -nologo -v q -o /work/dumper
for tree in base current; do
  root=/src; [ "$tree" = base ] && root=/base
  dotnet build "$root/$LIBRARY" -c Release -nologo -v q -p:CopyLocalLockFileAssemblies=true -o "/work/$tree-bin"
  dotnet /work/dumper/ApiDump.dll "/work/$tree-bin/Gemina.Sdk.dll" "/work/$tree-bin" > "/work/$tree.api"
done
"""


def run(cmd: list[str]) -> None:
    print("+", " ".join(cmd), file=sys.stderr)
    subprocess.run(cmd, check=True)


def build_and_dump(base: str, workdir: Path) -> tuple[Path, Path]:
    """Return the API dumps of ``base`` and of the working tree."""
    tree = workdir / "base-tree"
    run(["git", "-C", str(REPO_ROOT), "worktree", "add", "--detach", str(tree), base])
    try:
        run([
            "docker", "run", "--rm", "-u", "0",
            "-e", "DOTNET_CLI_TELEMETRY_OPTOUT=1", "-e", "DOTNET_NOLOGO=1",
            "-e", f"OWNER={os.getuid()}:{os.getgid()}",
            "-e", f"LIBRARY={LIBRARY}", "-e", f"DUMPER={DUMPER}",
            "-v", f"{REPO_ROOT}:/src", "-v", f"{tree}:/base", "-v", f"{workdir}:/work",
            DOTNET_IMAGE, "sh", "-c", CONTAINER_SCRIPT,
        ])
    finally:
        # The worktree is only a build input; never leave it registered.
        run(["git", "-C", str(REPO_ROOT), "worktree", "remove", "--force", str(tree)])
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


def read_expected(path: Path) -> set[str]:
    keys = set()
    for line in path.read_text().splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            keys.add(line)
    return keys


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", required=True, help="git ref to compare against, e.g. v0.17.2")
    parser.add_argument("--expect", type=Path, help="allowlist: the member keys that must differ, and no others")
    parser.add_argument("--workdir", type=Path, help="where builds and dumps go (default: a new temporary directory)")
    args = parser.parse_args()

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

    if args.expect is None:
        return 0
    expected = read_expected(args.expect)
    unexpected = sorted(changes.keys() - expected)
    missing = sorted(expected - changes.keys())
    for key in unexpected:
        print(f"NOT ALLOWED: {key}", file=sys.stderr)
    for key in missing:
        print(f"EXPECTED BUT UNCHANGED: {key}", file=sys.stderr)
    if unexpected or missing:
        return 1
    print(f"\nmatches the allowlist {args.expect} exactly")
    return 0


if __name__ == "__main__":
    sys.exit(main())
