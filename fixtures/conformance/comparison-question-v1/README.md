# Comparison question samples v1

`samples.json` has synthetic records, results and refused inputs for the comparison question v1. It is
test material. No goppi command reads it, and it is not in the npm package.

| Item | Value |
| --- | --- |
| Source file | [`fixtures/conformance/comparison-question-v1/samples.json`](https://github.com/ntts9990/eosa/blob/73fac1773b45842f9fe6824c979cb84cb7b8da13/fixtures/conformance/comparison-question-v1/samples.json) in ntts9990/eosa |
| Source commit | `73fac1773b45842f9fe6824c979cb84cb7b8da13` |
| SHA-256 | `a99b4f6e9398f4c9d567055fd19da46093fb30d58c1c7114bae9c336efcde686` |
| License | Apache-2.0 |
| Rule | [`docs/contract/COMPARISON_QUESTION_V1.md`](https://github.com/ntts9990/eosa/blob/73fac1773b45842f9fe6824c979cb84cb7b8da13/docs/contract/COMPARISON_QUESTION_V1.md) at the same commit |

The file is a copy with the same bytes. Do not edit or format it. Biome does not read it.
If the rule changes, copy the new file from eosa. Then change the commit and the SHA-256 here, in the
test and in [third-party notices](../../../THIRD_PARTY_NOTICES.md).

| Part | Entries | Test |
| --- | ---: | --- |
| `samples` | 207 | Each value of the expected result is compared. The 78 samples of goppi also have a conclusion. |
| `planning` | 6 | The notice at the lock is compared. |
| `refused` | 167 | The code is compared. |
| `required_claims` | 38 | The code at the lock is compared. |
| `plans` | 33 | The code at the lock is compared. |
| `conclusions` | 32 | The conclusion and its reason are compared. |
| `tables` | 37 | Each array is compared with the table of the calculation rule. |
| `policies` | 31 | Not compared. Only eosa reads its policies. |
| `harm_samples` | 22 | Not compared. Only eosa gives a result for `harm_margin` alone. |
| `multiverse` | 11 | Only eosa gives a result for multiple choices. |
| `versions` | 46 | Not compared. Goppi does not have the new versions of the records and policies yet. |

`tests/measurement/comparison-question-samples.test.ts` changes each input to the record form of goppi.
An absent field, a `null` and a wrong type stay as they are. The field `violation_rate` of one input is
left out, because it is a different criterion of a policy.
