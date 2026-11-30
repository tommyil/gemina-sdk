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


class BuildIsolationTest(unittest.TestCase):
    def test_the_container_sees_and_hands_back_only_its_own_build_directory(self) -> None:
        # Regression: the checkout and the whole --workdir were mounted and
        # chowned, so the root container changed files it never created.
        commands: list[list[str]] = []

        def fake_run(cmd, **kwargs):
            commands.append(list(cmd))
            return subprocess.CompletedProcess(cmd, 0, stdout=empty_tar() if "archive" in cmd else None)

        with tempfile.TemporaryDirectory() as directory, mock.patch.object(
            csharp_api_diff.subprocess, "run", side_effect=fake_run
        ):
            workdir = Path(directory)
            (workdir / "unrelated.txt").write_text("not the tool's")
            base_dump, _ = csharp_api_diff.build_and_dump("v0.17.2", workdir)

        (docker,) = [cmd for cmd in commands if cmd[0] == "docker"]
        mounts = [docker[i + 1] for i, arg in enumerate(docker) if arg == "-v"]
        build = base_dump.parent
        self.assertEqual(build.parent, workdir)
        self.assertEqual(mounts, [f"{build}:/work"])
        self.assertIn("""trap 'chown -R "$OWNER" /work' EXIT""", docker[-1])
        self.assertEqual(docker[-1].count("chown"), 1)

    def test_staging_copies_the_working_tree_without_build_output_and_the_base_from_git(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo, build = Path(directory, "repo"), Path(directory, "build")
            library = repo / "sdks" / "csharp" / "src"
            library.mkdir(parents=True)
            (repo / "tools" / "csharp_api_dump").mkdir(parents=True)
            (repo / "tools" / "csharp_api_dump" / "Program.cs").write_text("dumper")
            (library / "A.cs").write_text("released")
            git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.test"]
            subprocess.run(git[:3] + ["init", "-q"], check=True)
            subprocess.run(git + ["add", "."], check=True)
            subprocess.run(git + ["commit", "-q", "-m", "base"], check=True)
            subprocess.run(git + ["tag", "base"], check=True)
            (library / "A.cs").write_text("working")
            for output in ("bin", "obj"):
                (library / output).mkdir()
                (library / output / "Gemina.Sdk.dll").write_text("stale")

            csharp_api_diff.stage_sources(repo, "base", build)

            current = build / "current" / "sdks" / "csharp" / "src"
            self.assertEqual((current / "A.cs").read_text(), "working")
            self.assertFalse((current / "bin").exists())
            self.assertFalse((current / "obj").exists())
            self.assertEqual((build / "current" / "tools" / "csharp_api_dump" / "Program.cs").read_text(), "dumper")
            self.assertEqual((build / "base" / "sdks" / "csharp" / "src" / "A.cs").read_text(), "released")
            self.assertFalse((build / "base" / "tools").exists())

    def test_staging_skips_a_build_directory_inside_the_sources(self) -> None:
        # Regression: with --workdir inside sdks/csharp, the copy of
        # sdks/csharp walked into the build directory it was filling and
        # failed before the comparison.
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory, "repo")
            library = repo / "sdks" / "csharp" / "src"
            library.mkdir(parents=True)
            (repo / "tools" / "csharp_api_dump").mkdir(parents=True)
            (library / "A.cs").write_text("working")
            git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.test"]
            subprocess.run(git[:3] + ["init", "-q"], check=True)
            subprocess.run(git + ["add", "."], check=True)
            subprocess.run(git + ["commit", "-q", "-m", "base"], check=True)
            subprocess.run(git + ["tag", "base"], check=True)
            workdir = repo / "sdks" / "csharp" / ".api-diff"
            workdir.mkdir()
            build = Path(tempfile.mkdtemp(prefix="build-", dir=workdir))

            csharp_api_diff.stage_sources(repo, "base", build)

            current = build / "current" / "sdks" / "csharp"
            self.assertEqual((current / "src" / "A.cs").read_text(), "working")
            self.assertEqual(sorted(path.name for path in (current / ".api-diff").iterdir()), [])
            self.assertEqual((build / "base" / "sdks" / "csharp" / "src" / "A.cs").read_text(), "working")


if __name__ == "__main__":
    unittest.main()
