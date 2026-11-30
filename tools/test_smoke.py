"""Tests for tools/smoke.py (stdlib only).

Run: python -m unittest discover -s tools -p 'test_*.py'
"""

from __future__ import annotations

import io
import os
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import smoke  # noqa: E402

FAKE_KEY = "gem_live_FAKE-KEY-must-never-be-printed"


class BuildStepCommandTest(unittest.TestCase):
    def setUp(self) -> None:
        self.cwd = smoke.REPO_ROOT / "sdks" / "python"
        self.step = {"cmd": ["sh", "-c", "python smoke/smoke.py"], "docker_image": "python:3.12-slim"}

    def test_docker_step_forwards_variables_by_name_only(self) -> None:
        """Regression: the key used to be forwarded as -e GEMINA_API_KEY=<value>."""
        env = {"GEMINA_API_KEY": FAKE_KEY, "GEMINA_BASE_URL": "https://api.staging.gemina.co",
               "GEMINA_SMOKE_TWO_TYPES": "1"}
        with mock.patch.dict(os.environ, env, clear=True):
            cmd, _ = smoke.build_step_command(self.step, self.cwd)
        self.assertFalse([arg for arg in cmd if FAKE_KEY in arg], cmd)
        self.assertFalse([arg for arg in cmd if "staging" in arg], cmd)
        pairs = list(zip(cmd, cmd[1:]))
        for var in env:
            self.assertIn(("-e", var), pairs)

    def test_unset_and_empty_variables_are_not_forwarded(self) -> None:
        with mock.patch.dict(os.environ, {"GEMINA_API_KEY": FAKE_KEY, "GEMINA_SMOKE_ADD_ON": ""}, clear=True):
            cmd, _ = smoke.build_step_command(self.step, self.cwd)
        self.assertNotIn("GEMINA_SMOKE_ADD_ON", cmd)
        self.assertNotIn("GEMINA_BASE_URL", cmd)

    def test_every_scenario_flag_is_forwarded(self) -> None:
        for flag in smoke.SCENARIO_FLAGS:
            self.assertIn(flag, smoke.FORWARDED_ENV)

    def test_resume_inputs_are_forwarded_by_name_only(self) -> None:
        env = {"GEMINA_SMOKE_RESUME_ATTEMPT": "attempt-value", "GEMINA_SMOKE_RESUME_CORRELATION": "correlation-value"}
        with mock.patch.dict(os.environ, env, clear=True):
            cmd, _ = smoke.build_step_command(self.step, self.cwd)
        pairs = list(zip(cmd, cmd[1:]))
        for var, value in env.items():
            self.assertIn(("-e", var), pairs)
            self.assertFalse([arg for arg in cmd if value in arg], cmd)


class _FailingDocker:
    """Stands in for the Docker client: records the argv it was given, prints
    one line and exits 3. Covers both subprocess.run (the harness before the
    fix) and subprocess.Popen (after), so docker is never actually invoked."""

    def __init__(self) -> None:
        self.argv: list[str] | None = None

    def run(self, cmd, **kwargs):
        self.argv = cmd
        raise subprocess.CalledProcessError(3, cmd)

    def popen(self, cmd, **kwargs):
        self.argv = cmd
        process = mock.MagicMock()
        process.__enter__.return_value = process
        process.stdout = iter(["smoke starting\n"])
        process.returncode = 3
        return process


