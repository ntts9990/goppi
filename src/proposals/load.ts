import { canonicalJson } from "../content-addressing/canonical-json.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectFileOptions,
  readProjectFile,
} from "../project/artifacts.js"
import { type ProposalArtifact, ProposalArtifactSchema } from "./contracts.js"
import { ProposalError } from "./errors.js"

export async function loadStoredProposal(
  projectRoot: string,
  contentDigest: string,
  options: ReadProjectFileOptions = {},
): Promise<ProposalArtifact> {
  if (!/^sha256:[a-f0-9]{64}$/.test(contentDigest)) {
    throw new ProposalError("IMMUTABLE_CONFLICT", "invalid proposal digest")
  }
  const digestName = contentDigest.slice("sha256:".length)
  let artifactBytes: string
  let diffBytes: string
  try {
    artifactBytes = await readProjectFile(
      projectRoot,
      `.goppi/proposals/${digestName}.json`,
      options,
    )
    diffBytes = await readProjectFile(projectRoot, `.goppi/proposals/${digestName}.diff`, options)
  } catch (cause) {
    if (
      cause instanceof ProjectArtifactTooLargeError ||
      cause instanceof ProjectReadBudgetExceededError
    )
      throw cause
    throw new ProposalError("IMMUTABLE_CONFLICT", "stored proposal is unavailable")
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(artifactBytes)
  } catch {
    throw new ProposalError("IMMUTABLE_CONFLICT", "stored proposal JSON is invalid")
  }
  const parsed = ProposalArtifactSchema.safeParse(decoded)
  if (
    !parsed.success ||
    parsed.data.content_digest !== contentDigest ||
    artifactBytes !== `${canonicalJson(parsed.data)}\n` ||
    diffBytes !== parsed.data.unified_diff
  ) {
    throw new ProposalError("IMMUTABLE_CONFLICT", "stored proposal artifacts disagree")
  }
  return parsed.data
}
