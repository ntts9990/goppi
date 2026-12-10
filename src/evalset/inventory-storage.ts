import { z } from "zod"

import { DigestSchema } from "../contracts/common.js"
import {
  preflightImmutableProjectJson,
  writeImmutableProjectJson,
} from "../project/immutable-artifacts.js"
import { GOPPI_LAYOUT } from "../project/layout.js"
import { GitCandidateInventorySchema } from "./draft-inventory.js"
import { TaskDraftSchema } from "./draft-task.js"

const StoreInventoryArtifactsInputSchema = z
  .object({
    project_root: z.string().min(1),
    inventory: GitCandidateInventorySchema,
    drafts: z.array(TaskDraftSchema).readonly(),
  })
  .strict()
  .readonly()

export const StoredInventoryArtifactsSchema = z
  .object({
    inventory_digest: DigestSchema,
    inventory_path: z.string().startsWith(`${GOPPI_LAYOUT.evalsetInventory}/`),
    draft_artifacts: z
      .array(
        z
          .object({
            draft_digest: DigestSchema,
            path: z.string().startsWith(`${GOPPI_LAYOUT.evalsetCandidates}/`),
          })
          .strict()
          .readonly(),
      )
      .readonly(),
  })
  .strict()
  .readonly()
export type StoredInventoryArtifacts = z.infer<typeof StoredInventoryArtifactsSchema>

export async function storeInventoryArtifacts(input: unknown): Promise<StoredInventoryArtifacts> {
  const parsed = StoreInventoryArtifactsInputSchema.parse(input)
  const inventoryPath = artifactPath(GOPPI_LAYOUT.evalsetInventory, parsed.inventory.content_digest)
  const draftWrites = parsed.drafts.map((draft) => ({
    artifact: {
      draft_digest: draft.content_digest,
      path: artifactPath(GOPPI_LAYOUT.evalsetCandidates, draft.content_digest),
    },
    draft,
  }))
  await preflightImmutableProjectJson(parsed.project_root, inventoryPath, parsed.inventory)
  for (const { artifact, draft } of draftWrites) {
    await preflightImmutableProjectJson(parsed.project_root, artifact.path, draft)
  }
  await writeImmutableProjectJson(parsed.project_root, inventoryPath, parsed.inventory)
  for (const { artifact, draft } of draftWrites) {
    await writeImmutableProjectJson(parsed.project_root, artifact.path, draft)
  }
  return StoredInventoryArtifactsSchema.parse({
    inventory_digest: parsed.inventory.content_digest,
    inventory_path: inventoryPath,
    draft_artifacts: draftWrites.map(({ artifact }) => artifact),
  })
}

function artifactPath(directory: string, digest: string): string {
  return `${directory}/${digest.slice("sha256:".length)}.json`
}