class RunStepTest(unittest.TestCase):
    def test_printed_command_and_failure_carry_no_key(self) -> None:
        """Regression: a failed Docker step used to print -e GEMINA_API_KEY=<value>
        in its command, and again in the CalledProcessError it raised."""
        step = {"cmd": ["sh", "-c", "python smoke/smoke.py"], "docker_image": "python:3.12-slim"}
        docker = _FailingDocker()
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"GEMINA_API_KEY": FAKE_KEY}), redirect_stdout(out), \
                mock.patch.object(subprocess, "run", docker.run), \
                mock.patch.object(subprocess, "Popen", docker.popen):
            with self.assertRaises(Exception) as caught:
                smoke.run_step("python", step, smoke.REPO_ROOT / "sdks" / "python")
        printed = out.getvalue()
        self.assertIn("docker run", printed)
        self.assertNotIn(FAKE_KEY, printed)
        # The key is still forwarded, by name.
        self.assertIn(["-e", "GEMINA_API_KEY"], [docker.argv[i:i + 2] for i in range(len(docker.argv))])
        self.assertNotIn(FAKE_KEY, str(caught.exception))
        self.assertIsInstance(caught.exception, smoke.StepFailed)
        self.assertEqual(str(caught.exception), "step exited with status 3")

    def test_returns_the_step_output(self) -> None:
        step = {"cmd": [sys.executable, "-c", "print('scenario url-upload: OK')"]}
        with redirect_stdout(io.StringIO()):
            output = smoke.run_step("python", step, smoke.REPO_ROOT)
        self.assertEqual(output, "scenario url-upload: OK\n")


class ScenarioTest(unittest.TestCase):
    def test_requested_scenarios_follow_the_flags(self) -> None:
        with mock.patch.dict(os.environ, {"GEMINA_SMOKE_URL_UPLOAD": "1", "GEMINA_SMOKE_ADD_ON": "1"}, clear=True):
            self.assertEqual(smoke.requested_scenarios(), ["add-on", "url-upload"])

    def test_only_the_value_1_selects_a_scenario(self) -> None:
        """Regression: any non-empty value, 0 and false included, used to enable a paid scenario."""
        env = {"GEMINA_SMOKE_TWO_TYPES": "0", "GEMINA_SMOKE_ADD_ON": "false", "GEMINA_SMOKE_URL_UPLOAD": "1"}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(smoke.requested_scenarios(), ["url-upload"])

    def test_a_requested_scenario_without_its_ok_line_is_missing(self) -> None:
        output = "two-types: uploading ...\nscenario two-types: OK\nurl-upload: submitting ...\n"
        self.assertEqual(smoke.missing_scenarios(output, ["two-types", "url-upload"]), ["url-upload"])

    def test_the_ok_line_must_be_a_whole_line(self) -> None:
        output = "FAIL: expected 'scenario two-types: OK' to be printed\n"
        self.assertEqual(smoke.missing_scenarios(output, ["two-types"]), ["two-types"])

    def test_every_language_declares_known_scenarios(self) -> None:
        cfg = smoke.load_config()
        self.assertTrue(all("scenarios" in entry for entry in cfg.values()))

    def test_every_language_declares_the_0_18_0_scenarios(self) -> None:
        """A requested scenario passes the offered check if any selected language
        lists it, so each of the five must list these for the OK-line check to
        prove each one ran."""
        cfg = smoke.load_config()
        self.assertEqual(sorted(cfg), ["csharp", "java", "php", "python", "typescript"])
        for lang, entry in cfg.items():
            for name in ("hebrew-filename", "submit-only", "resume-no-file"):
                self.assertIn(name, entry["scenarios"], lang)

    def test_resume_inputs_are_needed_only_for_resume(self) -> None:
        with mock.patch.dict(os.environ, {"GEMINA_SMOKE_RESUME_ATTEMPT": "a"}, clear=True):
            self.assertEqual(smoke.missing_resume_inputs(["submit-only"]), [])
            self.assertEqual(smoke.missing_resume_inputs(["resume-no-file"]), ["GEMINA_SMOKE_RESUME_CORRELATION"])


