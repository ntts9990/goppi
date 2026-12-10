import assert from "node:assert/strict"
import { assertSupportedPublicApi } from "./supported-public-api.mjs"

const packageFacade = await import("../../dist/index.mjs")

assertSupportedPublicApi(packageFacade)

const {
  BindingFailureCode,
  bindVerifierOutcomes,
  PatchStateSchema,
  SplitPolicySchema,
  adaptPiJson,
  assignSplit,
  canTransition,
  VerifierBindingError,
  VerifierEvidenceBundleSchema,
} = packageFacade

assert.equal(PatchStateSchema.parse("indeterminate"), "indeterminate")
assert.equal(canTransition("screened", "confirmed"), true)
assert.equal(canTransition("rejected", "screened"), false)
assert.equal(typeof adaptPiJson, "function")
assert.equal(typeof bindVerifierOutcomes, "function")
assert.equal(VerifierEvidenceBundleSchema.safeParse({}).success, false)
assert.throws(
  () => bindVerifierOutcomes({}),
  (error) =>
    error instanceof VerifierBindingError && error.code === BindingFailureCode.invalidInput,
)
const splitPolicy = SplitPolicySchema.parse({
  schema: "goppi.split_policy.v1",
  algorithm: "sha256_threshold_v1",
  salt: "goppi-evalset-v1",
  confirm_fraction: 0.5,
})
assert.equal(assignSplit("case-002", splitPolicy), "confirm")
