import { z } from "zod"
import { calculateLengthPrefixedSha256 } from "../../content-addressing/length-prefixed-sha256.js"
import type { ReadProjectByteBudget } from "../../project/artifacts.js"
import {
  readAuthenticatedArtifact,
  writeAuthenticatedArtifact,
} from "../../project/authenticated-artifacts.js"
import {
  type EvaluationUnitIdentity,
  EvaluationUnitIdentityProjectionSchema,
  type PreparedCaseCheckpoint,
  PreparedCaseCheckpointSchema,
  type PreparedCasePayload,
  sameEvaluationUnitIdentity,
  sealPreparedCase,
  verifyPreparedCase,
} from "./evaluation-checkpoint-contracts.js"
import {
  type AnyProducerFailureCheckpoint,
  type ProducerFailureCheckpoint,
  ProducerFailureCheckpointSchema,
  ProducerFailureCheckpointV2Schema,
  ProducerFailureCheckpointV3Schema,
  type ProducerFailurePayload,
  type ProducerFailurePayloadV3,
  sealProducerFailure,
  sealProducerFailureV3,
  verifyAnyProducerFailure,
  verifyProducerFailure,
} from "./producer-failure-checkpoint.js"
import {
  type AnyProducerOutputCheckpoint,
  type ProducerOutputCheckpoint,
  ProducerOutputCheckpointSchema,
  ProducerOutputCheckpointV2Schema,
  type ProducerOutputPayload,
  type ProducerOutputPayloadV2,
  sealProducerOutput,
  sealProducerOutputV2,
  verifyAnyProducerOutput,
  verifyProducerOutput,
} from "./producer-output-checkpoint.js"
import {
  type ScorerSettlementCheckpoint,
  ScorerSettlementCheckpointSchema,
  type ScorerSettlementContext,
  type ScorerSettlementInput,
  sealScorerSettlement,
  verifyScorerSettlement,
} from "./scorer-settlement.js"

export const PREPARED_CASE_MAX_BYTES = 8 * 1_024 * 1_024
export const PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES = 256 * 1_024
export const SCORER_SETTLEMENT_MAX_BYTES = 256 * 1_024

/** Hash the full identity so private case labels never become path components. */
function checkpointIdentity(input: EvaluationUnitIdentity) {
  const identity = EvaluationUnitIdentityProjectionSchema.parse(input)
  const leaf = calculateLengthPrefixedSha256([
    "goppi:isolated-json-prepared-path:v1",
    identity.run_id,
    identity.stage,
    identity.stage_input_digest,
    String(identity.repeat_count),
    String(identity.repeat_index),
    identity.evidence_run_id,
    identity.arm,
    identity.case_id,
  ]).slice(7)
  return { identity, leaf }
}

export function preparedCaseCheckpointPath(input: EvaluationUnitIdentity): string {
  const { identity, leaf } = checkpointIdentity(input)
  return `.goppi/runs/${identity.run_id.slice(7)}/isolated-json-prepared/${leaf}.json`
}

export function producerCheckpointPath(input: EvaluationUnitIdentity): string {
  const { identity, leaf } = checkpointIdentity(input)
  return `.goppi/runs/${identity.run_id.slice(7)}/isolated-json-producer/${leaf}.json`
}

export function scorerSettlementCheckpointPath(input: EvaluationUnitIdentity): string {
  const { identity, leaf } = checkpointIdentity(input)
  return `.goppi/runs/${identity.run_id.slice(7)}/isolated-json-scorer/${leaf}.json`
}

