# Paired case decision samples v1

`samples.json` has synthetic tables, results, planning numbers and refused inputs for the paired case
decision rule v1. It is test material. No goppi command reads it, and it is not in the npm package.

| Item | Value |
| --- | --- |
| Source file | [`fixtures/conformance/paired-case-decision-v1/samples.json`](https://github.com/ntts9990/eosa/blob/8078f4df9df190ab2151d5bd64bd061be87d86df/fixtures/conformance/paired-case-decision-v1/samples.json) in ntts9990/eosa |
| Source commit | `8078f4df9df190ab2151d5bd64bd061be87d86df` |
| SHA-256 | `945fed713858cdd439a495f8b548654d1b24c2fb5c2666f99134f5544b4c71ce` |
| License | Apache-2.0 |
| Rule | [`docs/contract/PAIRED_CASE_DECISION_V1.md`](https://github.com/ntts9990/eosa/blob/8078f4df9df190ab2151d5bd64bd061be87d86df/docs/contract/PAIRED_CASE_DECISION_V1.md) at the same commit |

The file is a copy with the same bytes. Do not edit or format it. Biome does not read it.
If the rule changes, copy the new file from eosa. Then change the commit and the SHA-256 here, in the
test and in [third-party notices](../../../THIRD_PARTY_NOTICES.md).

| Part | Entries | Content |
| --- | ---: | --- |
| `tables` | 520 | A table and its digest. For the thresholds 0.05 and 0.1: each case count from 1 to 200. For the thresholds 0 and -0.05: each case count from 1 to 60. |
| `samples` | 123 | A result from an improved and a worsened count. |
| `outcome_samples` | 23 | A result from recorded outcomes, with the second calculation for failed baseline slots. |
| `planning` | 18 | The smallest improved count if no case gets worse, and the chance of `above`. |
| `refused` | 20 | An input with a threshold or an error that is not permitted. |

`tests/measurement/paired-case-decision.test.ts` compares `src/measurement/paired-case-decision.ts`
with each entry. The tables, the digests, the counts, the states, the reasons, the notice and the
lower limit must be equal. The statistic, the probability and the chance can differ by 1e-10 or less.
This tolerance does not decide a result. The source gives no lower limit for four results of 100 cases
and four results of 200 cases. For these, the test compares only the side of the threshold.
