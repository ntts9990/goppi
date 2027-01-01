# Stopped-cycle result of goppi 0.0.5

`local-result.json.raw` is one `goppi.local_run_result.v4` record, byte for byte as goppi 0.0.5
(source commit `094ed766`) sealed it on 2026-12-22 with Node `26.15.1`. `integrity-key.hex` is the
local integrity key of the throwaway project that sealed it. No model was contacted and the data
is synthetic.

The run is the first scenario of the suite "sessions that finished before a stage stopped" in
`tests/application/live-execution/transport-cycle.test.ts`: a Docker paired cycle over four
synthetic tasks with a scripted Pi runner. The baseline arm finished four sessions. The candidate
arm finished one, and its second session reached the time limit before any message completed, so
the stage closed with a `partial` stop receipt. goppi 0.0.5 graded only the baseline arm and
stored no grades for a stopped stage.

The test reads this record to show that a result stored before the optional
`stopped_stage_grades` key existed still parses, keeps its exact bytes, and keeps its
authentication tag. The file ends in `.raw` so that the formatter leaves the stored bytes alone.
Do not edit or reseal it.