export async function writePreparedCaseCheckpoint(
  projectRoot: string,
  payload: PreparedCasePayload,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<PreparedCaseCheckpoint> {
  const checkpoint = sealPreparedCase(payload, key)
  await writeAuthenticatedArtifact(
    projectRoot,
    preparedCaseCheckpointPath(checkpoint),
    PreparedCaseCheckpointSchema,
    verifyPreparedCase,
    key,
    PREPARED_CASE_MAX_BYTES,
    checkpoint,
    budget,
  )
  return checkpoint
}

export async function readPreparedCaseCheckpoint(
  projectRoot: string,
  identityInput: EvaluationUnitIdentity,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<PreparedCaseCheckpoint | undefined> {
  const identity = EvaluationUnitIdentityProjectionSchema.parse(identityInput)
  const checkpoint = await readAuthenticatedArtifact(
    projectRoot,
    preparedCaseCheckpointPath(identity),
    PreparedCaseCheckpointSchema,
    verifyPreparedCase,
    key,
    { maxBytes: PREPARED_CASE_MAX_BYTES, budget },
  )
  if (checkpoint === undefined) return undefined
  if (!sameEvaluationUnitIdentity(checkpoint, identity)) {
    throw new TypeError("PREPARED_CASE_IDENTITY_MISMATCH")
  }
  return checkpoint
}

export async function writeProducerOutputCheckpoint(
  projectRoot: string,
  payload: ProducerOutputPayload,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<ProducerOutputCheckpoint> {
  const checkpoint = sealProducerOutput(payload, key)
  await writeAuthenticatedArtifact(
    projectRoot,
    producerCheckpointPath(checkpoint),
    ProducerOutputCheckpointSchema,
    verifyProducerOutput,
    key,
    PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES,
    checkpoint,
    budget,
  )
  return checkpoint
}

export async function writeProducerFailureCheckpoint(
  projectRoot: string,
  payload: ProducerFailurePayload,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<ProducerFailureCheckpoint> {
  const checkpoint = sealProducerFailure(payload, key)
  await writeAuthenticatedArtifact(
    projectRoot,
    producerCheckpointPath(checkpoint),
    ProducerFailureCheckpointSchema,
    verifyProducerFailure,
    key,
    PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES,
    checkpoint,
    budget,
  )
  return checkpoint
}

export async function writeProducerOutputCheckpointV2(
  projectRoot: string,
  payload: ProducerOutputPayloadV2,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<
  Extract<AnyProducerOutputCheckpoint, { schema: "goppi.isolated_json_producer_output.v2" }>
> {
  const checkpoint = sealProducerOutputV2(payload, key)
  await writeAuthenticatedArtifact(
    projectRoot,
    producerCheckpointPath(checkpoint),
    ProducerOutputCheckpointV2Schema,
    verifyAnyProducerOutput,
    key,
    PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES,
    checkpoint,
    budget,
  )
  return checkpoint
}

export async function writeProducerFailureCheckpointV3(
  projectRoot: string,
  payload: ProducerFailurePayloadV3,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<
  Extract<AnyProducerFailureCheckpoint, { schema: "goppi.isolated_json_producer_failure.v3" }>
> {
  const checkpoint = sealProducerFailureV3(payload, key)
  await writeAuthenticatedArtifact(
    projectRoot,
    producerCheckpointPath(checkpoint),
    ProducerFailureCheckpointV3Schema,
    verifyAnyProducerFailure,
    key,
    PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES,
    checkpoint,
    budget,
  )
  return checkpoint
}

const ProducerCheckpointSchema = z.union([
  ProducerOutputCheckpointSchema,
  ProducerOutputCheckpointV2Schema,
  ProducerFailureCheckpointSchema,
  ProducerFailureCheckpointV2Schema,
  ProducerFailureCheckpointV3Schema,
])
export type ProducerCheckpoint = AnyProducerOutputCheckpoint | AnyProducerFailureCheckpoint

export async function readProducerCheckpoint(
  projectRoot: string,
  identityInput: EvaluationUnitIdentity,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<ProducerCheckpoint | undefined> {
  const identity = EvaluationUnitIdentityProjectionSchema.parse(identityInput)
  const checkpoint = await readAuthenticatedArtifact(
    projectRoot,
    producerCheckpointPath(identity),
    ProducerCheckpointSchema,
    (record, integrityKey) => {
      const parsed = ProducerCheckpointSchema.parse(record)
      if (parsed.schema === "goppi.isolated_json_producer_output.v1")
        return verifyProducerOutput(parsed, integrityKey)
      if (parsed.schema === "goppi.isolated_json_producer_output.v2")
        return verifyAnyProducerOutput(parsed, integrityKey)
      if (parsed.schema === "goppi.isolated_json_producer_failure.v1")
        return verifyProducerFailure(parsed, integrityKey)
      return verifyAnyProducerFailure(parsed, integrityKey)
    },
    key,
    { maxBytes: PRODUCER_OUTPUT_CHECKPOINT_MAX_BYTES, budget },
  )
  if (checkpoint === undefined) return undefined
  if (!sameEvaluationUnitIdentity(checkpoint, identity))
    throw new TypeError("PRODUCER_CHECKPOINT_IDENTITY_MISMATCH")
  return checkpoint
}

export async function writeScorerSettlementCheckpoint(
  projectRoot: string,
  input: ScorerSettlementInput,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<ScorerSettlementCheckpoint> {
  const checkpoint = sealScorerSettlement(input, key)
  const context: ScorerSettlementContext = input
  await writeAuthenticatedArtifact(
    projectRoot,
    scorerSettlementCheckpointPath(checkpoint),
    ScorerSettlementCheckpointSchema,
    (record, integrityKey) => verifyScorerSettlement(record, context, integrityKey),
    key,
    SCORER_SETTLEMENT_MAX_BYTES,
    checkpoint,
    budget,
  )
  return checkpoint
}

export async function readScorerSettlementCheckpoint(
  projectRoot: string,
  context: ScorerSettlementContext,
  key: Uint8Array,
  budget: ReadProjectByteBudget,
): Promise<ScorerSettlementCheckpoint | undefined> {
  const checkpoint = await readAuthenticatedArtifact(
    projectRoot,
    scorerSettlementCheckpointPath(context.producer),
    ScorerSettlementCheckpointSchema,
    (record, integrityKey) => verifyScorerSettlement(record, context, integrityKey),
    key,
    { maxBytes: SCORER_SETTLEMENT_MAX_BYTES, budget },
  )
  if (checkpoint === undefined) return undefined
  if (!sameEvaluationUnitIdentity(checkpoint, context.producer))
    throw new TypeError("SCORER_SETTLEMENT_IDENTITY_MISMATCH")
  return checkpoint
}
