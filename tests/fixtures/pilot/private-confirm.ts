import { calculateLengthPrefixedSha256 } from "../../../src/content-addressing/length-prefixed-sha256.js"
import { createPrivateConfirmArtifact } from "../../../src/evalset/private-confirm-contracts.js"
import { partitionEvalset } from "../../../src/evalset/split.js"

import { createSyntheticPilotEvalset } from "./synthetic-evalset.js"

const PRIVATE_CONFIRM_MARKER = "synthetic-private-confirm-material"

export function createSyntheticPrivateConfirmArtifact() {
  const evalset = createSyntheticPilotEvalset()
  const partition = partitionEvalset(evalset)
  const confirm_cases = partition.confirm.map((evalCase) => ({
    case_id: evalCase.case_id,
    instruction: `${PRIVATE_CONFIRM_MARKER}:${evalCase.case_id}:instruction`,
    verifier_body: `${PRIVATE_CONFIRM_MARKER}:${evalCase.case_id}:verifier`,
    content_digest: calculateLengthPrefixedSha256([PRIVATE_CONFIRM_MARKER, evalCase.case_id]),
  }))

  return createPrivateConfirmArtifact({
    evalset_digest: evalset.content_digest,
    confirm_cases,
  })
}

export { PRIVATE_CONFIRM_MARKER }
