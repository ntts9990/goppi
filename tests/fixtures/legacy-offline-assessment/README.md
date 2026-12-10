# Legacy offline assessment fixture

This fixture contains synthetic `goppi.offline_answer_assessment_*.v1` records for reader compatibility tests. The original 16 checked-in project artifacts (`identity`, `local-integrity`, `legacy-v1-terminal`, and `legacy-v1-partial`) have no retained generator or independently recorded writer provenance. The 30 records under `legacy-v1-candidate`, `legacy-v1-blocked-controls`, and `legacy-v1-partial-operational` were manually assembled and sealed with the v1 contract and authentication implementation from commit `8742e443a9708c3bf7346bf6c63771adb01f5642`; they are not captured output from an executed historical writer. `legacy-v1-terminal` and `legacy-v1-candidate` use the same comparison context, with one subject changing from binary true to binary false. `legacy-v1-blocked-controls` preserves a terminal control mismatch with blocked subjects. `legacy-v1-partial-operational` preserves terminal unknown, indeterminate, and operational subject outcomes. `legacy-v1-partial` stops after its first authenticated row and represents an `activity_unknown` prefix.

All records are synthetic. In the manually assembled project, the local integrity key is the public test value `11` repeated 32 times, and the data identity and lease owners are fixed fixture UUIDs. The executed writer capture has its own writer-generated synthetic integrity authority. No production secret or user answer is present. Materializers must create directories with mode `0700` and files with mode `0600` because the product rejects non-private project state.

`manifest.json` records the exact byte length and raw SHA-256 of every materialized file. Each JSON artifact is canonical JSON followed by one newline. The embedded authentication tags establish only consistency with the published fixture key. They do not establish external provenance, reviewer approval, independent authorship, or production authenticity.

## Executed writer capture

`writer-capture/project` is separate from the manually sealed project above. It is raw output from one execution of the historical `assessOperatorAnswerSet` writer at exact Git commit `8742e443a9708c3bf7346bf6c63771adb01f5642`, using Node `24.20.0`. The writer ran in an extracted copy of that commit, in a new temporary directory, with the repository's existing synthetic helper and no model call:

```text
git archive 8742e443a9708c3bf7346bf6c63771adb01f5642 | tar -x -C "$CAPTURE_DIR"
(cd "$CAPTURE_DIR" && pnpm install --frozen-lockfile --ignore-scripts)
(cd "$CAPTURE_DIR" && fnm exec --using=24.20.0 node --import tsx capture.mts "$OUTPUT_DIR")
```

The one-off `capture.mts` script imported `createOfflineAssessmentFixture` from `tests/application/offline-assessment/fixtures.ts` and `assessOperatorAnswerSet` from `src/application/offline-assessment/service.ts`, then made these exact application calls:

```ts
const fixture = await createOfflineAssessmentFixture({
  assessmentId: "legacy-v1-writer-capture",
  exploreCount: 3,
})
const outcome = await assessOperatorAnswerSet({
  projectRoot: fixture.root,
  specPath: fixture.specPath,
  testHooks: { hostname: "fixture-host" },
})
```

It copied the raw `.goppi/identity/data.json`, `.goppi/local-integrity` files, `.goppi/offline-assessments/.admissions`, and `.goppi/offline-assessments/legacy-v1-writer-capture` lifecycle without parsing or resealing them. The `hostname` test hook, which the historical writer already accepted, records a fixed synthetic lease owner host instead of the capturing machine's name. The fixture was captured again this way on 2026-12-08 so that no machine name is retained. That execution reached `terminal_status: "complete"` after four observed verifier process starts. The capture does not include the authoring inputs because the regression exercises authenticated read-only compatibility, not replay through the old writer. `writer-capture/manifest.json` records the exact 14 captured file lengths and SHA-256 values. The generated integrity key, data identity, lease owner, and authentication tags are synthetic test material from this one execution; the exact bytes are not expected to be reproducible because the historical setup generates random local identity material.
