import { join } from "node:path"

import { z } from "zod"

import {
  type StageArtifact,
  StageArtifactSchema,
  StageArtifactV1Schema,
  StageArtifactV2Schema,
} from "../../artifacts/contracts.js"
import {
  ArtifactStoreMissingError,
  createFileStageArtifactStore,
  type StageArtifactStore,
} from "../../artifacts/store.js"
import { DigestSchema } from "../../contracts/common.js"
import { type DevelopmentStage, DevelopmentStageSchema } from "../../contracts/stage.js"
import {
  StoredArtifactAttestationSchema,
  sealStoredArtifactAttestation,
  verifyStoredArtifactAuthentication,
} from "../../measurement/stored-artifact-attestation.js"
import { type ReadProjectByteBudget, readProjectFile } from "../../project/artifacts.js"
import { writeImmutableProjectJson } from "../../project/immutable-artifacts.js"
import { isMissing } from "../../project/private-filesystem.js"
import { type PackageMeasurement, processPackageMeasurement } from "../package-measurement.js"

const PreparedStageV1Schema = z
  .object({
    schema: z.literal("goppi.local_prepared_stage.v1"),
    artifact: StageArtifactV1Schema,
    attestation: StoredArtifactAttestationSchema,
  })
  .strict()
  .readonly()
const PreparedStageSchema = z.discriminatedUnion("schema", [
  PreparedStageV1Schema,
  PreparedStageV1Schema.unwrap()
    .extend({
      schema: z.literal("goppi.local_prepared_stage.v2"),
      artifact: StageArtifactV2Schema,
    })
    .strict()
    .readonly(),
])

/** Read-only closure verification: never repairs or materializes either stored representation. */
export async function readAuthenticatedLocalPreparedStage(input: {
  readonly projectRoot: string
  readonly key: Uint8Array
  readonly executionIdentityDigest: string
  readonly runId: string
  readonly stage: DevelopmentStage
  readonly stageInputDigest: string
  readonly verifyArtifact?: (artifact: StageArtifact) => Promise<void>
  readonly maxBytes?: number
  readonly readBudget?: ReadProjectByteBudget
  readonly deadline?: number
}): Promise<
  Readonly<{
    artifact: StageArtifact
    attestation: z.infer<typeof StoredArtifactAttestationSchema>
  }>
> {
  const beforeRead = () => {
    if (input.deadline !== undefined && performance.now() > input.deadline)
      throw new Error("LOCAL_STAGE_READ_LIMIT_EXCEEDED")
  }
  beforeRead()
  let prepared: z.infer<typeof PreparedStageSchema>
  try {
    prepared = PreparedStageSchema.parse(
      JSON.parse(
        await readProjectFile(
          input.projectRoot,
          preparedPath(input.runId, input.stage, input.stageInputDigest),
          {
            maxBytes: input.maxBytes ?? 32 * 1024 * 1024,
            ...(input.readBudget === undefined ? {} : { budget: input.readBudget }),
          },
        ),
      ),
    )
  } catch (cause) {
    if (isMissing(cause)) throw new Error("LOCAL_STAGE_AUTHENTICATION_MISSING")
    throw cause
  }
  beforeRead()
  const { artifact, attestation } = prepared
  if (
    artifact.run_id !== input.runId ||
    artifact.stage !== input.stage ||
    artifact.stage_input_digest !== input.stageInputDigest ||
    attestation.run_id !== input.runId ||
    attestation.stage !== input.stage ||
    attestation.stage_input_digest !== input.stageInputDigest ||
    attestation.artifact_digest !== artifact.content_digest ||
    attestation.ledger_digest !== DigestSchema.parse(input.executionIdentityDigest) ||
    !verifyStoredArtifactAuthentication(attestation, Uint8Array.from(input.key))
  )
    throw new Error("LOCAL_STAGE_AUTHENTICATION_FAILED")
  if (artifact.schema === "goppi.cycle_stage_artifact.v2") {
    if (input.verifyArtifact === undefined) throw new Error("LOCAL_REPEAT_VALIDATOR_UNAVAILABLE")
    await input.verifyArtifact(artifact)
  }
  beforeRead()
  let stored: StageArtifact | undefined
  try {
    stored = await createFileStageArtifactStore(join(input.projectRoot, ".goppi"), {
      referenceMaxBytes: 1 * 1024 * 1024,
      artifactMaxBytes: input.maxBytes ?? 32 * 1024 * 1024,
      ...(input.readBudget === undefined ? {} : { budget: input.readBudget }),
    }).get(input.runId, input.stage, input.stageInputDigest)
  } catch (cause) {
    if (isMissing(cause) || cause instanceof ArtifactStoreMissingError)
      throw new Error("LOCAL_STAGE_AUTHENTICATION_MISSING")
    throw cause
  }
  beforeRead()
  if (stored === undefined) throw new Error("LOCAL_STAGE_AUTHENTICATION_MISSING")
  if (stored.content_digest !== artifact.content_digest)
    throw new Error("LOCAL_STAGE_AUTHENTICATION_FAILED")
  return { artifact, attestation }
}

