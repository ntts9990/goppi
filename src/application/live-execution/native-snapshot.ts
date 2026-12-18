import { join } from "node:path"
import { canonicalJson } from "../../content-addressing/canonical-json.js"
import type { HarnessManifest } from "../../contracts/common.js"
import { componentForHarnessPath } from "../../contracts/harness-path.js"
import { type ProposalArtifact, ProposalArtifactSchema } from "../../proposals/contracts.js"
import {
  calculateHarnessFileDigest,
  calculateHarnessManifestDigest,
} from "../../proposals/digests.js"
import type { NativeHarnessSnapshotBind } from "../../runtime/native-contracts.js"
import {
  applySingleFileDiff,
  type GeneratedHarnessControl,
  type HarnessInventory,
  manifestForFiles,
  readPublishedFile,
  validateInventoryUnchanged,
  validateRunRoot,
} from "./harness-snapshot.js"
import { publishNativeSnapshot } from "./native-snapshot-publication.js"
import { validateNativeHarnessSnapshot } from "./native-snapshot-validation.js"

export { validateNativeHarnessSnapshot } from "./native-snapshot-validation.js"
export type NativeHarnessSnapshot = Readonly<{
  reference: NativeHarnessSnapshotBind
  harness_version: string
  manifest: HarnessManifest
  files: readonly Readonly<{ path: string; digest: string; bytes: number }>[]
}>
export async function exportNativeBaselineSnapshot(
  runRoot: string,
  inventory: HarnessInventory,
  generatedControls: readonly GeneratedHarnessControl[] = [],
): Promise<NativeHarnessSnapshot> {
  await validateNativeInventoryUnchanged(inventory)
  return publishNativeSnapshot(
    runRoot,
    "baseline",
    inventory.files,
    inventory.manifest,
    generatedControls,
    () => validateNativeInventoryUnchanged(inventory),
  )
}

export async function materializeNativeCandidateSnapshot(
  runRoot: string,
  baseline: NativeHarnessSnapshot,
  proposalInput: ProposalArtifact,
  generatedControls:
    | readonly GeneratedHarnessControl[]
    | ((
        files: readonly Readonly<
          Pick<
            HarnessInventory["files"][number],
            "path" | "component" | "content" | "digest" | "bytes"
          >
        >[],
      ) => readonly GeneratedHarnessControl[]) = [],
): Promise<NativeHarnessSnapshot> {
  const proposal = ProposalArtifactSchema.parse(proposalInput)
  if (
    proposal.manifest.parent.harness_version !== baseline.harness_version ||
    canonicalJson(proposal.manifest.parent.manifest) !== canonicalJson(baseline.manifest)
  ) {
    throw new TypeError("PROPOSAL_PARENT_MISMATCH")
  }
  const { projectRoot } = await validateRunRoot(runRoot)
  const validatedBaseline = await validateNativeHarnessSnapshot(projectRoot, baseline.reference)
  const sourceFiles = await Promise.all(
    validatedBaseline.manifest.source_files.map(async (file) => {
      const exportedPath = file.path
      const harnessPath = `harness/${exportedPath}`
      const component = componentForHarnessPath(harnessPath)
      if (component === null) throw new TypeError("BASELINE_SOURCE_INVALID")
      const content = await readPublishedFile(join(validatedBaseline.sourcePath, exportedPath))
      return Object.freeze({
        path: harnessPath,
        component,
        content,
        digest: calculateHarnessFileDigest(content),
        bytes: Buffer.byteLength(content, "utf8"),
      })
    }),
  )
  const targetIndex = sourceFiles.findIndex((file) => file.path === proposal.target.path)
  if (targetIndex < 0) throw new TypeError("PROPOSAL_TARGET_MISSING")
  const target = sourceFiles[targetIndex]
  if (target === undefined || target.digest !== proposal.target.before_digest) {
    throw new TypeError("PROPOSAL_BEFORE_MISMATCH")
  }
  const afterContent = applySingleFileDiff(target.content, proposal.unified_diff, target.path)
  if (calculateHarnessFileDigest(afterContent) !== proposal.target.after_digest) {
    throw new TypeError("PROPOSAL_AFTER_MISMATCH")
  }
  sourceFiles[targetIndex] = Object.freeze({
    ...target,
    content: afterContent,
    digest: proposal.target.after_digest,
    bytes: Buffer.byteLength(afterContent, "utf8"),
  })
  const manifest = manifestForFiles(sourceFiles)
  if (
    canonicalJson(manifest) !== canonicalJson(proposal.manifest.candidate.manifest) ||
    calculateHarnessManifestDigest(manifest) !== proposal.manifest.candidate.harness_version
  ) {
    throw new TypeError("PROPOSAL_MANIFEST_MISMATCH")
  }
  return publishNativeSnapshot(
    runRoot,
    "candidate",
    sourceFiles,
    manifest,
    typeof generatedControls === "function" ? generatedControls(sourceFiles) : generatedControls,
    () => validateNativeHarnessSnapshot(projectRoot, baseline.reference),
  )
}

async function validateNativeInventoryUnchanged(inventory: HarnessInventory): Promise<void> {
  try {
    await validateInventoryUnchanged(inventory)
  } catch (cause) {
    if (cause instanceof TypeError && cause.message === "HARNESS_SOURCE_CHANGED")
      throw new TypeError("SNAPSHOT_IDENTITY_MISMATCH", { cause })
    throw cause
  }
}
