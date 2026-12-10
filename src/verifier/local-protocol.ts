/** JSON stdio v2 binds task and verifier identities independently of the process backend. */

export type {
  DockerVerifierExpectedV2 as LocalVerifierExpectedV2,
  DockerVerifierParsedResult as LocalVerifierParsedResult,
  DockerVerifierPlanInputV2 as LocalVerifierPlanInputV2,
  FinalVerifierParsedResult,
  FinalVerifierPlanInputV2,
} from "./docker-protocol.js"
export {
  calculateLocalVerifierAnswerCommitment,
  calculateLocalVerifierInstructionDigest,
  createDockerVerifierExecutionPlanV2 as createLocalVerifierExecutionPlanV2,
  createFinalVerifierExecutionPlanV2,
  dockerVerifierInputOverflow as localVerifierInputOverflow,
  finalVerifierInputOverflow,
  inspectFinalVerifierRequestV2,
  inspectLocalVerifierRequestV2,
  parseDockerVerifierResponseV2 as parseLocalVerifierResponseV2,
  parseFinalVerifierResponseV2,
} from "./docker-protocol.js"
export { type FinalVerifierExpectedV2, FinalVerifierExpectedV2Schema } from "./final-expected.js"