/** Reads only the authenticated local seal that records which build published this stage. */
export async function readAuthenticatedLocalStageAttestation(input: {
  readonly projectRoot: string
  readonly key: Uint8Array
  readonly executionIdentityDigest: string
  readonly runId: string
  readonly stage: DevelopmentStage
  readonly stageInputDigest: string
  readonly artifact: StageArtifact
  readonly readBudget?: ReadProjectByteBudget
  readonly deadline?: number
}): Promise<z.infer<typeof StoredArtifactAttestationSchema>> {
  const beforeRead = () => {
    if (input.deadline !== undefined && performance.now() > input.deadline)
      throw new Error("LOCAL_STAGE_READ_LIMIT_EXCEEDED")
  }
  beforeRead()
  let prepared: z.infer<typeof PreparedStageSchema>
  try {
    prepared = PreparedStageSchema.parse(
      JSON.parse(
        await readProjectFile(
          input.projectRoot,
          preparedPath(input.runId, input.stage, input.stageInputDigest),
          {
            maxBytes: 32 * 1024 * 1024,
            ...(input.readBudget === undefined ? {} : { budget: input.readBudget }),
          },
        ),
      ),
    )
  } catch (cause) {
    if (isMissing(cause)) throw new Error("LOCAL_STAGE_AUTHENTICATION_MISSING")
    throw cause
  }
  beforeRead()
  const { artifact, attestation } = prepared
  if (
    artifact.schema !== input.artifact.schema ||
    artifact.content_digest !== input.artifact.content_digest ||
    artifact.run_id !== input.runId ||
    artifact.stage !== input.stage ||
    artifact.stage_input_digest !== input.stageInputDigest ||
    attestation.run_id !== input.runId ||
    attestation.stage !== input.stage ||
    attestation.stage_input_digest !== input.stageInputDigest ||
    attestation.artifact_digest !== input.artifact.content_digest ||
    attestation.ledger_digest !== DigestSchema.parse(input.executionIdentityDigest) ||
    !verifyStoredArtifactAuthentication(attestation, Uint8Array.from(input.key))
  )
    throw new Error("LOCAL_STAGE_AUTHENTICATION_FAILED")
  beforeRead()
  return attestation
}

/**
 * Publishes authenticated bytes first so a crash cannot leave an artifact that must be re-signed.
 * Each new stage records the goppi build that sealed it: the package measurement starts with the
 * store and is confirmed again just before each stage is sealed.
 */
