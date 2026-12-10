import { canonicalJson } from "../content-addressing/canonical-json.js"
import { resolveProjectArtifactPath } from "../project/artifacts.js"
import { ProjectError } from "../project/errors.js"
import { writeImmutableProjectBatch } from "../project/immutable-artifacts.js"
import type { ProposalArtifact } from "./contracts.js"
import { ProposalArtifactSchema } from "./contracts.js"
import { ProposalError } from "./errors.js"

export type StoredProposal = Readonly<{
  readonly artifactPath: string
  readonly diffPath: string
}>

export type ProposalStore = Readonly<{
  readonly put: (artifact: ProposalArtifact) => Promise<StoredProposal>
}>

export function createFileProposalStore(projectRoot: string): ProposalStore {
  return {
    async put(input) {
      const parsed = ProposalArtifactSchema.safeParse(input)
      if (!parsed.success) {
        throw new ProposalError("IMMUTABLE_CONFLICT", "invalid proposal artifact")
      }
      const artifact = parsed.data
      const digestName = artifact.content_digest.slice("sha256:".length)
      const artifactRelative = `.goppi/proposals/${digestName}.json`
      const diffRelative = `.goppi/proposals/${digestName}.diff`
      try {
        await writeImmutableProjectBatch(projectRoot, [
          { path: artifactRelative, content: `${canonicalJson(artifact)}\n` },
          { path: diffRelative, content: artifact.unified_diff },
        ])
        return {
          artifactPath: await resolveProjectArtifactPath(projectRoot, artifactRelative),
          diffPath: await resolveProjectArtifactPath(projectRoot, diffRelative),
        }
      } catch (cause) {
        if (cause instanceof ProjectError) {
          if (cause.code === "PATH_INVALID" || cause.code === "PATH_SYMLINK_REJECTED")
            throw new ProposalError("STORE_PATH_REJECTED", "proposal storage path rejected")
          if (cause.code === "IMMUTABLE_CONFLICT")
            throw new ProposalError("IMMUTABLE_CONFLICT", "stored proposal artifacts conflict")
        }
        throw new ProposalError("STORE_WRITE_FAILED", "proposal publication did not complete")
      }
    },
  }
}
