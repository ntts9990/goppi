import { expect } from "vitest"

import type { EvidenceBundleV2Schema } from "../../src/evidence/evidence-contract.js"
import type { GateClaimPolicySchema } from "../../src/evidence/gate-claim-policy.js"

export type ContractParseResult =
  | ReturnType<typeof EvidenceBundleV2Schema.safeParse>
  | ReturnType<typeof GateClaimPolicySchema.safeParse>

export function expectDigestFailure(result: ContractParseResult): void {
  expect(result.success).toBe(false)
  if (result.success) {
    return
  }
  expect(result.error.issues.some((issue) => issue.path[0] === "content_digest")).toBe(true)
}

export function assertNever(value: never): never {
  throw new Error(`unexpected evidence signal: ${JSON.stringify(value)}`)
}