export function createLocalStageStore(input: {
  readonly projectRoot: string
  readonly key: Uint8Array
  readonly executionIdentityDigest: string
  readonly baseStore?: StageArtifactStore
  readonly verifyArtifact?: (artifact: StageArtifact) => Promise<void>
  readonly beforePublish?: () => Promise<void> | void
  readonly afterBeforePublish?: () => void
  readonly beforeSeal?: () => void
  readonly beforeCommit?: () => void
  readonly signal?: AbortSignal
  /** Fixture seam: a measurement of another package in place of this process's own. */
  readonly packageMeasurement?: PackageMeasurement
}): Readonly<{
  artifactStore: StageArtifactStore
  attestStoredArtifact: (
    artifact: StageArtifact,
  ) => Promise<z.infer<typeof StoredArtifactAttestationSchema>>
}> {
  const ledgerDigest = DigestSchema.parse(input.executionIdentityDigest)
  const key = Uint8Array.from(input.key)
  const base = input.baseStore ?? createFileStageArtifactStore(join(input.projectRoot, ".goppi"))
  const measurement = input.packageMeasurement ?? processPackageMeasurement
  void measurement.start(input.signal)

  const load = async (runId: string, stage: DevelopmentStage, stageInputDigest: string) => {
    let prepared: z.infer<typeof PreparedStageSchema>
    try {
      prepared = PreparedStageSchema.parse(
        JSON.parse(
          await readProjectFile(input.projectRoot, preparedPath(runId, stage, stageInputDigest)),
        ),
      )
    } catch (cause) {
      if (isMissing(cause)) return undefined
      throw cause
    }
    const { artifact, attestation } = prepared
    if (
      artifact.run_id !== runId ||
      artifact.stage !== stage ||
      artifact.stage_input_digest !== stageInputDigest ||
      attestation.run_id !== runId ||
      attestation.stage !== stage ||
      attestation.stage_input_digest !== stageInputDigest ||
      attestation.artifact_digest !== artifact.content_digest ||
      attestation.ledger_digest !== ledgerDigest ||
      !verifyStoredArtifactAuthentication(attestation, key)
    )
      throw new Error("LOCAL_STAGE_AUTHENTICATION_FAILED")
    return prepared
  }

  return {
    artifactStore: {
      async get(runId, stage, stageInputDigest) {
        const prepared = await load(runId, stage, stageInputDigest)
        if (prepared?.artifact.schema === "goppi.cycle_stage_artifact.v2") {
          if (input.verifyArtifact === undefined)
            throw new Error("LOCAL_REPEAT_VALIDATOR_UNAVAILABLE")
          await input.verifyArtifact(prepared.artifact)
        }
        const stored = await base.get(runId, stage, stageInputDigest)
        if (prepared === undefined) {
          if (stored !== undefined) throw new Error("LOCAL_STAGE_AUTHENTICATION_MISSING")
          return undefined
        }
        if (stored !== undefined && stored.content_digest !== prepared.artifact.content_digest)
          throw new Error("LOCAL_STAGE_AUTHENTICATION_FAILED")
        if (stored === undefined) await base.put(prepared.artifact)
        return prepared.artifact
      },
      async put(value) {
        await input.beforePublish?.()
        input.afterBeforePublish?.()
        const artifact = StageArtifactSchema.parse(value)
        const producerBuild = await measurement.confirm(input.signal)
        input.beforeSeal?.()
        const attestation = sealStoredArtifactAttestation(
          {
            schema: "goppi.stored_artifact_attestation.v2",
            run_id: artifact.run_id,
            stage: artifact.stage,
            stage_input_digest: artifact.stage_input_digest,
            artifact_digest: artifact.content_digest,
            ledger_digest: ledgerDigest,
            producer_build: producerBuild,
          },
          key,
        )
        await writeImmutableProjectJson(
          input.projectRoot,
          preparedPath(artifact.run_id, artifact.stage, artifact.stage_input_digest),
          {
            schema:
              artifact.schema === "goppi.cycle_stage_artifact.v2"
                ? "goppi.local_prepared_stage.v2"
                : "goppi.local_prepared_stage.v1",
            artifact,
            attestation,
          },
          input.beforeCommit === undefined ? {} : { beforeCommit: input.beforeCommit },
        )
        await base.put(artifact)
      },
    },
    async attestStoredArtifact(artifact) {
      const prepared = await load(artifact.run_id, artifact.stage, artifact.stage_input_digest)
      if (prepared === undefined || prepared.artifact.content_digest !== artifact.content_digest)
        throw new Error("LOCAL_STAGE_AUTHENTICATION_MISSING")
      return prepared.attestation
    },
  }
}

function preparedPath(runId: string, stage: DevelopmentStage, stageInputDigest: string): string {
  return `.goppi/runs/${DigestSchema.parse(runId).slice(7)}/local-stages/${DevelopmentStageSchema.parse(stage)}/${DigestSchema.parse(stageInputDigest).slice(7)}.json`
}
