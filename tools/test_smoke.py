"""Tests for tools/smoke.py (stdlib only).

Run: python -m unittest discover -s tools -p 'test_*.py'
"""

from __future__ import annotations

import io
import os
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


class RunStepTest(unittest.TestCase):
    def test_printed_command_and_failure_carry_no_key(self) -> None:
        """Regression: a failed step used to print CalledProcessError, command and key included."""
        step = {"cmd": [sys.executable, "-c", "print('scenario two-types: OK'); raise SystemExit(3)"]}
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"GEMINA_API_KEY": FAKE_KEY}), redirect_stdout(out):
            with self.assertRaises(smoke.StepFailed) as caught:
                smoke.run_step("python", step, smoke.REPO_ROOT)
        self.assertEqual(str(caught.exception), "step exited with status 3")
        self.assertNotIn(FAKE_KEY, out.getvalue())

    def test_returns_the_step_output(self) -> None:
        step = {"cmd": [sys.executable, "-c", "print('scenario url-upload: OK')"]}
        with redirect_stdout(io.StringIO()):
            output = smoke.run_step("python", step, smoke.REPO_ROOT)
        self.assertEqual(output, "scenario url-upload: OK\n")


class ScenarioTest(unittest.TestCase):
    def test_requested_scenarios_follow_the_flags(self) -> None:
        with mock.patch.dict(os.environ, {"GEMINA_SMOKE_URL_UPLOAD": "1", "GEMINA_SMOKE_ADD_ON": "1"}, clear=True):
            self.assertEqual(smoke.requested_scenarios(), ["add-on", "url-upload"])

    def test_a_requested_scenario_without_its_ok_line_is_missing(self) -> None:
        output = "two-types: uploading ...\nscenario two-types: OK\nurl-upload: submitting ...\n"
        self.assertEqual(smoke.missing_scenarios(output, ["two-types", "url-upload"]), ["url-upload"])

    def test_the_ok_line_must_be_a_whole_line(self) -> None:
        output = "FAIL: expected 'scenario two-types: OK' to be printed\n"
        self.assertEqual(smoke.missing_scenarios(output, ["two-types"]), ["two-types"])

    def test_every_language_declares_known_scenarios(self) -> None:
        cfg = smoke.load_config()
        self.assertTrue(all("scenarios" in entry for entry in cfg.values()))


if __name__ == "__main__":
    unittest.main()
