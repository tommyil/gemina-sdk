"""Tests for the C# API release gate in tools/csharp_api_diff.py (stdlib only;
nothing here runs Docker or .NET).

Run: python -m unittest discover -s tools -p 'test_*.py'
"""

from __future__ import annotations

import io
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import csharp_api_diff  # noqa: E402

CTOR = "Gemina.Sdk.GeminaException::.ctor"
OLD_CTOR = f"{CTOR}(System.String message, System.Exception innerException) public"
NEW_CTOR = f"{CTOR}(System.String message, System.Int32 httpStatus, System.String responseBody, System.Exception innerException) public"


class AllowlistTest(unittest.TestCase):
    def check(self, base: dict, current: dict, allowlist: str) -> tuple[list[str], list[str]]:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "allow.txt")
            path.write_text(allowlist)
            expected = csharp_api_diff.read_expected(path)
        return csharp_api_diff.mismatches(csharp_api_diff.diff(base, current), expected)

    def test_an_allowlisted_overload_does_not_cover_a_removed_one(self) -> None:
        # Regression: entries were member keys, so a removed constructor passed
        # under the key of the overload added next to it.
        unexpected, missing = self.check({CTOR: {OLD_CTOR}}, {CTOR: {NEW_CTOR}}, f"+ {NEW_CTOR}\n")
        self.assertEqual((unexpected, missing), ([f"- {OLD_CTOR}"], []))

    def test_an_addition_next_to_the_kept_overload_matches_its_entry(self) -> None:
        unexpected, missing = self.check({CTOR: {OLD_CTOR}}, {CTOR: {OLD_CTOR, NEW_CTOR}}, f"+ {NEW_CTOR}\n")
        self.assertEqual((unexpected, missing), ([], []))

    def test_a_changed_signature_needs_both_its_lines(self) -> None:
        unexpected, missing = self.check(
            {CTOR: {OLD_CTOR}}, {CTOR: {NEW_CTOR}}, f"# changed\n\n  - {OLD_CTOR}\n  + {NEW_CTOR}\n"
        )
        self.assertEqual((unexpected, missing), ([], []))

    def test_an_allowed_entry_that_did_not_change_is_reported(self) -> None:
        unexpected, missing = self.check({CTOR: {OLD_CTOR}}, {CTOR: {OLD_CTOR}}, f"+ {NEW_CTOR}\n")
        self.assertEqual((unexpected, missing), ([], [f"+ {NEW_CTOR}"]))

    def test_a_line_that_is_not_an_entry_is_an_error(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "allow.txt")
            path.write_text(f"{CTOR}\n")  # the old key-only format
            with self.assertRaisesRegex(ValueError, r"allow\.txt:1: expected"):
                csharp_api_diff.read_expected(path)

    def test_the_released_allowlists_parse(self) -> None:
        for path in sorted((csharp_api_diff.REPO_ROOT / "tools" / "csharp_api_allowlist").glob("*.txt")):
            with self.subTest(path.name):
                self.assertTrue(csharp_api_diff.read_expected(path))


def empty_tar() -> bytes:
    buffer = io.BytesIO()
    tarfile.open(fileobj=buffer, mode="w").close()
    return buffer.getvalue()


def git_repo(root: Path) -> Path:
    """A repository at ``root`` with ``sdks/csharp/src/A.cs`` and the dumper
    directory committed and tagged ``base``; returns the library directory."""
    library = root / "sdks" / "csharp" / "src"
    library.mkdir(parents=True)
    (root / "tools" / "csharp_api_dump").mkdir(parents=True)
    (root / "tools" / "csharp_api_dump" / "Program.cs").write_text("dumper")
    (library / "A.cs").write_text("released")
    git = ["git", "-C", str(root), "-c", "user.name=t", "-c", "user.email=t@example.test"]
    subprocess.run(git[:3] + ["init", "-q"], check=True)
    subprocess.run(git + ["add", "."], check=True)
    subprocess.run(git + ["commit", "-q", "-m", "base"], check=True)
    subprocess.run(git + ["tag", "base"], check=True)
    return library


class FakeDocker:
    """Stands in for ``subprocess.run``: ``git archive`` gets an empty tar,
    and ``docker run`` records its command and the files staged in its mount,
    then writes the two dumps there as the container would."""

    def __init__(self) -> None:
        self.commands: list[list[str]] = []
        self.staged: list[list[str]] = []

    def __call__(self, cmd, **kwargs):
        self.commands.append(list(cmd))
        if cmd[0] == "docker":
            build = Path(self.mounts()[-1].removesuffix(":/work"))
            self.staged.append(sorted(str(path.relative_to(build)) for path in build.rglob("*")))
            for dump in ("base.api", "current.api"):
                (build / dump).write_text(f"{dump}\tsignature\n")
        return subprocess.CompletedProcess(cmd, 0, stdout=empty_tar() if "archive" in cmd else None)

    def mounts(self) -> list[str]:
        return [
            cmd[i + 1] for cmd in self.commands if cmd[0] == "docker" for i, arg in enumerate(cmd) if arg == "-v"
        ]


