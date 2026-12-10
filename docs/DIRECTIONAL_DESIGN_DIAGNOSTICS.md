# Directional design diagnostics

This repository tool calculates theoretical rejection probabilities for the **measurement-policy-v1
directional mid-p component**. It helps inspect how sample size, discordance and a specified effect
change that component's behavior. It does not calculate policy-v2 Tango target-improvement power,
non-inferiority power or the probability that Goppi's full gate approves a candidate.

## Run

From a development checkout with Node 26.14.0 and dependencies installed:

```sh
fnm exec --using 26.14.0 pnpm --silent measurement:diagnose \
  < examples/measurement/directional-design.json
```

The command reads one JSON request from stdin and writes one JSON result to stdout. Invalid or
oversized input exits with code 1, a generic diagnostic on stderr, and no partial result. It does not
echo rejected input. The script neither opens project evidence nor runs workloads, uses credentials
or writes artifacts. It is a development-checkout command, not an installed `goppi` CLI command or
public SDK export.

## Declare a design

```json
{
  "schema": "goppi.directional_design_request.v1",
  "designs": [
    { "planned_cases": 40, "alpha": 0.05, "discordance_probability": 0.3, "effect": 0.1 }
  ]
}
```

Every field is required; unknown fields are rejected. Designs retain their input order.

| Field | Meaning and bounds |
| --- | --- |
| `planned_cases` | 1–200 independent, identically distributed, complete primary pairs. Repeats of one case are not additional independent pairs. |
| `alpha` | Directional mid-p threshold, strictly between 0 and 0.5. |
| `discordance_probability` | Probability `q` that the two arms disagree, from 0 to 1. |
| `effect` | Candidate-minus-baseline absolute success-rate difference `delta`, between `-q` and `q`. |

At most 32 designs and 65,536 input bytes are accepted. These are computation bounds, not sample
sufficiency rules. The minimum discordance is derived from the existing policy-v1 alpha rule and
reported in the result; it is not configurable here. If it exceeds the planned sample, the component
cannot reject. At `q = 0`, both rejection probabilities are zero.

All example numbers are synthetic assumptions for demonstrating the calculation. They are not
recommended customer criteria or measurements from a workload.

## Read the result

The `goppi.directional_design_diagnostics.v1` result carries its scope, assumptions and limitations,
plus explicit false confirmation, merge and revert authority. Each `diagnostics` entry includes:

| Field | Interpretation |
| --- | --- |
| `design` | The validated input design. |
| `minimum_discordance` | Existing alpha-derived eligibility floor. |
| `null_rejection_probability` | Modeled false-positive probability when the effect is zero, at the specified discordance probability. |
| `alternative_rejection_probability` | Modeled probability this component rejects the null at the specified effect. It need not reject for a negative effect because the test is directional. |
| `probability_below_minimum_discordance` | Probability there are too few discordant pairs for the component. Such outcomes count as non-rejections in both probabilities above. |

For the supplied example, results rounded to percentages are:

| Pairs | Assumed effect | Null rejection | Alternative rejection |
| ---: | ---: | ---: | ---: |
| 20 | 0 | 3.47% | 3.47% |
| 40 | 0.1 | 4.57% | 29.69% |
| 100 | 0.1 | 4.98% | 57.91% |

All three use `q = 0.3` and `alpha = 0.05`. These probabilities do not include minimum-pair checks,
condition audits, selection correction, missingness, repeated-case dependence, meaningful-effect
criteria or other gate prerequisites. A large alternative rejection probability is not permission
to adopt a candidate, and a nominal alpha is not a guaranteed finite-sample false-positive bound.

## Calculation and evidence boundary

Write the discordant cell probabilities as `(q + delta) / 2` for baseline-fail/candidate-pass and
`(q - delta) / 2` for the reverse. Under the stated independent-pair model, the discordant count
`D ~ Binomial(n, q)` and, conditional on `D = d`, the favorable count
`B ~ Binomial(d, (q + delta) / (2q))`.

Under the null, the conditional favorable count has probability one half. The implementation reuses
Goppi's one-sided rule `P(X > B) + P(X = B) / 2 <= alpha`, with `X ~ Binomial(d, 0.5)`, and sums the
probabilities of all eligible rejecting outcomes. The conditional binomial construction and the
half-observed-mass adjustment are described by
[Fagerland, Lydersen and Laake (2013)](https://pmc.ncbi.nlm.nih.gov/articles/PMC3716987/).
Their paper subsequently doubles the one-sided value for a two-sided test; its numerical findings
are not guarantees for this tool's one-sided rule. The null/alternative mixture here is derived from
the explicit three-category model above.

The computation enumerates finite binomial distributions, using mode-centered probability masses
and the existing mid-p rejection threshold. “Exact” means there is no simulation or asymptotic test
substitution; arithmetic still uses floating-point numbers. For the same request and supported
runtime, the output is deterministic. Small-sample tests independently enumerate all three-category
outcome sequences and calculate integer-binomial mid-p values.

This output is **not empirical A/A calibration evidence**. It neither establishes independence nor
estimates customer effects, and it cannot be relabeled as a confirmation receipt. Policy-v2 Tango
design analysis, actual independent A/A execution, holdout reuse policy, and customer-specific
criterion justification remain outside this diagnostic command's authority.
