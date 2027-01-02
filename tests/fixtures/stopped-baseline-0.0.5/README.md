# Stopped baseline result of goppi 0.0.5

`result.json.raw` is one `goppi.baseline_discovery_result.v2` record, byte for byte as goppi 0.0.5
(source commit `094ed766`) sealed it on 2026-12-22 with Node `26.15.1`. `integrity-key.hex` is the
local integrity key of the throwaway project that sealed it. No model was contacted and the data
is synthetic.

The run is the scenario of the test "grades the session that finished when a later one leaves the
cost unknown" in `tests/application/baseline-discovery.test.ts`: a native Pi 1.8.0 baseline over
six synthetic tasks with a scripted runner. The first session finished. The second reached the
time limit before any message completed, so no further session started. goppi 0.0.5 graded no
session of a stopped run: the record counts one observed failure, the session that reached its
time limit, and five missing tasks, and it has no `stop` key.

The test reads this record to show that a result stored before the optional `stop` key existed
still parses, keeps its exact bytes, and keeps its content digest and authentication tag. The file
ends in `.raw` so that the formatter leaves the stored bytes alone. Do not edit or reseal it.