class BuildIsolationTest(unittest.TestCase):
    def test_the_container_sees_and_hands_back_only_a_build_directory_outside_the_workdir(self) -> None:
        # Regression: the checkout and the whole --workdir were mounted and
        # chowned, so the root container changed files it never created. Then
        # the build directory was made inside --workdir and kept there.
        docker = FakeDocker()
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            csharp_api_diff.subprocess, "run", side_effect=docker
        ):
            workdir = Path(directory)
            (workdir / "unrelated.txt").write_text("not the tool's")
            dumps = csharp_api_diff.build_and_dump("v0.17.2", workdir)

            self.assertEqual(dumps, (workdir / "base.api", workdir / "current.api"))
            self.assertEqual(sorted(path.name for path in workdir.iterdir()), ["base.api", "current.api", "unrelated.txt"])
            self.assertEqual(dumps[0].read_text(), "base.api\tsignature\n")

        (mount,) = docker.mounts()
        build = Path(mount.removesuffix(":/work"))
        self.assertFalse(build.is_relative_to(workdir))
        self.assertFalse(build.is_relative_to(csharp_api_diff.REPO_ROOT))
        self.assertFalse(build.exists())
        (container,) = [cmd for cmd in docker.commands if cmd[0] == "docker"]
        self.assertIn("""trap 'chown -R "$OWNER" /work' EXIT""", container[-1])
        self.assertEqual(container[-1].count("chown"), 1)

    def test_a_failed_build_removes_its_build_directory_and_writes_no_dumps(self) -> None:
        docker = FakeDocker()

        def failing(cmd, **kwargs):
            docker(cmd, **kwargs)
            if cmd[0] == "docker":
                raise subprocess.CalledProcessError(1, cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout=empty_tar())

        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            csharp_api_diff.subprocess, "run", side_effect=failing
        ):
            workdir = Path(directory)
            with self.assertRaises(subprocess.CalledProcessError):
                csharp_api_diff.build_and_dump("v0.17.2", workdir)

            self.assertEqual(list(workdir.iterdir()), [])
        (mount,) = docker.mounts()
        self.assertFalse(Path(mount.removesuffix(":/work")).exists())

    def test_a_second_run_in_the_same_in_source_workdir_stages_what_the_first_did(self) -> None:
        # Regression: each run left its build directory in --workdir, and with
        # --workdir inside sdks/csharp the next run copied it into its own
        # build, where the library's compile glob could pick up its sources.
        docker = FakeDocker()
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            csharp_api_diff.subprocess, "run", side_effect=docker
        ):
            repo = Path(directory, "repo")
            library = git_repo(repo)
            workdir = library / "Gemina.Sdk" / "api-diff"
            workdir.mkdir(parents=True)
            with mock.patch.object(csharp_api_diff, "REPO_ROOT", repo):
                csharp_api_diff.build_and_dump("base", workdir)
                csharp_api_diff.build_and_dump("base", workdir)

            self.assertEqual(sorted(path.name for path in workdir.iterdir()), ["base.api", "current.api"])
        first, second = docker.staged
        self.assertEqual(first, second)
        self.assertFalse([path for path in first if path.endswith(csharp_api_diff.DUMPS)])

    def test_staging_copies_the_working_tree_without_build_output_and_the_base_from_git(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo, build = Path(directory, "repo"), Path(directory, "build")
            library = git_repo(repo)
            (library / "A.cs").write_text("working")
            for output in ("bin", "obj"):
                (library / output).mkdir()
                (library / output / "Gemina.Sdk.dll").write_text("stale")

            csharp_api_diff.stage_sources(repo, "base", build, Path(directory, "workdir"))

            current = build / "current" / "sdks" / "csharp" / "src"
            self.assertEqual((current / "A.cs").read_text(), "working")
            self.assertFalse((current / "bin").exists())
            self.assertFalse((current / "obj").exists())
            self.assertEqual((build / "current" / "tools" / "csharp_api_dump" / "Program.cs").read_text(), "dumper")
            self.assertEqual((build / "base" / "sdks" / "csharp" / "src" / "A.cs").read_text(), "released")
            self.assertFalse((build / "base" / "tools").exists())

    def test_staging_skips_the_dumps_in_a_workdir_inside_the_sources(self) -> None:
        # With --workdir inside sdks/csharp, an earlier run's dumps there stay
        # out of the build (the copy once walked into the build directory it
        # was filling there, and failed).
        with tempfile.TemporaryDirectory() as directory:
            repo, build = Path(directory, "repo"), Path(directory, "build")
            git_repo(repo)
            workdir = repo / "sdks" / "csharp" / ".api-diff"
            workdir.mkdir()
            for dump in csharp_api_diff.DUMPS:
                (workdir / dump).write_text("an earlier run's dump")

            csharp_api_diff.stage_sources(repo, "base", build, workdir)

            current = build / "current" / "sdks" / "csharp"
            self.assertEqual((current / "src" / "A.cs").read_text(), "released")
            self.assertEqual(list((current / ".api-diff").iterdir()), [])

    def test_a_workdir_that_is_a_source_directory_is_staged_without_its_dumps(self) -> None:
        # Regression: the whole --workdir was left out of the build, so
        # --workdir sdks/csharp/src/Gemina.Sdk/Helpers dropped the helper
        # sources the generated client needs.
        with tempfile.TemporaryDirectory() as directory:
            repo, build = Path(directory, "repo"), Path(directory, "build")
            library = git_repo(repo)
            workdir = library / "Helpers"
            workdir.mkdir()
            (workdir / "MediaTypeResolver.cs").write_text("internal static class MediaTypeResolver { }")
            (workdir / "base.api").write_text("an earlier run's dump")

            csharp_api_diff.stage_sources(repo, "base", build, workdir)

            staged = build / "current" / "sdks" / "csharp" / "src" / "Helpers"
            self.assertEqual(sorted(path.name for path in staged.iterdir()), ["MediaTypeResolver.cs"])
            self.assertEqual(
                (staged / "MediaTypeResolver.cs").read_text(), "internal static class MediaTypeResolver { }"
            )


if __name__ == "__main__":
    unittest.main()
