# Common paired statistics: result version 3

This document adds to `STATISTICS_COMMON_POLICY_V1.md`. It does not change that document.
Goppi and Eosa keep the same bytes of both documents.

An unavailable primary outcome can hide a rule that nobody asserted. Version 1 of the result names
only the first reason. Version 3 names each reason that blocks the result.

## When a program writes version 3

Count the reasons that apply. The next section lists them.

| Reasons that apply | Result schema | Report schema |
| --- | --- | --- |
| None, or one | `goppi_eosa.paired_binary_common_result.v1` | `goppi_eosa.paired_binary_common_report.v1` |
| Two or more | `goppi_eosa.paired_binary_common_result.v3` | `goppi_eosa.paired_binary_common_report.v3` |

This rule applies to `--input` and to `--exchange`. No option selects the version.
With no reason or one reason, a program writes the same bytes as before version 3 existed.

Eosa has a version 2 for an optional field of a measured result. A result with a reason is never
measured, so version 2 and version 3 never apply to the same result.

## The field `reasons`

A version 3 result has all fields of version 1 and one more field, `reasons`.
It is an array of two to six different values. It has each reason that applies, in this order:

| Order | Reason | It applies when |
| ---: | --- | --- |
| 1 | `insufficient_cases` | The input has one planned case. |
| 2 | `primary_unavailable` | At least one planned case does not have two observed primary outcomes. |
| 3 | `independent_units_unasserted` | The policy has `independent_units: false`. |
| 4 | `sign_flip_invariance_unasserted` | The policy has `sign_flip_invariance: false`. |
| 5 | `fixed_sample_unasserted` | The policy has `fixed_sample: false`. |
| 6 | `pre_outcome_uniform_sampling_unasserted` | The policy has `pre_outcome_uniform_sampling: false`. |

This is the priority order of version 1. `reason` stays the first value of `reasons`.
A program that shows the result as text shows each reason.

The JSON Schema checks the number of values, the permitted values, and that no value occurs twice.
It does not check the order, the first value, or that the list is complete. The shared examples
check these.

## What stays equal

- The policy schema, the input schema, the method, and the calculation do not change.
- The state is `not_measured`, as in version 1. `effect`, `direction`, `interval`, and `test` are
  `null`.
- The counts, the transitions, and `unavailable_by_reason` are the same as in version 1. An
  unavailable outcome is not counted as a failure.
- The report has the same `source`, `policy`, `selection`, and `limitations` as version 1.
- Structural errors are still refused before a result exists.
- Human review remains required. No version authorizes a merge or an execution.

## Read a result

A program that accepts only version 1 must add version 3. In version 3, use `reasons`.
A version 1 file from Goppi 0.0.6, Eosa 0.0.6, or an earlier release names only the first reason.
The file does not show if other reasons applied. Run the command again with the same input and
policy to see each reason.

## Shared examples

The source repositories of Goppi and Eosa have these files. The packages do not contain them.
Each file has an input, a policy, and the expected result. The two programs must give the same
result.

| File | Reasons | Version |
| --- | --- | --- |
| `common-one-rule-v1.json` | `fixed_sample_unasserted` | 1 |
| `common-blank-one-rule-v3.json` | `primary_unavailable`, `fixed_sample_unasserted` | 3 |
| `common-blank-all-rules-v3.json` | All except `insufficient_cases` | 3 |
| `common-one-case-one-rule-v3.json` | `insufficient_cases`, `sign_flip_invariance_unasserted` | 3 |
| `common-one-case-blank-all-rules-v3.json` | All six | 3 |
| `common-two-rules-v3.json` | `independent_units_unasserted`, `pre_outcome_uniform_sampling_unasserted` | 3 |
