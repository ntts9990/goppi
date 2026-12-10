# Tango design diagnostics

This development-checkout tool calculates theoretical probabilities of meeting the **policy-v2
Tango interval criteria and minimum-pair requirement**. It reports held-in target improvement and
held-out non-inferiority separately. It neither executes an evaluation nor supplies empirical A/A,
independence, full-gate power or confirmation evidence.

## Run

With Node 26.14.0 and the repository dependencies installed:

```sh
fnm exec --using 26.14.0 pnpm --silent measurement:diagnose:tango \
  < examples/measurement/tango-design.json
```

One JSON request enters through stdin; one JSON result leaves through stdout. Invalid or oversized
input exits with code 1 and a generic stderr message, without echoing input or emitting a partial
result. The 65,536-byte limit is enforced without waiting for EOF. This is a repository script,
not an installed `goppi` command or public SDK export. It does not open project receipts, use
credentials, run workloads or write artifacts.

The [policy-v1 directional diagnostic](DIRECTIONAL_DESIGN_DIAGNOSTICS.md) remains a separate command
with its existing request and output format.

## Declare the hypothetical design

```json
{
  "schema": "goppi.tango_design_request.v1",
  "designs": [{
    "planned_cases": 40,
    "discordance_probability": 0.3,
    "effect": 0.1,
    "fixed_horizon": {
      "alpha": 0.05,
      "minimum_meaningful_improvement": 0.05,
      "non_inferiority_margin": 0.1,
      "minimum_pairs": 40
    }
  }]
}
```

All fields are required and unknown fields are rejected. Up to 32 designs, each with 1–200
complete primary pairs, are accepted. These bounds control computation; they do not indicate a
sufficient sample. Designs preserve their order, including duplicates.

| Input | Meaning |
| --- | --- |
| `planned_cases` | Number of independent, identically distributed, complete primary pairs. Repeats of a case are not additional independent pairs. |
| `discordance_probability` | Probability `q` that the two arms disagree, from 0 to 1. |
| `effect` | Assumed candidate-minus-baseline absolute success-rate difference `delta`, in `[-q, q]`. It need not be a favorable alternative for either criterion. |
| `fixed_horizon` | The existing policy-v2 fixed-horizon schema, reused directly: alpha in `(0, 0.5)` with representable confidence tails, positive margins below 1, and a positive integer minimum-pair requirement. |

These values describe a hypothetical distribution and criteria. The example is synthetic and does
not recommend thresholds, estimate a customer's effect, or bind a live evaluation policy.

## Separate criteria and boundary probabilities

Both criteria reuse `tangoScoreInterval(counts, 2 * alpha)`, whose nominal two-sided level is
`1 - 2 * alpha`. With `L` the resulting lower endpoint:

| Result | Stage | Interval criterion |
| --- | --- | --- |
| `target_improvement` | `held_in` | `L > minimum_meaningful_improvement` |
| `non_inferiority` | `held_out` | `L > -non_inferiority_margin` |

Both comparisons are strict: equality does not satisfy the criterion. Neither uses the policy-v1
McNemar discordance floor. When `planned_cases < minimum_pairs`, `information_floor_met` is false
and computed probabilities are zero. This represents an unmet information prerequisite, not an
observed failed workload.

Each criterion reports `threshold`, `stage`, `probability_at_specified_effect`, and `null_boundary`.
The first probability uses the design's declared effect. The boundary calculation instead uses
`+minimum_meaningful_improvement` for improvement and `-non_inferiority_margin` for NI:

- If the boundary effect lies in `[-q, q]`, `null_boundary.status` is `computed`, with its effect
  and probability. This is one boundary point at the specified `q`, **not the maximum over the
  composite null** and not a guaranteed nominal error bound.
- If it lies outside that support, status is `outside_discordance_support` and probability is
  `null`. The tool does not substitute zero or change the discordance assumption. This remains
  true even if the information floor is unmet.

The two stages are considered separately under the supplied hypothetical design. Their probabilities
are not a joint stage-success probability and should not be multiplied to infer full-gate power.
Actual held-out reads also require missingness sensitivity; full decisions have additional audit,
selection, reliability and confirmation prerequisites that this tool does not model.

## Example interpretation

The checked-in example uses alpha 0.05, meaningful improvement 0.05, NI margin 0.1 and minimum pairs
40. Rounded results at the specified effect are:

| Pairs | Discordance | Effect | Improvement criterion | NI criterion |
| ---: | ---: | ---: | ---: | ---: |
| 40 | 0.3 | 0.1 | 15.04% | 75.26% |
| 100 | 0.3 | 0.1 | 23.73% | 97.93% |
| 40 | 0 | 0 | 0% | 100% |

The last row is a deterministic no-discordance model. Its interval can satisfy the specified NI
margin with enough pairs, but cannot establish positive improvement. Both null boundaries are
outside its support and therefore reported as `null`. It is not empirical proof that workloads
always agree.

For the first row, the modeled improvement-boundary probability is about 5.36% and the NI-boundary
probability about 5.12%, despite nominal alpha 5%. The tool reports these values directly and does
not turn them into an approved policy or a calibration certificate.

## Calculation and verification

To reproduce the example family, edit `examples/measurement/tango-design.json` with additional
design entries and rerun the command above. Varying sample size, discordance assumptions and
zero/positive effects illustrates why neither 40 nor the tool limit of 200 implies sufficient power.

The three outcome-category probabilities are `1 - q`, `(q + delta) / 2`, and `(q - delta) / 2`.
For `n` iid pairs, `D ~ Binomial(n, q)` is the discordant count and
`B | D = d ~ Binomial(d, (q + delta) / (2q))` is the favorable discordant count. At `q = 0`,
only the zero-discordance outcome has mass and no division is needed.

The tool enumerates all `(d, b)` count states and sums the masses whose existing Tango lower
endpoint meets each threshold. That implementation depends on total pairs and the two discordant
counts, so assigning all concordant observations to either concordant cell gives the same interval.
The method of paired-proportion score intervals is described in
[Tango (1998)](https://pubmed.ncbi.nlm.nih.gov/9595618/).

Finite enumeration removes simulation error from this specified sampling model. It does **not**
make the existing nominal score rule an exact-coverage method. Arithmetic remains floating point;
the model does not establish independence, customer effects or general finite-sample calibration.

Tests use independent small-sample sequence enumeration and numerical constrained-likelihood
optimization to evaluate the score at each threshold, rather than copying the implementation's
closed-form nuisance estimate and interval inversion. Existing pinned Tango values and the
80-pair NI boundary vector supply separate compatibility checks. The result retains explicit false
confirmation, merge and revert authority and carries these scope limitations in machine-readable form.
