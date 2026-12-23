# Goppi–Eosa statistics method survey

Status: candidate method survey, 2026-12-15.
This file does not change product behavior.
The optional paired method is specified in [common policy v1](STATISTICS_COMMON_POLICY_V1.md).
The candidate implementations are the Goppi command `goppi run statistics-paired` and Eosa PR #150.

## Source boundary

Goppi `origin/main` is `ab2754a8a398a87dfc92a835ddbd42ea8911ee07`.
Its 0.0.4 candidate `origin/base/0.0.4` is
`c7041d5eb220ea3d797236c66efd76fbd28f2e4c`.
Neither is an ancestor of the other. The candidate adds a selected paired v2 exchange.
This branch does not edit that candidate.
The Eosa owner reported main `f702dad` and candidate `1051bfc` with the same
`paired_binary_input.v1` and `paired_binary_policy.v1` method.
Pin full Eosa SHAs in the frozen version.

## Input and unit

Select one evaluated stage and one split explicitly. Use its authenticated primary
repeat index. The current common profile requires index `0`.
The unit is a unique case ID with one planned baseline slot and one planned candidate
slot. Join by stage, split, case ID, arm, and repeat index. Do not join by row order.
Reject duplicate keys, out-of-inventory rows, conflicting identities, mixed stages,
mixed splits, scalar values, and missing planned-slot provenance.
Do not treat a later repeat as a new independent case.
Do not pool appearances of one case across stages as independent cases.
Require at least two predeclared independent cases for the common test.
Record `independent_units`, `sign_flip_invariance`, and `fixed_sample` declarations.
Their presence is a prerequisite. A producer declaration alone does not prove them.

For the selected repeat, map an `observed` binary verifier result to `0` or `1`.
Keep observed `0` as an observation. Keep `endpoint_failure` separate from
`missing`. Goppi scores an endpoint failure as false for its existing gate.
The optional common v1 method treats an endpoint failure as unavailable.
Keep its source status and reason. Do not present its score as a verifier observation.
Map `missing` (`infra`, `verifier_infra`, `exhausted_retries`, `not_started`)
to an absent common value with the original reason. Do not map it to `0`.
An absent expected row is an invalid exchange, not a missing result.
Eosa's `unknown` and `abstained` remain missing under its input contract.

The Goppi v2 pair of `execution.json` and `rows.jsonl` can expose planned case
and slot identities for one evaluated stage. A closed or not-run stage has only
aggregate planned counts. It cannot supply case-level paired input.
The existing Eosa audit JSON alone cannot reconstruct these slots.
Use a verified v2 exchange or an explicit validated Eosa input. Do not infer a
paired sample from aggregate audit counts. Goppi v1 rows are not enough to claim
the v2 planned-slot contract. Verify the installed export before projection.
The portable verifier establishes content closure. It does not independently
authenticate the producer or the source execution.
The installed synthetic exchange has 12 planned pairs per evaluated stage.
Its complete-pair counts are 12, 12, and 11 in stage order.
It has 24 unique source case IDs, not 36 independent stage cases.

## Shared paired method

For complete case `i`, define `d_i = candidate_i - baseline_i`.
The complete-case effect is `sum(d_i) / n_complete`.
Keep the full planned case count and missing case count in the output.
If any primary case lacks an admitted value, the current Eosa paired read is
`not_measured`. Do not silently replace its denominator with the planned count.
Keep Goppi's existing complete-case Tango and McNemar reads separately named.

The Eosa method uses a percentile bootstrap over independent cases.
The draft cross-language profile takes a serialized matrix of zero-based case
indices. Every row has `n_complete` indices in `[0, n_complete)`.
Case IDs are sorted bytewise before indexing. Both runtimes consume the same
index matrix. Do not compare independently seeded Python and JavaScript RNGs.
Compute each replicate as the mean of its indexed `d_i` values.
Sort replicate effects numerically. Use linear quantiles at position
`(B - 1) * p` for `p = alpha/2` and `1 - alpha/2`.
The matrix, `B`, `alpha`, and quantile rule belong to the versioned fixture.
An empty matrix or wrong index count is a contract error.
This profile does not claim the same interval as Tango or exact2x2.

