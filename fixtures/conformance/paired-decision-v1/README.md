# Paired decision samples v1

`samples.json` has 56 synthetic inputs with their expected results for the paired decision rule v1.
It is test material. No goppi command reads it, and it is not in the npm package.

| Item | Value |
| --- | --- |
| Source file | [`fixtures/conformance/paired-decision-v1/samples.json`](https://github.com/ntts9990/eosa/blob/42521b45d8ef5e4ad5d9cf662facd3e6f1fb3090/fixtures/conformance/paired-decision-v1/samples.json) in ntts9990/eosa |
| Source commit | `42521b45d8ef5e4ad5d9cf662facd3e6f1fb3090` |
| SHA-256 | `7337a4a41b393932bbb09458c6ad3d6d5c160a4090f3e8e712003d82b85b1e4a` |
| License | Apache-2.0 |
| Rule | [`docs/contract/PAIRED_DECISION_V1.md`](https://github.com/ntts9990/eosa/blob/42521b45d8ef5e4ad5d9cf662facd3e6f1fb3090/docs/contract/PAIRED_DECISION_V1.md) at the same commit |

The file is a copy with the same bytes. Do not edit or format it. Biome does not read it.
If the rule changes, copy the new file from eosa. Then change the commit and the SHA-256 here, in the
test and in [third-party notices](../../../THIRD_PARTY_NOTICES.md).

`tests/measurement/paired-decision.test.ts` compares `src/measurement/paired-decision.ts` with each
sample. `state`, `reason`, `method` and the integers must be equal. The size ratio, the estimate and
the two bounds can differ by 1e-10 or less. This tolerance does not decide a result.
