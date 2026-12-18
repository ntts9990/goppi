# Statistics scope and library matrix

Status: candidate scope record, 2026-12-15. See the [common policy v1](STATISTICS_COMMON_POLICY_V1.md)
and [method survey](STATISTICS_CROSS_LANGUAGE_V0_DRAFT.md).
The two products must freeze one method and one fixture set before a new
statistical result can change a product decision. Version 0.0.4 remains a
separate candidate. No version, release, or merge follows from this table.

## Candidate scope

| Method | Current input and code | Separate 0.0.4-compatible scope | Later requirement |
| --- | --- | --- | --- |
| Goppi directional McNemar and Tango non-inferiority | Primary repeat `0` binary pairs, `src/measurement/fixed-horizon.ts` and provider claims | Existing `goppi cycle`, `report`, and `gate` paths retain their method IDs and rules. R reference and regression tests cover them. | Review interval calibration before any method replacement. |
| Paired mean, case bootstrap, sign flip | Explicit planned slots and binary `0/1`, or one verified Goppi v2 stage | Goppi PR #432 adds `goppi run statistics-paired`. Eosa PR #150 adds `eosa statistics-paired`. Both use shared matrices and keep human review required. | A product gate needs authenticated source policy and stronger sampling evidence. |
| Missingness bounds | Goppi already computes paired extreme tables. The v2 exchange retains planned slots. | Eosa PR #150 adds `eosa statistics-bounds` for a selected stage. Its planned-`N` effect bound is separate from Goppi's Tango sensitivity and the complete-pair read. | Decide whether a bound can affect a gate. Do not substitute `attrition` estimators. |
| Independent case count | Planned case IDs and primary repeat are present in v2 exchange | `goppi run statistics-paired` reports planned `N`, complete `n`, and missing `N-n`. These are counts, not power. | Power/sample-size design needs target effect, discordance, dependence, alpha, and power. |
| Rare violation upper bound | The paired export has no structured violation polarity or independent opportunity declaration. | Eosa PR #150 adds `eosa statistics-rare` for explicit polarity and opportunity input. A paired export alone cannot supply it. | Bind opportunity inventory, missing policy, and confidence level before an exchange-derived result. |
| Holm family control | Goppi selection policy has family safeguards; no common family manifest in paired export | Reference `stats::p.adjust(..., "holm")` fixture only. | Add predeclared hypothesis IDs, complete family size, raw p-values, and stopping rule. |
| Rater AC1/weighted AC2 | Paired arm outcomes are not independent rater labels | Reference and input design only. | Add item IDs, at least two rater labels, category set, missing-label policy, and AC2 weight matrix. |
| Probability calibration | Binary outcomes lack held-out predicted probabilities | No product result. | Add prediction, truth, calibration/assessment split, model identity, and calibration policy. |
| Group sequential interim analysis | Current fixed-horizon policy forbids early success | No product result. | Add predeclared looks, information fractions, alpha spending, stage boundaries, and stopping evidence. |
| Anytime-valid e-process | Goppi has experimental e-values and budgets; Eosa has an existing e-process | Keep separate advisory e-process methods. | Align null, filtration, update rule, optional stopping, and e-value identity before comparison. |
| Hierarchical model | Current paired case rows do not define group hierarchy or a model formula | No product result. | Add clusters, repeated measures, model family/link, priors or optimizer, and convergence rules. |
| Time to first success | Current rows do not have a valid event timeline or censoring | No product result. | Add start, event, censoring, horizon, time unit, and competing-event rules. |

For the missingness bound, `N` is the unique planned case count in the
selected stage and primary repeat. Keep both observed values fixed.
Use `[c-b,c-b]`, `[c-1,c]`, `[-b,1-b]`, and `[-1,1]` for both observed,
baseline missing, candidate missing, and both missing, respectively.
Divide each endpoint sum by `N`. Do not replace a missing complete-pair read.

For a rare violation, report an observed bound and a separate
missing-as-violation bound. Specify the opportunity denominator before a
product calculation. Compare one-sided R `stats::binom.test` and SciPy
`scipy.stats.binomtest(...).proportion_ci` with the same confidence level.
Do not derive violation polarity from free text.

## R reference packages

These are the CRAN versions and licenses checked on 2026-12-15.
They are reference candidates, not dependencies in Goppi's Node package.
An R product runtime would require an optional installation path, package
pinning, license review, and native compilation checks where applicable.

