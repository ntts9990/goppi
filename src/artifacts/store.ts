import { basename, dirname, join, resolve } from "node:path"

import { DigestSchema } from "../contracts/common.js"
import type { DevelopmentStage } from "../contracts/stage.js"
import { DevelopmentStageSchema } from "../contracts/stage.js"
import {
  ProjectArtifactTooLargeError,
  ProjectReadBudgetExceededError,
  type ReadProjectByteBudget,
  readProjectFile,
} from "../project/artifacts.js"
import { RelativeProjectPathSchema } from "../project/contracts.js"
import { ProjectError } from "../project/errors.js"
import { writeImmutableProjectJson } from "../project/immutable-artifacts.js"
import {
  type StageArtifact,
  StageArtifactReferenceSchema,
  StageArtifactSchema,
  sealStageArtifactReference,
} from "./contracts.js"

const STORE_CODES = ["IDENTIFIER_INVALID", "IMMUTABLE_CONFLICT", "STORED_ARTIFACT_INVALID"] as const

export type ArtifactStoreErrorCode = (typeof STORE_CODES)[number]

export class ArtifactStoreError extends Error {
  readonly code: ArtifactStoreErrorCode

  constructor(
    code: ArtifactStoreErrorCode,
    readonly artifact: string,
    options?: ErrorOptions,
  ) {
    super(code, options)
    this.name = "ArtifactStoreError"
    this.code = code
  }
}

export class ArtifactStoreMissingError extends ArtifactStoreError {
  constructor(artifact: string) {
    super("STORED_ARTIFACT_INVALID", artifact)
  }
}

export type StageArtifactStore = Readonly<{
  get: (
    runId: string,
    stage: DevelopmentStage,
    stageInputDigest: string,
  ) => Promise<StageArtifact | undefined>
  put: (artifact: StageArtifact) => Promise<void>
}>

export type FileStageArtifactStore = StageArtifactStore &
  Readonly<{
    artifactPath: (runId: string, artifactDigest: string) => string
    referencePath: (runId: string, stage: DevelopmentStage, inputDigest: string) => string
  }>

export type FileStageArtifactStoreReadOptions = Readonly<{
  readonly referenceMaxBytes?: number
  readonly artifactMaxBytes?: number
  readonly budget?: ReadProjectByteBudget
}>

export function createFileStageArtifactStore(
  root: string,
  readOptions: FileStageArtifactStoreReadOptions = {},
): FileStageArtifactStore {
  const absoluteRoot = resolve(root)
  const projectRoot = dirname(absoluteRoot)
  const storeDirectory = parseStoreDirectory(basename(absoluteRoot))
  const artifactPath = (runId: string, artifactDigest: string): string =>
    join(
      absoluteRoot,
      "runs",
      digestName(parseDigest(runId, "run_id")),
      "artifacts",
      `${digestName(parseDigest(artifactDigest, "artifact_digest"))}.json`,
    )
  const referencePath = (runId: string, stage: DevelopmentStage, inputDigest: string): string =>
    join(
      absoluteRoot,
      "runs",
      digestName(parseDigest(runId, "run_id")),
      "stages",
      parseStage(stage),
      `${digestName(parseDigest(inputDigest, "stage_input_digest"))}.json`,
    )

  const artifactRelative = (runId: string, artifactDigest: string): string =>
    `${storeDirectory}/runs/${digestName(parseDigest(runId, "run_id"))}/artifacts/${digestName(parseDigest(artifactDigest, "artifact_digest"))}.json`
  const referenceRelative = (runId: string, stage: DevelopmentStage, inputDigest: string): string =>
    `${storeDirectory}/runs/${digestName(parseDigest(runId, "run_id"))}/stages/${parseStage(stage)}/${digestName(parseDigest(inputDigest, "stage_input_digest"))}.json`

  return {
    artifactPath,
    referencePath,
    async get(runId, stage, stageInputDigest) {
      const parsedRunId = parseDigest(runId, "run_id")
      const parsedStage = parseStage(stage)
      const parsedInputDigest = parseDigest(stageInputDigest, "stage_input_digest")
      const referenceLocation = referenceRelative(parsedRunId, parsedStage, parsedInputDigest)
      const reference = await readOptional(
        projectRoot,
        referenceLocation,
        StageArtifactReferenceSchema,
        {
          ...(readOptions.referenceMaxBytes === undefined
            ? {}
            : { maxBytes: readOptions.referenceMaxBytes }),
          ...(readOptions.budget === undefined ? {} : { budget: readOptions.budget }),
        },
      )
      if (reference === undefined) return undefined
      if (
        reference.run_id !== parsedRunId ||
        reference.stage !== parsedStage ||
        reference.stage_input_digest !== parsedInputDigest
      ) {
        throw new ArtifactStoreError("STORED_ARTIFACT_INVALID", "stage_reference")
      }
      const artifactLocation = artifactRelative(parsedRunId, reference.artifact_digest)
      const artifact = await readRequired(projectRoot, artifactLocation, StageArtifactSchema, {
        ...(readOptions.artifactMaxBytes === undefined
          ? {}
          : { maxBytes: readOptions.artifactMaxBytes }),
        ...(readOptions.budget === undefined ? {} : { budget: readOptions.budget }),
      })
      if (
        artifact.run_id !== parsedRunId ||
        artifact.stage !== parsedStage ||
        artifact.stage_input_digest !== parsedInputDigest ||
        artifact.content_digest !== reference.artifact_digest
      ) {
        throw new ArtifactStoreError("STORED_ARTIFACT_INVALID", "stage_artifact")
      }
      return artifact
    },
    async put(input) {
      const artifact = parseOrStoreError(StageArtifactSchema, input, "stage_artifact")
      const reference = sealStageArtifactReference({
        schema: "goppi.cycle_stage_reference.v1",
        run_id: artifact.run_id,
        stage: artifact.stage,
        stage_input_digest: artifact.stage_input_digest,
        artifact_digest: artifact.content_digest,
      })
      await writeImmutable(
        projectRoot,
        artifactRelative(artifact.run_id, artifact.content_digest),
        artifact,
      )
      await writeImmutable(
        projectRoot,
        referenceRelative(artifact.run_id, artifact.stage, artifact.stage_input_digest),
        reference,
      )
    },
  }
}

