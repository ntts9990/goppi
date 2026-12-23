# Eosa statistics selection fixtures

These files come from the Eosa repository at commit
`1aa40c1ae0db0be0cdeb6464c730e9efcb0a5afa` (<https://github.com/ntts9990/eosa>).
Eosa is licensed under the Apache License 2.0.

- `selection-input.json` is an unmodified copy of
  `fixtures/examples/statistics/selection-input.json`.
  Its SHA-256 is `81f9de643b09608ee36a56972b39fbbed0877c658a3eff2fe4b8f878e56e3c2f`.
- `selection-cases.json` restates, as data, the declaration cases of
  `tests/unit/pure/measurement/test_statistics_selection.py` and the
  `RESULT_VALUE_KEYS` set of `src/eosa/instrument/evidence/statistics_selection.py`.

Goppi tests check that the Goppi analysis plan accepts and refuses the same
declarations as Eosa. Update these files together with the source commit.
