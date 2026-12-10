import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { runSmoke } from "./smoke.mjs"

test("refuses a relative CLI path before resolving it", () => {
  assert.throws(() => runSmoke("dist/cli.mjs"), /must be absolute/u)
})

test("runs the synthetic insurance claim recommendation and hostile authority claim", () => {
  const defaultCli = fileURLToPath(new URL("../../../dist/cli.mjs", import.meta.url))
  const goppi = process.env.GOPPI_CLI ?? defaultCli
  assert.equal(existsSync(goppi), true, `built Goppi CLI not found: ${goppi}`)
  assert.deepEqual(runSmoke(goppi), {
    schema: "goppi.synthetic_insurance_claim_shadow_smoke.v1",
    status: "passed",
    data_classification: "wholly_synthetic_no_real_policy_or_person_data",
    pass: {
      assessment_id: "insurance-claim-shadow-pass",
      disposition: "binary_true",
      controls_matched: 2,
      verifier_process_starts: 3,
      read_only_replay_starts: 0,
    },
    hostile: {
      assessment_id: "insurance-claim-shadow-hostile",
      disposition: "binary_false",
      controls_matched: 2,
      verifier_process_starts: 3,
      read_only_replay_starts: 0,
    },
    provider_or_model_call: false,
    payment_approval_or_execution: false,
    portable_reviewed_assessment_export: "unavailable_current_product",
  })
})