async function writeImmutable(root: string, path: string, value: unknown): Promise<void> {
  try {
    await writeImmutableProjectJson(root, path, value)
  } catch (cause) {
    if (cause instanceof ProjectError && cause.code === "IMMUTABLE_CONFLICT") {
      throw new ArtifactStoreError("IMMUTABLE_CONFLICT", basename(path), { cause })
    }
    throw cause
  }
}

async function readOptional<T>(
  root: string,
  path: string,
  schema: {
    readonly safeParse: (input: unknown) => { success: true; data: T } | { success: false }
  },
  options: Readonly<{ maxBytes?: number; budget?: ReadProjectByteBudget }> = {},
): Promise<T | undefined> {
  try {
    return parseOrStoreError(schema, JSON.parse(await readProjectFile(root, path, options)), path)
  } catch (cause) {
    if (isMissing(cause)) return undefined
    if (cause instanceof ProjectError) throw cause
    if (
      cause instanceof ProjectArtifactTooLargeError ||
      cause instanceof ProjectReadBudgetExceededError
    )
      throw cause
    if (cause instanceof ArtifactStoreError) throw cause
    throw new ArtifactStoreError("STORED_ARTIFACT_INVALID", path, { cause })
  }
}

async function readRequired<T>(
  root: string,
  path: string,
  schema: {
    readonly safeParse: (input: unknown) => { success: true; data: T } | { success: false }
  },
  options: Readonly<{ maxBytes?: number; budget?: ReadProjectByteBudget }> = {},
): Promise<T> {
  const value = await readOptional(root, path, schema, options)
  if (value === undefined) throw new ArtifactStoreMissingError(path)
  return value
}

function parseOrStoreError<T>(
  schema: {
    readonly safeParse: (input: unknown) => { success: true; data: T } | { success: false }
  },
  input: unknown,
  path: string,
): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new ArtifactStoreError("STORED_ARTIFACT_INVALID", path)
  return parsed.data
}

function digestName(digest: string): string {
  return digest.slice("sha256:".length)
}

function parseDigest(input: unknown, artifact: string): string {
  const parsed = DigestSchema.safeParse(input)
  if (!parsed.success) {
    throw new ArtifactStoreError("IDENTIFIER_INVALID", artifact, { cause: parsed.error })
  }
  return parsed.data
}

function parseStage(input: unknown): DevelopmentStage {
  const parsed = DevelopmentStageSchema.safeParse(input)
  if (!parsed.success) {
    throw new ArtifactStoreError("IDENTIFIER_INVALID", "stage", { cause: parsed.error })
  }
  return parsed.data
}

function parseStoreDirectory(input: unknown): string {
  const parsed = RelativeProjectPathSchema.safeParse(input)
  if (!parsed.success) {
    throw new ArtifactStoreError("IDENTIFIER_INVALID", "store_directory", {
      cause: parsed.error,
    })
  }
  if (parsed.data.includes("/")) {
    throw new ArtifactStoreError("IDENTIFIER_INVALID", "store_directory")
  }
  return parsed.data
}

function isMissing(cause: unknown): boolean {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
}
