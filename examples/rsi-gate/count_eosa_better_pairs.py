"""Count the Eosa columns of the tables "How many better pairs a pass needs" again.

The tables are in docs/RSI_GATE_CONTRACT.md. Run this file with the Python that has Eosa:

    /tmp/eosa-count/bin/python examples/rsi-gate/count_eosa_better_pairs.py

Each pair is synthetic. The file calls the entry point of the command `eosa` with the commands that
a gate runner uses for the check of the harm margin. A refused command stops the count.
"""

import contextlib
import functools
import io
import json
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from eosa.cli.main import main

PAIRS = (12, 20, 24, 36, 50)
WORSE_PAIRS = (0, 1)
HARM_MARGINS = (0.05, 0.1, 0.2)
GATE_FLAG = "--for-self-improvement-gate"


def eosa(*arguments):
    """Run one command of Eosa and return its standard output."""
    output, errors = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
        try:
            code = main([str(argument) for argument in arguments])
        except SystemExit as stopped:
            code = stopped.code
    if code:
        raise RuntimeError(f"eosa {arguments[0]}: exit code {code}: {errors.getvalue()}")
    return output.getvalue()


@functools.cache
def supports_gate_flag():
    """Return True when the installed `eosa statistics-ledger` accepts `--for-self-improvement-gate`."""
    output, errors = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
        try:
            code = main(["statistics-ledger", "--help"])
        except SystemExit as stopped:
            code = stopped.code
        except Exception:
            return False
    return (code is None or (type(code) is int and code == 0)) and GATE_FLAG in output.getvalue()


def synthesis_arguments(ledger, policy, *, policy_schema="statistics_synthesis_policy.v1"):
    """Build `statistics-ledger` arguments, passing the gate flag for policy v1 when supported."""
    args = ["statistics-ledger", "--ledger", ledger, "--policy", policy]
    if policy_schema == "statistics_synthesis_policy.v1" and supports_gate_flag():
        args.append(GATE_FLAG)
    args.append("--json")
    return args


def write(path, content):
    path.write_text(content if isinstance(content, str) else json.dumps(content))
    return path


def make_ledger(folder, pairs, worse, better):
    """Record the results of `better` better pairs, `worse` worse pairs and equal other pairs."""
    values = [(0, 1)] * better + [(1, 0)] * worse + [(1, 1)] * (pairs - better - worse)
    cases = write(
        folder / "input.json",
        {
            "schema": "goppi_eosa.paired_binary_common_input.v1",
            "stage": "held_in",
            "split": "explore",
            "primary_repeat_index": 0,
            "additional_repeat_slots_excluded": 0,
            "cases": [
                {
                    "case_id": f"case-{index:03d}",
                    "baseline": {"status": "observed", "value": baseline},
                    "candidate": {"status": "observed", "value": candidate},
                }
                for index, (baseline, candidate) in enumerate(values)
            ],
        },
    )
    declaration = write(
        folder / "declaration.json",
        {
            "schema": "statistics_selection_input.v1",
            "goals": ["compare_versions"],
            "measurement": {"kind": "binary", "levels": None},
            "structure": {
                "arms": 2,
                "pairing": "paired_by_case",
                "unit_of_analysis": "case",
                "independent_units": True,
                "planned_inventory": True,
            },
            "counts": {
                "planned_cases": pairs,
                "complete_cases": pairs,
                "unavailable_slots": 0,
                "runs": 1,
                "judges": 1,
                "dimensions": 1,
                "agent_configs": 2,
            },
        },
    )
    # The seed and the resampling do not change the finding. Eosa refuses a number of sign
    # iterations for 12 pairs or fewer, because it counts all signs there.
    signs = ["--sign-iterations", 64] if pairs > 12 else []
    policy = eosa(
        *["statistics-paired", "--input", cases, "--make-policy", "--seed-hex", "0" * 64],
        *["--replicates", 64, *signs, "--independent-units", "--sign-flip-invariance"],
        *["--fixed-sample", "--pre-outcome-uniform-sampling", "--json"],
    )
    policy = write(folder / "paired-policy.json", policy)
    paired = eosa("statistics-paired", "--input", cases, "--policy", policy, "--json")
    bounds = eosa("statistics-bounds", "--input", cases, "--json")
    results = write(folder / "paired.json", paired), write(folder / "bounds.json", bounds)
    return eosa(
        *["statistics-ledger", "--declaration", declaration],
        *["--result", results[0], "--result", results[1], "--json"],
    )


def finding(folder, ledger, margin):
    """Give the finding of `compare_versions` for one harm margin."""
    criterion = {
        "schema": "statistics_synthesis_policy.v1",
        "compare_versions": {"harm_margin": margin},
        "violation_rate": None,
    }
    policy = write(folder / "policy.json", criterion)
    ledger = write(folder / "ledger.json", ledger)
    output = json.loads(
        eosa(*synthesis_arguments(ledger, policy, policy_schema=criterion["schema"]))
    )
    (goal,) = (goal for goal in output["goals"] if goal["goal"] == "compare_versions")
    if goal["finding"] not in ("no_harm_found", "undetermined", "harm_established"):
        raise RuntimeError(f"unexpected finding {goal['finding']}: {goal['codes']}")
    return goal["finding"]


def least_better_pairs(design):
    """Give, for each margin, the least number of better pairs with `no_harm_found`."""
    pairs, worse = design
    least = dict.fromkeys(HARM_MARGINS, "none")
    with tempfile.TemporaryDirectory(prefix="eosa-better-pairs-") as name:
        for better in range(pairs - worse + 1):
            ledger = make_ledger(Path(name), pairs, worse, better)
            for margin in HARM_MARGINS:
                if least[margin] == "none" and (
                    finding(Path(name), ledger, margin) == "no_harm_found"
                ):
                    least[margin] = better
            if "none" not in least.values():
                break
    return [pairs, *least.values()]


if __name__ == "__main__":
    print(eosa("--version").strip())
    with ProcessPoolExecutor(max_workers=4) as pool:
        for worse in WORSE_PAIRS:
            print(f"\nWorse pairs: {worse}\n")
            print("| Pairs | " + " | ".join(f"Eosa, {margin}" for margin in HARM_MARGINS) + " |")
            print("| --- " * (len(HARM_MARGINS) + 1) + "|")
            for row in pool.map(least_better_pairs, [(pairs, worse) for pairs in PAIRS]):
                print("| " + " | ".join(map(str, row)) + " |")
