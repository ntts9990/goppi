# Tango design diagnostics

This development-checkout tool calculates theoretical probabilities of meeting the **policy-v2
Tango interval criteria and minimum-pair requirement**. It reports held-in target improvement and
held-out non-inferiority separately. It neither executes an evaluation nor supplies empirical A/A,
independence, full-gate power or confirmation evidence.

## Run

With Node 26.15.1 and the repository dependencies installed:

```sh
fnm exec --using 26.15.1 pnpm --silent measurement:diagnose:tango \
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

The result uses `goppi.tango_design_diagnostics.v2`. Version 2 adds `worst_case_pass_probability` to
each criterion. The request format does not change.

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

Each criterion reports `threshold`, `stage`, `probability_at_specified_effect`, `null_boundary` and
`worst_case_pass_probability`.
The first probability uses the design's declared effect. The boundary calculation instead uses
`+minimum_meaningful_improvement` for improvement and `-non_inferiority_margin` for NI:

- If the boundary effect lies in `[-q, q]`, `null_boundary.status` is `computed`, with its effect
  and probability. This is one boundary point at the specified `q`, **not the maximum over the
  composite null** and not a guaranteed nominal error bound. `worst_case_pass_probability` gives
  that maximum for independent, identically distributed pairs.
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

## Worst-case pass probability

`worst_case_pass_probability` is an upper bound on the pass probability when the true difference
does not meet the criterion **and all pairs are independent and identically distributed**. Within
this assumption, it covers every discordance probability. The declared `discordance_probability` and
`effect` do not change it. It is zero when `information_floor_met` is false.
[Measurement profiles](MEASUREMENT_PROFILES.md#worst-case-pass-probability) gives a table and
explains how to choose a pair count.

### The assumption: all pairs have the same probabilities

The assumption is correct when the cases are a random sample from one large population. Independence
is not sufficient. In a fixed set of cases, each case can have its own probabilities, and the pass
probability can then be higher than this value.

This example uses alpha 0.05 and improvement 0.05. There are 23 independent pairs, and the two arms
run separately:

- In 8 pairs, the success probability is 0.428125 for the baseline and 0.571875 for the candidate.
  One of these pairs is favorable with probability `u = 0.571875^2` and unfavorable with probability
  `v = 0.428125^2`.
- In the other 15 pairs, the two arms always give the same result.
- The average improvement is `8(0.571875 - 0.428125)/23 = 0.05`. It does not meet the criterion.
- With at most 8 discordant pairs, the criterion passes in two situations: 4 or more favorable and 0
  unfavorable pairs, or 7 favorable pairs and 1 unfavorable pair.
- The probability of these results is 8.11%. `worst_case_pass_probability` for 23 pairs is 7.12%.

This is an example and not the maximum. The tool does not calculate the maximum for a fixed set of
cases. The value can also be below alpha when the probability for a fixed set of cases is above
alpha.

The next sections apply only to independent, identically distributed pairs.

### The maximum is at the threshold

Let `n` be the pairs, `b` the favorable discordant pairs, `c` the unfavorable discordant pairs and
`D` the threshold. Let `z` be the critical value, which is positive because alpha is below 0.5. The
lower endpoint is above `D` when the score at `D` is above `z`. That is when `N > 0` and
`N^2 / V > z^2`, where `N = b - c - nD` and `V = n(s - D^2)`.
Here `s` is the constrained estimate of the discordance probability. With `X = b(1 + D)/n` and
`Y = c(1 - D)/n`, it is:

```text
2s = X + Y + R,  R = sqrt((X - Y - 2D)^2 + 4XY)
```

Treat `b` and `c` as real numbers and differentiate `N^2 / V`:

- It does not decrease with one more favorable and one fewer concordant pair if `R >= W/3`, where
  `W = X - 2D - (3 + D)c/n`. This is always true. If `W > 0`, then `R >= X - Y - 2D >= W`, because
  `3 + D >= 1 - D`.
- It does not decrease with one fewer unfavorable and one more concordant pair if `R >= W/3`, where
  `W = Y + 2D - (3 - D)b/n`. This is always true. If `W > 0`, then `R >= Y + 2D - X >= W`, because
  `3 - D >= 1 + D`.

`N` increases in both cases. Thus, a more favorable result never stops a pass. This has two effects:

- The passing results have the shape of a staircase. The calculation follows its edge and uses at
  most `2n + 2` intervals.
- Assume that the true difference is below `D`. Change outcomes to more favorable ones, with the same
  probabilities in each pair, until the difference is `D`. The pass probability does not decrease.
  Thus, the maximum is at `D`.

### The bound covers every discordance probability that all pairs share

At difference `D`, the discordance probability is `|D|(1 - t) + t` for a weight `t` from 0 to 1.
Each pair then comes from full discordance with probability `t`, and from discordance `|D|` with
probability `1 - t`. The pass probability is a polynomial in `t`:

```text
P(t) = sum over k of C(n, k) t^k (1 - t)^(n - k) B[k]
```

`B[k]` is the pass probability when exactly `k` pairs come from full discordance. These values are
Bernstein coefficients. `P(t)` is a weighted average of them, so it is never above the largest one.
The first and the last coefficient are values that `P(t)` reaches.

The calculation divides the range of `t` into halves with de Casteljau's algorithm. It drops a part
when its largest coefficient is not above the highest reached value by more than 5 parts in 10^10.
[Farouki (2012)](https://doi.org/10.1016/j.cagd.2012.03.001) describes these properties.

A grid of discordance probabilities gives no such bound. For 80 pairs and improvement 0.10, a grid
with 500 steps gives 5.6879%. The maximum is 5.6881%.

### Error and time limits

- The result is the highest reached value times `1 + 1e-9`. One half of this margin covers the end of
  the search. The other half covers rounding.
- The probability steps only add, multiply, divide and average values that are not negative. Their
  relative rounding error is approximately 1e-12, which is far below the margin.
- Thus, the result is not below the true maximum for independent, identically distributed pairs. It
  is above that maximum by approximately one part in 10^9.
- The work has fixed limits: 200 pairs and 1,000 examined parts. A scan of 2,685 designs with alpha
  from 1e-12 to 0.49 examined at most 145 parts for one design.
- If a search reaches 1,000 parts, the result uses the largest remaining coefficient. It is less
  precise, but it is still an upper bound. No design in the scan reaches this limit. Thus, a test
  gives the search lower limits and checks the bound.
- One calculation with 200 pairs used approximately 20 ms on the development host. A test limits
  each design from 1 to 200 pairs to 500 ms of processor time.
- The calculation refuses an alpha that is not between 0 and 0.5, and a threshold that is not between
  -1 and 1.

### The seal of a plan

`goppi config plan seal` and `goppi config docker-plan seal` calculate the value for each number of
complete pairs with which the held-in stage can end. The range starts at `minimum_pairs` and ends at
the approved cases, with a maximum of 200. The value rises and falls with the number of pairs, so the
seal does not skip a number. The range from 1 to 200 used approximately 1 second of processor time on
the development host. A test limits a seal with this range to 10 seconds of processor time.

The highest value up to 200 pairs is not a limit for more pairs. For improvement 0.05 and alpha 0.05, a
separate calculation gives 5.88% for 200 pairs and 7.34% for 231 pairs. Thus, a seal with more approved
cases says that its value is the highest for at most 200 pairs.

The held-out stage needs only the value for all approved cases, because a missing outcome does not
increase the pass probability of non-inferiority:

1. The criterion also replaces each missing outcome with the worst value for the candidate. It passes
   only if the replaced table passes.
2. The table with the true outcomes is equal to the replaced table or more favorable.
3. A more favorable result never stops a pass. Thus, the table with the true outcomes also passes.

This is true for each cause of a missing outcome. The improvement criterion does not replace missing
outcomes, so its value can be higher when fewer pairs are complete.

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
80-pair NI boundary vector supply separate compatibility checks. For the worst case, a separate
search uses the same independent score, sums the trinomial probabilities directly and refines the
best point of a grid. The highest value over 1 to 200 pairs is compared with the same separate
calculation. Other tests check the staircase for every result with 1 to 60, 100, 150 and
200 pairs, and check true differences below the threshold. One test calculates the example with 23
fixed cases, and a second example where the worst case is below alpha. In both examples, the pass
probability is above the worst case and above alpha. The result retains explicit false
confirmation, merge and revert authority and carries these scope limitations in machine-readable form.