For the Eosa paired test, use the absolute observed sum `|sum(d_i)|`.
Enumerate all sign vectors when `n_complete <= 12`.
Count a sign vector when its absolute signed sum is greater than or equal to
the observed absolute sum. Divide by `2^n_complete`.
For larger samples, require a serialized sign matrix.
If Monte Carlo signs are supplied, use `(extreme + 1)/(iterations + 1)`.
The sign matrix must be identical across languages.
The test is two-sided. It is not Goppi's directional McNemar mid-p test.
The null also needs case-level sign-flip invariance; a Boolean declaration
does not validate that assumption.

## Existing Goppi method, kept under its own ID

At repeat `0`, let `fail_pass` count baseline `0` to candidate `1`.
Let `pass_fail` count baseline `1` to candidate `0`.
Use all complete pairs, including concordant pairs, for denominator `n`.
The effect is `(fail_pass - pass_fail)/n`.
The directional exact screen is the `Binomial(D, 0.5)` upper tail at
`fail_pass`, where `D = fail_pass + pass_fail`.
The directional mid-p subtracts half the observed binomial mass.
For `D = 0`, both p-values are `1`.
Policy v1 held-in screening requires enough pairs and discordance.
It passes at `mid_p <= alpha`. This mid-p is not an exact level guarantee.
Policy v2 held-in improvement uses a Tango lower endpoint.
It passes only when the endpoint is strictly above the declared improvement.
Held-out non-inferiority uses a two-sided Tango score interval with level
`1 - 2*alpha`. It passes only when `low > -margin` and missingness sensitivity
is eligible. Equality fails. A failed bound produces `not_measured` for this
claim, not approval. No test result grants merge authority.

Use `PropCIs::scoreci.mp(b=pass_fail, c=fail_pass, n=n, conf.level=level)`
for the R Tango check. `scoreci.mp` uses `c-b`, so reversing `b` and `c`
reverses the effect. PropCIs uses a numerical root tolerance. Compare its
endpoints within `2e-7` to Goppi's interval.
`exact2x2::mcnemar.exact` defaults to a two-sided central odds-ratio test.
`exact2x2::mcnemarExactDP` reports a paired difference interval.
Neither is Goppi's directional mid-p and Tango interval by default.
Set the alternative and mid-p convention explicitly for each reference.

## Missingness and rare-event profiles

For a selected stage's primary repeat, let `N` be all unique planned cases
with both planned slots. Keep observed values fixed in sensitivity bounds.
Each case contributes `[c-b,c-b]` if both arms are observed.
It contributes `[c-1,c]` when only baseline is missing.
It contributes `[-b,1-b]` when only candidate is missing.
It contributes `[-1,1]` when both are missing.
Divide the sums of lower and upper contributions by `N`.
Keep the complete-pair `not_measured` read when any required value is missing.
This is a bound, not a completed-sample estimate. The `attrition` package is
a conceptual reference; its double-sampling and trimming estimators are not
this paired binary bound.

A rare-violation upper bound needs a declared violation polarity and an
independent planned-opportunity denominator. Do not infer polarity from the
free-text `positive_means` field. Report a complete-observation `k/N` bound
and a separate missing-as-violation `(k+m)/N` sensitivity bound.
For a one-sided confidence level `1-alpha`, use the Clopper–Pearson upper
endpoint, `BetaQuantile(1-alpha; k+1, N-k)` for `k<N`; use `1` for `k=N`.
The exact handling of incomplete opportunities needs a frozen denominator
policy before a product read. Compare with R `stats::binom.test` using
`alternative="less"` and Python `scipy.stats.binomtest(...).proportion_ci`
using the same alternative and confidence level. A default two-sided interval
is a different statistic.

## States, comparisons, and CI

The common result states are `measured` and `not_measured`.
Normalize a structural CLI refusal to `invalid_input` in cross-language CI.
Do not turn invalid input into a measured zero. Preserve missing reasons and
complete, planned, and repeated counts as integers.
Compare state, counts, method ID, direction, branch choice, and decisions exactly.
Compare effects, p-values, and supplied-index percentile endpoints with absolute
tolerance `1e-12`. Compare a Goppi Tango interval with its R reference within
`2e-7`. Compare a Clopper–Pearson bound within `1e-10`.
These tolerances do not apply to pass/fail. Evaluate inequalities at full
precision. Fail CI if languages disagree at an equality or near-threshold
fixture, even when numbers meet tolerance. A nonfinite value is invalid.

