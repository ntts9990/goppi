# Stopped baseline result of goppi 0.0.6 without an outcome

`result.json.raw` is one `goppi.baseline_discovery_result.v1` record, byte for byte as the released
npm package `@ntts9990/goppi@0.0.6` sealed it on 2026-12-24 with Node `26.15.1`.
`integrity-key.hex` is the local integrity key of the throwaway project that sealed it. No model was
contacted and the data is synthetic.

The run is a native baseline over six synthetic tasks with the deterministic runner. The grant
allowed one session. That session finished, and then the run stopped at its limit. goppi 0.0.6 graded
no session of a stopped run: the record has no outcome, six missing tasks and no `stop` key, and the
command ended with exit code 3 and `RUN_MEASURED_NOTHING`.

The test reads this record to show that a later goppi does not grade the session again: the record
keeps its exact bytes, its digest and its authentication tag, and it still counts as a run that
measured nothing. The file ends in `.raw` so that the formatter leaves the stored bytes alone. Do not
edit or reseal it.
