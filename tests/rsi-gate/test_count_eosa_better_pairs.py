"""Unit tests for examples/rsi-gate/count_eosa_better_pairs.py."""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[2] / "examples" / "rsi-gate" / "count_eosa_better_pairs.py"


def load_module(fake_main):
    """Import count_eosa_better_pairs.py with a stubbed eosa.cli.main module."""
    eosa_pkg = types.ModuleType("eosa")
    eosa_cli = types.ModuleType("eosa.cli")
    eosa_main = types.ModuleType("eosa.cli.main")
    eosa_main.main = fake_main
    eosa_pkg.cli = eosa_cli
    eosa_cli.main = eosa_main
    with mock.patch.dict(
        sys.modules,
        {"eosa": eosa_pkg, "eosa.cli": eosa_cli, "eosa.cli.main": eosa_main},
    ):
        spec = importlib.util.spec_from_file_location("count_eosa_better_pairs_test", SCRIPT)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module


class CountEosaBetterPairsTest(unittest.TestCase):
    def test_passes_gate_flag_when_eosa_supports_it(self) -> None:
        calls: list[list[str]] = []

        def fake_main(argv: list[str]) -> int:
            calls.append(argv)
            if argv == ["statistics-ledger", "--help"]:
                print("usage: eosa statistics-ledger [--for-self-improvement-gate]")
                return 0
            print(json.dumps({"goals": [{"goal": "compare_versions", "finding": "no_harm_found", "codes": []}]}))
            return 0

        module = load_module(fake_main)
        self.assertTrue(module.supports_gate_flag())
        self.assertIn(
            "--for-self-improvement-gate",
            module.synthesis_arguments("ledger.json", "policy.json"),
        )
        self.assertNotIn(
            "--for-self-improvement-gate",
            module.synthesis_arguments(
                "ledger.json",
                "policy.json",
                policy_schema="statistics_synthesis_policy.v4",
            ),
        )
        with tempfile.TemporaryDirectory() as folder:
            result = module.finding(Path(folder), "{}", 0.1)
        self.assertEqual(result, "no_harm_found")
        self.assertIn("--for-self-improvement-gate", calls[-1])

    def test_omits_gate_flag_for_eosa_006(self) -> None:
        calls: list[list[str]] = []

        def fake_main(argv: list[str]) -> int:
            calls.append(argv)
            if argv == ["statistics-ledger", "--help"]:
                print("usage: eosa statistics-ledger --ledger LEDGER --policy POLICY")
                return 0
            print(json.dumps({"goals": [{"goal": "compare_versions", "finding": "undetermined", "codes": []}]}))
            return 0

        module = load_module(fake_main)
        self.assertFalse(module.supports_gate_flag())
        self.assertNotIn(
            "--for-self-improvement-gate",
            module.synthesis_arguments("ledger.json", "policy.json"),
        )
        with tempfile.TemporaryDirectory() as folder:
            result = module.finding(Path(folder), "{}", 0.1)
        self.assertEqual(result, "undetermined")
        self.assertNotIn("--for-self-improvement-gate", calls[-1])

    def test_supports_gate_flag_fails_closed_on_exceptions_and_boolean_exit(self) -> None:
        for exc in (RuntimeError("help crashed"), OSError("broken pipe"), TimeoutError("timed out")):
            def raising_main(argv: list[str], error: Exception = exc) -> int:
                raise error

            module = load_module(raising_main)
            self.assertFalse(module.supports_gate_flag())

        def bool_exit_main(argv: list[str]) -> int:
            print("usage: eosa statistics-ledger [--for-self-improvement-gate]")
            raise SystemExit(False)

        self.assertFalse(load_module(bool_exit_main).supports_gate_flag())

        for code in (0, None):
            def clean_exit_main(argv: list[str], exit_code: object = code) -> int:
                print("usage: eosa statistics-ledger [--for-self-improvement-gate]")
                raise SystemExit(exit_code)

            self.assertTrue(load_module(clean_exit_main).supports_gate_flag())


if __name__ == "__main__":
    unittest.main()