Keep method fixtures for positive, negative, tied, all-concordant, observed
zero, missing one arm, missing both arms, endpoint failure, duplicate key,
scalar value, zero planned cases, and the 12/13-case sign-test boundary.
The installed Goppi exporter and verifier must produce the exchange used by
the installed Eosa consumer. Check the source SHAs, tarball SHAs, row identities,
state, counts, numeric values, and human-review requirement in CI.
Run a separate threshold fixture that changes the last accepted bit of each
inequality. A skipped, pending, or unstarted job is not a passing check.
Do not add automatic jobs for heavy acceptance work.

## Reproducible R reference

The fixed-horizon fixture is
[v0.1.0-draft.json](../fixtures/statistics-contract/v0.1.0-draft.json).
The common-method fixture is
[common-12-v1.json](../fixtures/statistics-contract/common-12-v1.json).
Its values came from R 4.5.2 in `r-base:4.5.2` at image digest
`sha256:c84d2d97cb9c4d895b219d83a5fd480302a6ad0d2fd449f3cda7978583909a02`.
The run installed PropCIs 0.3-0 and jsonlite 2.0.0 from CRAN.
The recorded PropCIs package version
is `0.3.0` because R normalizes `0.3-0` in `packageVersion()`.
The PropCIs source archive SHA-256 is
`cd35775f4d36e642663e727450c53708f17b3c4340e1bc2c1752fd17118a9ffb`.
The jsonlite source archive SHA-256 is
`75eb910c82b350ec33f094779da0f87bff154c232e4ae39c9896a9b89f3ac82d`.
Reproduce the values with this command from the repository root:

```sh
sh -eu <<'SH'
ref_dir=$(mktemp -d)
curl -fsSL https://cran.r-project.org/src/contrib/PropCIs_0.3-0.tar.gz -o "$ref_dir/PropCIs_0.3-0.tar.gz"
curl -fsSL https://cran.r-project.org/src/contrib/jsonlite_2.0.0.tar.gz -o "$ref_dir/jsonlite_2.0.0.tar.gz"
if ! (cd "$ref_dir" && printf '%s\n' \
  'cd35775f4d36e642663e727450c53708f17b3c4340e1bc2c1752fd17118a9ffb  PropCIs_0.3-0.tar.gz' \
  '75eb910c82b350ec33f094779da0f87bff154c232e4ae39c9896a9b89f3ac82d  jsonlite_2.0.0.tar.gz' | shasum -a 256 -c -); then
  echo 'R package source hash mismatch; R was not started.' >&2
  exit 1
fi
docker run --rm --cpus=1 --memory=1g -v "$PWD:/work:ro" -v "$ref_dir:/r-packages:ro" \
  -w /work r-base@sha256:c84d2d97cb9c4d895b219d83a5fd480302a6ad0d2fd449f3cda7978583909a02 sh -lc \
  'Rscript -e "install.packages(c(\"/r-packages/PropCIs_0.3-0.tar.gz\",\"/r-packages/jsonlite_2.0.0.tar.gz\"), repos=NULL, type=\"source\", quiet=TRUE)" && Rscript scripts/statistics-r-reference.R'
SH
```

The shell stops before Docker if a download or source hash check fails.
A negative probe changed one hex digit in the PropCIs hash.
That probe exited `1` and did not call a sentinel Docker executable.

The R run checks Goppi's directional exact tail with `stats::binom.test`,
computes the explicit mid-p, calls `PropCIs::scoreci.mp`, applies Holm with
`stats::p.adjust`, and reports one-sided rare-event upper bounds.
It also computes the common 12-case percentile and exact sign-flip fixture
from a serialized index matrix. The fixture has 64 resamples, a two-sided
95% interval `[-1/12, 1/2]`, and a sign-flip p-value of `0.625`.
The index matrix is normative; its Python seed is provenance only.
The 13-case fixture supplies both bootstrap and sign matrices.
Both candidate CLIs matched the common fixture values in local installed checks.
GitHub manual acceptance is a separate gate and must finish before a CI pass is claimed.

Official method references: [PropCIs](https://cran.r-project.org/web/packages/PropCIs/refman/PropCIs.html),
[exact2x2](https://cran.r-project.org/web/packages/exact2x2/refman/exact2x2.html),
[R binom.test](https://stat.ethz.ch/R-manual/R-devel/library/stats/html/binom.test.html),
and [R p.adjust](https://stat.ethz.ch/R-manual/R-devel/library/stats/html/p.adjust.html).
