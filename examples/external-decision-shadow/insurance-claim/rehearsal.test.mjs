import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { runRehearsal } from "./rehearsal.mjs"

test("executes the eight-case H0/H1 synthetic insurance recommendation contract", () => {
  const defaultCli = fileURLToPath(new URL("../../../dist/cli.mjs", import.meta.url))
  const goppi = process.env.GOPPI_CLI ?? defaultCli
  assert.equal(existsSync(goppi), true, `built Goppi CLI not found: ${goppi}`)
  const result = runRehearsal(goppi)
  assert.equal(result.status, "passed")
  assert.equal(result.claim_scope, "synthetic_contract_test_only")
  assert.deepEqual(result.h0.planted_error_detection, { planned: 7, observed: 7, detected: 7 })
  assert.deepEqual(result.h0.clean_false_alarm, { planned: 1, observed: 1, false_alarms: 0 })
  assert.deepEqual(result.h1, { planned: 8, observed: 8, expected_matches: 8 })
  assert.equal(result.human_review_effect, "not_measured")
  assert.equal(result.operational_payout_effect, "not_measured")
  assert.equal(result.roi, "not_measured")
  assert.equal(result.independent_review_completed, false)
  assert.equal(result.provider_or_model_call, false)
  assert.equal(result.payment_approval_or_execution, false)
})