class MainScenarioSelectionTest(unittest.TestCase):
    """main() with run_step stubbed: no Docker, no network."""

    ENV = {"GEMINA_BASE_URL": "http://stub", "GEMINA_API_KEY": FAKE_KEY, "GEMINA_SMOKE_MODEL_TYPE": "1"}

    def run_main(self, argv: list[str], step_output: str = "",
                 env: dict[str, str] | None = None) -> tuple[int | str | None, list[str]]:
        ran = []

        def fake_run_step(lang, step, cwd):
            ran.append(lang)
            return step_output

        with mock.patch.dict(os.environ, self.ENV if env is None else env, clear=True), \
                mock.patch.object(sys, "argv", ["smoke.py", *argv]), \
                mock.patch.object(smoke, "run_step", fake_run_step), \
                redirect_stdout(io.StringIO()), mock.patch("sys.stderr", io.StringIO()):
            try:
                code = smoke.main()
            except SystemExit as exc:
                code = exc.code
        return code, ran

    def test_a_scenario_no_selected_language_offers_fails_before_any_step(self) -> None:
        """Regression: model-type with --lang typescript ran the base smoke and reported green."""
        code, ran = self.run_main(["--lang", "typescript"])
        self.assertEqual(ran, [])
        self.assertNotIn(code, (0, None))
        self.assertIn("model-type", str(code))

    def test_a_scenario_one_selected_language_offers_runs(self) -> None:
        """Guard: model-type across all five languages runs (Java offers it)."""
        code, ran = self.run_main([], step_output="scenario model-type: OK\n")
        self.assertEqual(code, 0)
        self.assertEqual(ran, list(smoke.load_config()))

    def test_a_flag_value_other_than_1_fails_before_any_step(self) -> None:
        """Regression: GEMINA_SMOKE_TWO_TYPES=yes used to run (any non-empty value enabled it)."""
        env = {**self.ENV, "GEMINA_SMOKE_MODEL_TYPE": "", "GEMINA_SMOKE_TWO_TYPES": "yes"}
        code, ran = self.run_main([], env=env)
        self.assertEqual(ran, [])
        self.assertNotIn(code, (0, None))
        self.assertIn("GEMINA_SMOKE_TWO_TYPES", str(code))

    def test_an_invalid_flag_value_is_never_printed(self) -> None:
        """Regression: the error echoed the value, so a key pasted into a flag was printed."""
        env = {**self.ENV, "GEMINA_SMOKE_MODEL_TYPE": "", "GEMINA_SMOKE_ADD_ON": FAKE_KEY}
        code, ran = self.run_main([], env=env)
        self.assertEqual(ran, [])
        self.assertIn("GEMINA_SMOKE_ADD_ON", str(code))
        self.assertNotIn(FAKE_KEY, str(code))

    def test_resume_without_both_inputs_fails_before_any_step(self) -> None:
        """resume-no-file asserts the seeded correlation: without both inputs it
        could only fail after the other languages' paid steps had run."""
        base = {**self.ENV, "GEMINA_SMOKE_MODEL_TYPE": "", "GEMINA_SMOKE_RESUME_NO_FILE": "1"}
        for given in ({}, {"GEMINA_SMOKE_RESUME_ATTEMPT": "attempt-value"},
                      {"GEMINA_SMOKE_RESUME_CORRELATION": "correlation-value"}):
            with self.subTest(given=sorted(given)):
                code, ran = self.run_main([], env={**base, **given})
                self.assertEqual(ran, [])
                self.assertNotIn(code, (0, None))
                for var in smoke.RESUME_INPUTS:
                    self.assertEqual(var in str(code), var not in given, var)
                for value in given.values():
                    self.assertNotIn(value, str(code))

    def test_resume_with_both_inputs_runs(self) -> None:
        env = {**self.ENV, "GEMINA_SMOKE_MODEL_TYPE": "", "GEMINA_SMOKE_RESUME_NO_FILE": "1",
               "GEMINA_SMOKE_RESUME_ATTEMPT": "a", "GEMINA_SMOKE_RESUME_CORRELATION": "c"}
        code, ran = self.run_main([], step_output="scenario resume-no-file: OK\n", env=env)
        self.assertEqual(code, 0)
        self.assertEqual(ran, list(smoke.load_config()))

    def test_flags_set_to_0_or_false_run_no_paid_scenario(self) -> None:
        """Regression: 0 and false are rejected like any value other than 1, before any upload."""
        for value in ("0", "false"):
            with self.subTest(value=value):
                env = {**self.ENV, "GEMINA_SMOKE_MODEL_TYPE": value}
                code, ran = self.run_main([], env=env)
                self.assertEqual(ran, [])
                self.assertNotIn(code, (0, None))


if __name__ == "__main__":
    unittest.main()