| Purpose | R package, version, license | Runtime impact and method boundary |
| --- | --- | --- |
| Directional paired exact reference and sample design | [exact2x2 1.7.0](https://cran.r-project.org/web/packages/exact2x2/index.html), GPL-3 | R plus exactci and ssanv. Its default paired central two-sided test differs from Goppi's one-sided mid-p. Specify the alternative and interval parameter. |
| Tango matched-pair score interval | [PropCIs 0.3-0](https://cran.r-project.org/web/packages/PropCIs/index.html), GPL-2 or GPL-3 | R package only. Use `scoreci.mp(b=pass_fail,c=fail_pass,n,conf.level)`; its sign reverses when `b` and `c` are swapped. |
| Reference fixture reader | [jsonlite 2.0.0](https://cran.r-project.org/web/packages/jsonlite/index.html), MIT | Compiled R package. It reads the fixed common index matrix; no product runtime uses it. |
| Case bootstrap | [boot 1.3-32](https://cran.r-project.org/web/packages/boot/index.html), Unlimited | R recommended package. Its default RNG is not Python `Random`. Supply identical indices or fix a shared generator. |
| Frequentist hierarchy | [lme4 2.1-0](https://cran.r-project.org/web/packages/lme4/index.html), GPL-2 or GPL-3 | Native C++ stack. Requires a declared grouping structure and model; not an automatic extension of a paired mean. |
| Bayesian hierarchy | [brms 2.24.1](https://cran.r-project.org/web/packages/brms/index.html), GPL-2 | RStan and compiled model stack. Needs priors, chains, diagnostics, and a posterior decision rule. |
| First-success time | [survival 3.8-13](https://cran.r-project.org/web/packages/survival/index.html), LGPL-2 or later | Compiled R package. Needs event/censoring times and a declared estimand. |
| Attrition concept | [attrition 1.0.0](https://cran.r-project.org/web/packages/attrition/index.html), GPL-3 | Its double-sampling and trimming estimators differ from the paired binary extreme bound. Do not substitute it. |
| Rater agreement | [irrCAC 1.4](https://cran.r-project.org/web/packages/irrCAC/index.html), GPL-2 or GPL-3 | R plus tidyverse imports. AC1 and weighted AC2 need rater labels and a fixed weight rule. |
| Rare event and Holm | R `stats` in the pinned R 4.5.2 reference image, R distribution license | Use explicit `binom.test` alternative and `p.adjust(method="holm")`. No R process is needed in the Node runtime. |
| Probability calibration | [probably 1.2.0](https://cran.r-project.org/web/packages/probably/index.html), MIT | Broad R/tidymodels imports. Requires predictions and held-out truth. |
| Interim boundaries | [gsDesign 4.0.0](https://cran.r-project.org/web/packages/gsDesign/index.html), GPL-3 or later | Compiled R package and design imports. Requires a prospective look schedule and spending rule. |
| Anytime-valid inference | [safestats 0.9.0](https://cran.r-project.org/web/packages/safestats/index.html), LGPL-3 or later | Requires R 4.5 and additional packages. Its safe tests need a matching null and update process; an existing Eosa e-process is a different method until aligned. |

Goppi currently uses its TypeScript implementation and Node standard
library for these calculations. Its package does not depend on any R package.
An R reference process can run in a separate, optional validation lane.
The 0.0.4 candidate uses Node 26.14.0 and pnpm 9.15.9.
Use that toolchain for candidate installation.
No new Node runtime dependency was added for the optional method.

## Exchange verification plan

1. Build a tarball from the exact 0.0.4 candidate SHA in a separate checkout.
2. Record the tarball SHA-256 and install it in a fresh project.
3. Create a terminal native run with one observed binary `0` and one missing
   primary result. Export a selected v2 exchange with the installed CLI.
4. Verify the exchange with the installed CLI. Check row IDs, planned slots,
   status and reason before any statistic is projected.
5. Install the exact Eosa candidate. Run its trajectory audit and the common
   fixture check on the same exchange. Compare states and counts exactly.
6. Compare numerical outputs only for the same method ID and policy. Check
   strict thresholds separately. Check that `human_review` stays required.

The earlier public exchange fixture has no missing result.
The installed synthetic exchange now covers observed `0` and missing status.
The local Goppi and Eosa installation check compares the same seven files.
It checks nine direct fixtures, two Monte Carlo thresholds, and nine invalid
inputs. Its GitHub result is a separate required check.
