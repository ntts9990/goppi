# Paired-cycle baseline fixture

This fixture contains one synthetic Pi 1.8.0 baseline-discovery project for regression tests of the paired-cycle commands that read an authenticated baseline failure: `goppi propose draft`, `goppi propose import` and `goppi config plan draft`. It is raw output from a synthetic neutral capture on 2026-12-14 using Node `26.14.0`. No model was contacted.

The writer ran from a copy of this candidate source tree with a copied Node executable, so every
recorded absolute path names a neutral capture location instead of a user directory:

```text
capture_parent=/private/tmp
mkdir -p "$capture_parent/goppi-paired-baseline-capture/source" "$capture_parent/goppi-paired-baseline-capture/bin"
cp -R <repository>/src <repository>/docker /private/tmp/goppi-paired-baseline-capture/source/
cp <repository>/package.json capture-entry.mjs capture-paired-baseline.ts /private/tmp/goppi-paired-baseline-capture/source/
ln -s <repository>/node_modules /private/tmp/goppi-paired-baseline-capture/source/node_modules
cp <Node 26.14.0 executable> /private/tmp/goppi-paired-baseline-capture/bin/node
cd /private/tmp/goppi-paired-baseline-capture/source
../bin/node --import tsx capture-entry.mjs
```

`capture-entry.mjs` and `capture-paired-baseline.ts` beside this file are the capture scripts, kept for audit. They call the current source API and resolve `./src` from the copied source root, so they are excluded from the type check. The project root was `/private/tmp/goppi-paired-baseline-capture/project`. `capture-entry.mjs` replaces `os.hostname()` with `fixture-host` before the capture loads, so the recorded activity owner does not name the capture machine. `capture-paired-baseline.ts` made these application calls in order:

1. `initializeProject(root, "./harness")` over the one-file harness `harness/tools/task-runner.mjs`.
2. Wrote the published local integrity key, the value `11` repeated 32 times, to `.goppi/local-integrity/key.json` before any key was generated.
3. `authorLocalEvalset` and `approveLocalEvalset` for three synthetic binary cases (explore `aa-case-001` and `aa-case-005`, confirm `aa-case-000`; split salt `aa-service-fixture`), then `enrollProjectDataIdentity(root)`.
4. `prepareBaselineDiscovery` for alias `pi-baseline` with a `goppi.baseline_discovery_plan_authoring.v2` plan: runner profile `pi_1_8_0` with explicit provider `example-provider` and model `example-model-1` and the installed Pi 1.8.0 base identity, and a `json_stdio_v2` verifier on the same Node executable.
5. `executeBaselineDiscovery` with grant `pi-baseline-grant` (authorized at `2026-10-11T00:00:00.000Z`, executed at `2026-10-11T01:00:00.000Z`) and `EXAMPLE_PROVIDER_API_KEY=synthetic-local-test-key-000001`. A synthetic Pi JSON event stream replaced only the runner process: it answers `aa-case-005` correctly and `aa-case-001` with `recorded-baseline-failure`. The verifier ran as a real native process. The result is complete with one binary-false explore case, `aa-case-001`.
6. Wrote the reviewed `goppi.proposal_import_spec.v2` spec `.goppi/authoring/reviewed-proposal-v2.json` for `pi-baseline`/`aa-case-001`, then `importLocalProposal(root, spec)` and `storeLocalReference(root, "proposal", "reviewed-proposal", digest)`.

The fixture copies 52 raw project files without parsing or resealing them. It leaves out what only the native executor uses and the reads under test never open: the runtime caches `.goppi/native-runtime` (a 122 MB private copy of the Node executable) and `.goppi/cache` (a read-only materialized workspace), the attempt bookkeeping `.goppi/native-attempts`, and the executor's own authentication key `.goppi/native-authentication-key.json`. `manifest.json` records the exact byte length and raw SHA-256 of every copied file. Materializers must create directories with mode `0700` and files with mode `0600` because the product rejects non-private project state.

`.gitignore` excludes `.goppi/`. Force-add every captured manifest member under that directory. Confirm that `git ls-files` includes each member before committing.

All records are synthetic. The plan and preparation pin the capture-time Node executable digest and Pi 1.8.0 identity; the reads under test do not open the executable or re-derive the identity, so a later Node or Pi change does not alter the expected results. The embedded authentication tags establish only consistency with the published local integrity key, not external provenance, reviewer approval or production authenticity. The data identity, activity owner identifiers and verifier process observation are synthetic material from this one execution, so rerunning the capture does not reproduce the exact bytes.
